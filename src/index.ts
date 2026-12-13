import { type KiwiEnv, settings } from "./config";
import type { EntryMeta, KeyObject, RekeyResult } from "./key-object";
import { encryptionOn, keyring } from "./envelope";
import { blobStore, profileLocationHint, profileNames, routeFor } from "./storage";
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
    "X-Storage-Profile": e.profile,
    ETag: `"${e.versionId}"`,
  });
  if (e.contentType) h.set("Content-Type", e.contentType);
  return h;
}

/**
 * Secure by default: a Worker URL is public, so with no AUTH_TOKEN the /kv
 * routes refuse every request unless ALLOW_ANONYMOUS is explicitly "true".
 */
function authorize(req: Request, env: KiwiEnv): "ok" | "denied" | "unconfigured" {
  if (!env.AUTH_TOKEN) return env.ALLOW_ANONYMOUS?.trim().toLowerCase() === "true" ? "ok" : "unconfigured";
  return bearerIs(req, env.AUTH_TOKEN) ? "ok" : "denied";
}

/** Constant-time check of the Authorization header against a token. */
function bearerIs(req: Request, token: string): boolean {
  const enc = new TextEncoder();
  const a = enc.encode(req.headers.get("Authorization") ?? "");
  const b = enc.encode(`Bearer ${token}`);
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

  // The profile a new key would be homed in, from its prefix and where the
  // request comes from. Both the location hint and the profile only take
  // effect when the key is new; an existing key keeps its object and bucket.
  const cf = req.cf as { country?: string; continent?: string } | undefined;
  const profile = routeFor(env, key, { country: cf?.country, continent: cf?.continent });
  const hint = profileLocationHint(env, profile);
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
      const inm = req.headers.get("If-None-Match");
      // HEAD and conditional GETs are answered from metadata alone, so no
      // storage download is started only to be thrown away.
      if (req.method === "HEAD" || inm) {
        const meta = await stub.head(version);
        if (!meta) return req.method === "HEAD" ? new Response(null, { status: 404 }) : text(404, "not found");
        if (inm && unquote(inm) === meta.versionId) return new Response(null, { status: 304, headers: entryHeaders(meta) });
        if (req.method === "HEAD") return new Response(null, { headers: entryHeaders(meta) });
      }
      const entry = await stub.get(key, version);
      if (!entry) return text(404, "not found");
      const h = entryHeaders(entry);
      // Large values stream straight through; FixedLengthStream gives the
      // response its Content-Length.
      if (entry.stream) {
        h.set("Content-Length", String(entry.size));
        return new Response(entry.stream.pipeThrough(new FixedLengthStream(entry.size)), { headers: h });
      }
      return new Response(entry.value!, { headers: h });
    }
    case "PUT": {
      const { maxValueSize, streamThreshold } = settings(env);
      const declared = req.headers.get("Content-Length");
      const size = declared === null ? null : Number(declared);
      if (size !== null && (!Number.isSafeInteger(size) || size < 0)) return text(400, "invalid Content-Length");
      if (size !== null && size > maxValueSize) return text(413, `value exceeds maximum size of ${maxValueSize} bytes`);

      const ifMatch = req.headers.get("If-Match");
      const opts = {
        ifMatch: ifMatch ? unquote(ifMatch) : undefined,
        ifNoneMatch: req.headers.get("If-None-Match")?.trim() === "*",
        contentType: req.headers.get("Content-Type"),
        profile,
      };

      let result;
      if (size !== null && size > streamThreshold && req.body) {
        // Never buffered here: the body streams to the Durable Object and on
        // to storage, so the Worker spends almost no CPU on it.
        result = await stub.putStream(key, req.body, size, opts);
      } else {
        const limit = Math.min(streamThreshold, maxValueSize);
        const body = await readBody(req, limit);
        if (body === "too-large") {
          return maxValueSize > streamThreshold
            ? text(411, `values over ${streamThreshold} bytes must be sent with Content-Length`)
            : text(413, `value exceeds maximum size of ${maxValueSize} bytes`);
        }
        result = await stub.put(key, body, opts);
      }
      if (!result.ok) {
        if (result.reason === "too-large") {
          return text(413, `value exceeds this key's storage limit of ${result.limit} bytes`);
        }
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

/** GET /kv?prefix=&cursor=&limit= — live keys, sorted, one storage list call per page. */
/**
 * POST /admin/rekey?mode=rewrap|reencrypt&profile=default&cursor=…&limit=20
 *
 * Re-keys one page of the keys that have versions in a profile's bucket,
 * and returns totals with the cursor for the next page (null when done).
 * scripts/rekey.mjs walks every page of every profile.
 */
async function handleRekey(req: Request, env: KiwiEnv, url: URL): Promise<Response> {
  if (req.method !== "POST") return text(405, "method not allowed", { Allow: "POST" });
  const mode = url.searchParams.get("mode");
  if (mode !== "rewrap" && mode !== "reencrypt") return text(400, "mode must be rewrap or reencrypt");
  if (!encryptionOn(env)) return text(409, "ENCRYPTION_KEY is not set: there is nothing to re-key with");
  const profile = url.searchParams.get("profile") ?? "default";
  if (!profileNames(env).includes(profile)) return text(400, `unknown profile: ${profile}`);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 100);
  const cursor = url.searchParams.get("cursor") || undefined;

  const page = await blobStore(env, profile).listVersionKeys(cursor, limit);
  const totals: RekeyResult = { versions: 0, rewrapped: 0, reencrypted: 0, skipped: 0, needsReencrypt: 0 };
  const errors: Array<{ key: string; error: string }> = [];
  const queue = [...page.keys];
  // A few keys at a time: each key's object works through its own versions.
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        try {
          const stub = env.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
          const r = await stub.rekey(key, mode);
          totals.versions += r.versions;
          totals.rewrapped += r.rewrapped;
          totals.reencrypted += r.reencrypted;
          totals.skipped += r.skipped;
          totals.needsReencrypt += r.needsReencrypt;
        } catch (err) {
          console.error(`kiwi: rekey ${mode} failed for a key:`, err);
          errors.push({ key, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }),
  );
  return Response.json({ mode, profile, keys: page.keys.length, ...totals, errors, cursor: page.cursor });
}

async function handleList(env: KiwiEnv, url: URL): Promise<Response> {
  const prefix = url.searchParams.get("prefix") ?? "";
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const rawLimit = Number(url.searchParams.get("limit") ?? 1000);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 1000) : 1000;

  const page = await blobStore(env).listMarkers(prefix, cursor, limit);
  return json({
    keys: page.markers.map((m) => ({
      Key: m.key,
      Size: m.size,
      LastModified: new Date(m.updatedAt).toISOString(),
      VersionID: m.versionId,
    })),
    cursor: page.cursor,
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
          // Every region must be reachable: a key homed in one that isn't would fail.
          await Promise.all(profileNames(env).map((p) => blobStore(env, p).ping()));
          await keyring(env); // a malformed ENCRYPTION_KEY(S_PREVIOUS) would fail every encrypted write
          return new Response(null, { status: 200 });
        } catch (err) {
          console.error("kiwi: readyz check failed:", err); // details stay in the log, not the response
          return text(503, "not ready");
        }
      }

      if (path === "/admin/rekey") {
        // Its own token: data clients can't start a re-encryption, and
        // ALLOW_ANONYMOUS never opens it.
        if (!env.ADMIN_TOKEN) return text(503, "admin endpoints are off: set the ADMIN_TOKEN secret");
        if (!bearerIs(req, env.ADMIN_TOKEN)) {
          return text(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="kiwi"' });
        }
        return await handleRekey(req, env, url);
      }

      if (path === "/kv" || path === "/kv/" || path.startsWith("/kv/")) {
        const auth = authorize(req, env);
        if (auth === "unconfigured") {
          console.error("kiwi: refusing /kv requests: set the AUTH_TOKEN secret, or ALLOW_ANONYMOUS=true for an open store");
          return text(503, "kiwi is not configured: set AUTH_TOKEN (or ALLOW_ANONYMOUS=true)");
        }
        if (auth === "denied") {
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
