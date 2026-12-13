import { type KiwiEnv, settings } from "./config";
import { type EntryMeta, type KeyObject, MARKER_PREFIX } from "./key-object";
import { validateKey } from "./validate";

export { KeyObject } from "./key-object";

const text = (status: number, body: string, headers?: HeadersInit) =>
  new Response(body ? body + "\n" : null, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

const json = (data: unknown, status = 200) => Response.json(data, { status });

function entryHeaders(e: EntryMeta): Headers {
  const h = new Headers({
    "X-Version-Id": e.versionId,
    "X-ETag": e.etag,
    "X-Updated-At": new Date(e.updatedAt).toISOString(),
    ETag: `"${e.versionId}"`,
  });
  if (e.contentType) h.set("Content-Type", e.contentType);
  return h;
}

async function authorized(req: Request, env: KiwiEnv): Promise<boolean> {
  if (!env.AUTH_TOKEN) return true;
  const got = req.headers.get("Authorization") ?? "";
  const enc = new TextEncoder();
  const a = enc.encode(got);
  const b = enc.encode(`Bearer ${env.AUTH_TOKEN}`);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/** Strips the quotes and weak prefix from an If-Match value; we accept the bare version id too. */
const unquote = (v: string) => v.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");

async function readBody(req: Request, limit: number): Promise<ArrayBuffer | "too-large"> {
  const declared = Number(req.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > limit) return "too-large";
  if (!req.body) return new ArrayBuffer(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return "too-large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

async function handleKey(req: Request, env: KiwiEnv, url: URL, rawKey: string, sub: string | undefined): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    return text(400, "key is not valid percent-encoding");
  }
  const invalid = validateKey(key);
  if (invalid) return text(400, invalid);

  // The hint only matters the first time a key's object is created; after
  // that the object stays where it is and the hint is ignored.
  const hint = settings(env).locationHint;
  const stub = env.KEYS.getByName(key, hint ? { locationHint: hint } : undefined) as DurableObjectStub<KeyObject>;

  if (sub === "versions") {
    if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
    return json(await stub.versions());
  }
  if (sub !== undefined) return text(404, "not found");

  switch (req.method) {
    case "GET":
    case "HEAD": {
      const version = url.searchParams.get("version") ?? undefined;
      if (req.method === "HEAD" && !version) {
        const meta = await stub.head();
        return meta ? new Response(null, { headers: entryHeaders(meta) }) : new Response(null, { status: 404 });
      }
      const entry = await stub.get(key, version);
      if (!entry) return text(404, "not found");
      const h = entryHeaders(entry);
      const inm = req.headers.get("If-None-Match");
      if (inm && unquote(inm) === entry.versionId) return new Response(null, { status: 304, headers: h });
      return new Response(req.method === "HEAD" ? null : entry.value, { headers: h });
    }
    case "PUT": {
      const { maxValueSize } = settings(env);
      const body = await readBody(req, maxValueSize);
      if (body === "too-large") return text(413, `value exceeds maximum size of ${maxValueSize} bytes`);
      const ifMatch = req.headers.get("If-Match");
      const result = await stub.put(key, body, {
        ifMatch: ifMatch ? unquote(ifMatch) : undefined,
        ifNoneMatch: req.headers.get("If-None-Match")?.trim() === "*",
        contentType: req.headers.get("Content-Type"),
      });
      if (!result.ok) {
        return text(412, "precondition failed", result.current ? { "X-Version-Id": result.current.versionId } : undefined);
      }
      return new Response(null, { status: 200, headers: entryHeaders(result.entry) });
    }
    case "DELETE":
      await stub.delete(key);
      return new Response(null, { status: 204 });
    default:
      return text(405, "method not allowed", { Allow: "GET, HEAD, PUT, DELETE" });
  }
}

/** GET /kv?prefix=&cursor=&limit= — live keys, sorted, one R2 list page per call. */
async function handleList(env: KiwiEnv, url: URL): Promise<Response> {
  const prefix = url.searchParams.get("prefix") ?? "";
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const rawLimit = Number(url.searchParams.get("limit") ?? 1000);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 1000) : 1000;

  const page = await env.BUCKET.list({ prefix: MARKER_PREFIX + prefix, cursor, limit, include: ["customMetadata"] });
  return json({
    keys: page.objects.map((o) => ({
      Key: o.key.slice(MARKER_PREFIX.length),
      Size: Number(o.customMetadata?.size ?? 0),
      LastModified: new Date(Number(o.customMetadata?.updatedAt) || o.uploaded.getTime()).toISOString(),
      VersionID: o.customMetadata?.versionId ?? "",
    })),
    cursor: page.truncated ? page.cursor : null,
  });
}

export default {
  async fetch(req: Request, env: KiwiEnv): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      if (path === "/healthz") return new Response(null, { status: 200 });
      if (path === "/readyz") {
        try {
          await env.BUCKET.head("kiwi-readyz-probe");
          return new Response(null, { status: 200 });
        } catch (err) {
          console.error("kiwi: readyz check failed:", err);
          return text(503, "not ready");
        }
      }

      if (path === "/kv" || path === "/kv/" || path.startsWith("/kv/")) {
        if (!(await authorized(req, env))) {
          return text(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="kiwi"' });
        }
        const rest = path.slice("/kv/".length);
        if (rest === "") {
          if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
          return await handleList(env, url);
        }
        const [rawKey, sub, ...extra] = rest.split("/");
        if (extra.length > 0) return text(404, "not found");
        return await handleKey(req, env, url, rawKey, sub);
      }

      return text(404, "not found");
    } catch (err) {
      console.error("kiwi: request failed:", err);
      return text(500, "internal error");
    }
  },
} satisfies ExportedHandler<KiwiEnv>;
