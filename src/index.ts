import { type KiwiEnv, MAX_VERSIONS_CAP, settings, sharedTables } from "./config";
import type { EntryMeta, RekeyResult, TrimResult } from "./key-object";
import { keyApi } from "./key-api";
import type { BlobStore } from "./storage";
import { adminRegistry, clearKeyCache, createKey, isApiKey, lookupKey, ownerProblem, UNKNOWN_WINDOW_MS } from "./apikeys";
import { encryptionOn, keyring } from "./envelope";
import { blobStore, joinKey, nsDir, profileLocationHint, profileNames, routeFor, VERSION_PREFIX } from "./storage";
import { parseSize } from "./size";
import { usageOf } from "./usage";
import { validateKey } from "./validate";

export { KeyObject } from "./key-object";
export { SharedKeys } from "./shared-keys";
export { UsageObject } from "./usage";
export { ApiKeys } from "./apikeys";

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
  if (e.expiresAt !== undefined) h.set(EXPIRES_AT_HEADER, String(Math.ceil(e.expiresAt / 1000)));
  return h;
}

/**
 * Who a /kv request is from:
 * - AUTH_TOKEN, or anonymous when ALLOW_ANONYMOUS is "true": the shared namespace
 * - an API key (kiwi_…) made with /admin/keys: its owner's own namespace
 *
 * Secure by default: a Worker URL is public, so with neither AUTH_TOKEN nor
 * ADMIN_TOKEN (which makes API keys) the /kv routes refuse every request
 * unless ALLOW_ANONYMOUS is explicitly "true".
 */
type Caller =
  | { ns: ""; owner?: undefined; maxVersions?: undefined }
  | { ns: string; owner: string; limit: number | null; maxVersions: number | null };

async function authenticate(req: Request, env: KiwiEnv): Promise<Caller | Response> {
  const anonymous = env.ALLOW_ANONYMOUS?.trim().toLowerCase() === "true";
  if (!env.AUTH_TOKEN && !env.ADMIN_TOKEN && !anonymous) {
    console.error("kiwi: refusing /kv requests: set AUTH_TOKEN or ADMIN_TOKEN, or ALLOW_ANONYMOUS=true for an open store");
    return text(503, "kiwi is not configured: set AUTH_TOKEN or ADMIN_TOKEN (or ALLOW_ANONYMOUS=true)");
  }
  const header = req.headers.get("Authorization");
  if (env.AUTH_TOKEN && bearerIs(req, env.AUTH_TOKEN)) return { ns: "" };
  const token = header?.match(/^Bearer (.+)$/)?.[1]?.trim();
  if (token && isApiKey(token)) {
    const holder = await lookupKey(env, token, req.headers.get("CF-Connecting-IP"));
    if (holder === "throttled") {
      return text(429, "too many unknown API keys from this address", { "Retry-After": String(UNKNOWN_WINDOW_MS / 1000) });
    }
    if (holder) return { ns: holder.owner, owner: holder.owner, limit: holder.limit, maxVersions: holder.maxVersions };
  } else if (!header && anonymous) {
    return { ns: "" };
  }
  return text(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="kiwi"' });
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

/** The most versions a caller's keys may keep: its owner's ceiling, or MAX_VERSIONS. */
const versionCeiling = (env: KiwiEnv, caller: Caller) =>
  Math.min(caller.maxVersions ?? settings(env).maxVersions, MAX_VERSIONS_CAP);

const MAX_VERSIONS_HEADER = "Kiwi-Max-Versions";
const EXPIRES_IN_HEADER = "Kiwi-Expires-In";
const EXPIRES_AT_HEADER = "Kiwi-Expires-At";
/** The longest a value can be set to live: 10 years, in seconds. */
const MAX_TTL_SECONDS = 10 * 365 * 86400;

/**
 * A PUT's expiry, from Kiwi-Expires-In (seconds from now) or Kiwi-Expires-At
 * (a Unix time in seconds), as epoch ms. Neither = the value never expires.
 */
function expiresAtFrom(req: Request, now = Date.now()): number | undefined | Response {
  const ttl = req.headers.get(EXPIRES_IN_HEADER)?.trim();
  const at = req.headers.get(EXPIRES_AT_HEADER)?.trim();
  if (ttl !== undefined && at !== undefined) return text(400, `send ${EXPIRES_IN_HEADER} or ${EXPIRES_AT_HEADER}, not both`);
  if (ttl !== undefined) {
    const s = /^\d{1,10}$/.test(ttl) ? Number(ttl) : NaN;
    if (!(s >= 1 && s <= MAX_TTL_SECONDS)) {
      return text(400, `${EXPIRES_IN_HEADER} must be a whole number of seconds from 1 to ${MAX_TTL_SECONDS}`);
    }
    return now + s * 1000;
  }
  if (at !== undefined) {
    const ms = /^\d{1,11}$/.test(at) ? Number(at) * 1000 : NaN;
    if (!(ms > now)) return text(400, `${EXPIRES_AT_HEADER} must be a Unix time in seconds, in the future`);
    if (ms - now > MAX_TTL_SECONDS * 1000) return text(400, `${EXPIRES_AT_HEADER} can be at most 10 years ahead`);
    return ms;
  }
  return undefined;
}

/**
 * A PUT's Kiwi-Max-Versions header: a whole number from 1 to the caller's
 * ceiling, or "default" to go back to MAX_VERSIONS. Above the ceiling is
 * refused rather than lowered, so a client never keeps fewer versions than
 * it asked for without knowing.
 */
function keepVersionsFrom(req: Request, ceiling: number): number | "default" | undefined | Response {
  const raw = req.headers.get(MAX_VERSIONS_HEADER)?.trim();
  if (raw === undefined) return undefined;
  if (raw.toLowerCase() === "default") return "default";
  const n = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= 1)) return text(400, `${MAX_VERSIONS_HEADER} must be a whole number from 1 to ${ceiling}, or "default"`);
  if (n > ceiling) return text(400, `${MAX_VERSIONS_HEADER} can be at most ${ceiling} for this key`);
  return n;
}

async function handleKey(
  req: Request,
  env: KiwiEnv,
  url: URL,
  rawKey: string,
  sub: string | undefined,
  caller: Caller,
): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    return text(400, "key is not valid percent-encoding");
  }
  const invalid = validateKey(key);
  if (invalid) return text(400, invalid);
  // Routes match the key as the client names it; the object and the bucket
  // paths use the full key, inside the caller's namespace.
  const shortKey = key;
  key = joinKey(caller.ns, key);

  // The profile a new key would be homed in, from its prefix and where the
  // request comes from. Both the location hint and the profile only take
  // effect when the key is new; an existing key keeps its object and bucket.
  const cf = req.cf as { country?: string; continent?: string } | undefined;
  const profile = routeFor(env, shortKey, { country: cf?.country, continent: cf?.continent });
  const hint = profileLocationHint(env, profile);
  const stub = keyApi(env, key, hint);

  if (sub === "versions") {
    if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
    const [list, keep] = await Promise.all([stub.versions(), stub.versionLimit(caller.maxVersions)]);
    const res = json(list);
    res.headers.set(MAX_VERSIONS_HEADER, String(keep.applied));
    return res;
  }
  if (sub === "incr") {
    if (req.method !== "POST") return text(405, "method not allowed", { Allow: "POST" });
    // An amount is a few bytes: refuse anything bigger before reading it.
    const body = await readBody(req, 32);
    if (body === "too-large") return text(413, "the amount to add must be at most 32 bytes");
    const raw = new TextDecoder().decode(body).trim();
    const delta = raw === "" ? 1 : /^[+-]?\d{1,16}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(delta)) return text(400, "send a whole number to add, such as 1 or -5, or no body to add 1");
    const keepVersions = keepVersionsFrom(req, versionCeiling(env, caller));
    if (keepVersions instanceof Response) return keepVersions;
    const expiresAt = expiresAtFrom(req);
    if (expiresAt instanceof Response) return expiresAt;
    const ifMatch = req.headers.get("If-Match");
    const result = await stub.incr(key, delta, {
      ifMatch: ifMatch ? unquote(ifMatch) : undefined,
      profile,
      storageLimit: caller.owner ? caller.limit : null,
      maxVersions: caller.maxVersions ?? null,
      keepVersions,
      // Unlike a PUT, an increment without an expiry keeps the key's own.
      expiresAt: expiresAt ?? "keep",
    });
    if (!result.ok) {
      if (result.reason === "not-a-number") return text(409, "the key's value is not a whole number");
      if (result.reason === "overflow") return text(409, `the result would be outside ±${Number.MAX_SAFE_INTEGER}`);
      if (result.reason === "quota") {
        return text(507, `storage limit reached: ${result.used} of ${result.limit} bytes used`, {
          "X-Storage-Used": String(result.used),
          "X-Storage-Limit": String(result.limit),
        });
      }
      if (result.reason === "too-large") return text(413, `value exceeds this key's storage limit of ${result.limit} bytes`);
      const current = "current" in result ? result.current : null;
      return text(412, "precondition failed", current ? { "X-Version-Id": current.versionId } : undefined);
    }
    const headers = entryHeaders(result.entry);
    headers.set("Content-Type", "text/plain; charset=utf-8");
    if (keepVersions !== undefined) {
      headers.set(MAX_VERSIONS_HEADER, String((await stub.versionLimit(caller.maxVersions)).applied));
    }
    return new Response(String(result.value), { status: 200, headers });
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

      const keepVersions = keepVersionsFrom(req, versionCeiling(env, caller));
      if (keepVersions instanceof Response) return keepVersions;
      const expiresAt = expiresAtFrom(req);
      if (expiresAt instanceof Response) return expiresAt;
      const ifMatch = req.headers.get("If-Match");
      const opts = {
        ifMatch: ifMatch ? unquote(ifMatch) : undefined,
        ifNoneMatch: req.headers.get("If-None-Match")?.trim() === "*",
        contentType: req.headers.get("Content-Type"),
        profile,
        storageLimit: caller.owner ? caller.limit : null,
        maxVersions: caller.maxVersions ?? null,
        keepVersions,
        expiresAt,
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
        if (result.reason === "quota") {
          return text(507, `storage limit reached: ${result.used} of ${result.limit} bytes used`, {
            "X-Storage-Used": String(result.used),
            "X-Storage-Limit": String(result.limit),
          });
        }
        return text(412, "precondition failed", result.current ? { "X-Version-Id": result.current.versionId } : undefined);
      }
      const headers = entryHeaders(result.entry);
      if (keepVersions !== undefined) {
        headers.set(MAX_VERSIONS_HEADER, String((await stub.versionLimit(caller.maxVersions)).applied));
      }
      return new Response(null, { status: 200, headers });
    }
    case "DELETE": {
      const ifMatch = req.headers.get("If-Match");
      const result = await stub.delete(key, { ifMatch: ifMatch ? unquote(ifMatch) : undefined, maxVersions: caller.maxVersions ?? null });
      if (!result.ok) return text(412, "precondition failed", result.current ? { "X-Version-Id": result.current.versionId } : undefined);
      return new Response(null, { status: 204 });
    }
    default:
      return text(405, "method not allowed", { Allow: "GET, HEAD, PUT, DELETE" });
  }
}

/** GET /kv?prefix=&cursor=&limit= — live keys, sorted, one storage list call per page. */
/**
 * Where a rekey sweep is: in a top-level folder of the bucket that holds
 * versions ("ver/" for the shared namespace, "<owner>/" for an API-key owner's),
 * and at a cursor inside it.
 */
type SweepPos = { p: string; c?: string };
// Any top-level folder but "kv/", which holds the shared namespace's listing markers.
const SWEEP_ROOT = /^(?!kv\/)[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/$/;
const encodePos = (pos: SweepPos) => btoa(JSON.stringify(pos)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const decodePos = (c: string): SweepPos | null => {
  try {
    const pos = JSON.parse(atob(c.replace(/-/g, "+").replace(/_/g, "/"))) as SweepPos;
    return typeof pos.p === "string" && SWEEP_ROOT.test(pos.p) ? pos : null;
  } catch {
    return null;
  }
};

/** The first top-level folder holding versions that sorts after `after` (or the first of all). */
async function nextRoot(store: BlobStore, after?: string): Promise<string | null> {
  // "<name>0" sorts after every "<name>/…" object and before the next folder.
  let startAfter = after ? after.slice(0, -1) + "0" : undefined;
  for (;;) {
    const page = await store.listPrefixes("", { startAfter }, 100);
    const found = page.prefixes.find((p) => SWEEP_ROOT.test(p));
    if (found) return found;
    if (!page.cursor || page.prefixes.length === 0) return null;
    startAfter = page.prefixes[page.prefixes.length - 1].slice(0, -1) + "0";
  }
}

/** One page of full keys with versions, across every namespace, and the cursor for the next. */
async function sweepPage(store: BlobStore, cursor: string | undefined, limit: number) {
  let pos = cursor ? decodePos(cursor) : null;
  if (cursor && !pos) throw new BadCursor();
  if (!pos) {
    const first = await nextRoot(store);
    if (!first) return { keys: [] as string[], cursor: null };
    pos = { p: first };
  }
  const ns = pos.p === VERSION_PREFIX ? "" : pos.p.slice(0, -1);
  const dir = `${nsDir(ns)}${VERSION_PREFIX}`;
  const page = await store.listPrefixes(dir, { cursor: pos.c }, limit);
  const keys = page.prefixes.map((p) => joinKey(ns, p.slice(dir.length, -1)));
  let next: SweepPos | null = page.cursor ? { p: pos.p, c: page.cursor } : null;
  if (!next) {
    const root = await nextRoot(store, pos.p);
    next = root ? { p: root } : null;
  }
  return { keys, cursor: next ? encodePos(next) : null };
}

class BadCursor extends Error {}

/** An owner's usage. Objects made by this call live near the data, not near the caller. */
const ownerUsage = (env: KiwiEnv, owner: string) => usageOf(env, owner, { hint: profileLocationHint(env, routeFor(env, "", {})) });

/** GET /usage: an API key owner's storage used and limit, in bytes. */
async function handleUsage(req: Request, env: KiwiEnv, caller: Caller): Promise<Response> {
  if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
  if (!caller.owner) return text(404, "usage is tracked for API keys only");
  const { used } = await ownerUsage(env, caller.owner);
  return json({ owner: caller.owner, used, limit: caller.limit });
}

/** A limit from a request body: a size ("5GB", 1000), or null for none. */
function limitFrom(v: unknown): number | null | "bad" {
  if (v === null) return null;
  const n = parseSize(v);
  return n === null ? "bad" : n;
}

/** A version ceiling from a request body: 1 to MAX_VERSIONS_CAP, or null for MAX_VERSIONS. */
function versionsFrom(v: unknown): number | null | "bad" {
  if (v === null) return null;
  return Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_VERSIONS_CAP ? (v as number) : "bad";
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The key registry:
 *   POST   /admin/keys            {owner, name?, limit?}  → the key, with its secret (shown once)
 *   GET    /admin/keys[?owner=]                           → keys, never secrets
 *   DELETE /admin/keys/{id}
 *   GET    /admin/owners                                  → owners, with limit and usage
 *   GET    /admin/owners/{owner}
 *   PUT    /admin/owners/{owner}  {limit?, maxVersions?}  → sets the limit and/or version ceiling (null = none / MAX_VERSIONS), creating the owner
 *   POST   /admin/owners/{owner}/trim                     → prunes the owner's keys to their limits now (see handleTrim)
 *   DELETE /admin/owners/{owner}                          → only once it has no keys and no stored data
 */
async function handleAdminKeys(req: Request, env: KiwiEnv, url: URL, path: string): Promise<Response> {
  const reg = adminRegistry(env);
  const [, , kind, rawId, ...extra] = path.split("/");
  if (extra.length > 0) return text(404, "not found");
  let id: string | undefined;
  try {
    id = rawId === undefined || rawId === "" ? undefined : decodeURIComponent(rawId);
  } catch {
    return text(400, "invalid path");
  }

  if (kind === "keys" && id === undefined) {
    if (req.method === "GET") return json({ keys: await reg.listKeys(url.searchParams.get("owner") ?? undefined) });
    if (req.method !== "POST") return text(405, "method not allowed", { Allow: "GET, POST" });
    const body = await readJson(req);
    if (!body) return text(400, "body must be a JSON object: {owner, name?, limit?}");
    const bad = ownerProblem(body.owner);
    if (bad) return text(400, bad);
    if (body.name !== undefined && body.name !== null && typeof body.name !== "string") return text(400, "name must be a string");
    const limit = "limit" in body ? limitFrom(body.limit) : undefined;
    if (limit === "bad") return text(400, 'limit must be a size such as "5GB" or 1000000, or null for none');
    const key = await createKey(env, body.owner as string, (body.name as string | undefined) ?? null, limit);
    return json(key, 201);
  }
  if (kind === "keys") {
    if (req.method !== "DELETE") return text(405, "method not allowed", { Allow: "DELETE" });
    const owner = await reg.deleteKey(id!);
    if (!owner) return text(404, "no such key");
    clearKeyCache(); // this isolate forgets at once; others within 30 s
    return new Response(null, { status: 204 });
  }
  if (kind === "owners" && id === undefined) {
    if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
    const owners = await reg.listOwners();
    const used = await Promise.all(owners.map((o) => ownerUsage(env, o.owner)));
    return json({ owners: owners.map((o, i) => ({ ...o, used: used[i].used })) });
  }
  if (kind === "owners") {
    const bad = ownerProblem(id);
    if (bad) return text(400, bad);
    if (req.method === "GET") {
      const [o] = await reg.listOwners(id);
      if (!o) return text(404, "no such owner");
      return json({ ...o, used: (await ownerUsage(env, o.owner)).used });
    }
    if (req.method === "DELETE") {
      // Data first: an owner's bytes must not be orphaned under a name that
      // could later be given to someone else.
      const { used, reserved } = await ownerUsage(env, id!);
      if (used > 0 || reserved > 0) {
        return text(409, `owner still has ${used} bytes stored (deleted keys count until purged after their retention period)`);
      }
      // Empty values count no bytes, so look for stored versions too.
      const dir = `${nsDir(id!)}${VERSION_PREFIX}`;
      const stored = await Promise.all(profileNames(env).map((p) => blobStore(env, p).listPrefixes(dir, {}, 1)));
      if (stored.some((page) => page.prefixes.length > 0)) {
        return text(409, "owner still has values stored (deleted keys count until purged after their retention period)");
      }
      const result = await reg.deleteOwner(id!);
      if (result === "missing") return text(404, "no such owner");
      if (result === "has-keys") return text(409, "owner still has keys: delete them first");
      return new Response(null, { status: 204 });
    }
    if (req.method !== "PUT") return text(405, "method not allowed", { Allow: "GET, PUT, DELETE" });
    const body = await readJson(req);
    if (!body || !("limit" in body || "maxVersions" in body)) {
      return text(400, 'body must set limit and/or maxVersions, e.g. {"limit": "5GB"} or {"maxVersions": 50}');
    }
    const limit = "limit" in body ? limitFrom(body.limit) : undefined;
    if (limit === "bad") return text(400, 'limit must be a size such as "5GB" or 1000000, or null for none');
    const maxVersions = "maxVersions" in body ? versionsFrom(body.maxVersions) : undefined;
    if (maxVersions === "bad") return text(400, `maxVersions must be a whole number from 1 to ${MAX_VERSIONS_CAP}, or null for MAX_VERSIONS`);
    let owner = limit !== undefined ? await reg.setLimit(id!, limit) : undefined;
    if (maxVersions !== undefined) owner = await reg.setMaxVersions(id!, maxVersions);
    clearKeyCache(); // this isolate at once; others within 30 s
    return json(owner);
  }
  return text(404, "not found");
}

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
  if (cursor && !decodePos(cursor)) return text(400, "invalid cursor");

  const hint = profileLocationHint(env, profile); // an object made by this call lives near the data, not near the caller
  const page = await sweepPage(blobStore(env, profile), cursor, limit);
  const totals: RekeyResult = { versions: 0, rewrapped: 0, reencrypted: 0, skipped: 0, needsReencrypt: 0 };
  const errors: Array<{ key: string; error: string }> = [];
  const queue = [...page.keys];
  // A few keys at a time: each key's object works through its own versions.
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        try {
          const r = await keyApi(env, key, hint).rekey(key, mode);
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

/**
 * POST /admin/move?profile=default&cursor=…&limit=50
 *
 * Moves one page of the keys that have versions in a profile's bucket into
 * the shared tables (SHARED_TABLES "move") or back out ("back"), rather than
 * when each is next used. Returns totals and the cursor for the next page
 * (null when done). Idempotent: keys already moved are only looked at.
 */
async function handleMove(req: Request, env: KiwiEnv, url: URL): Promise<Response> {
  if (req.method !== "POST") return text(405, "method not allowed", { Allow: "POST" });
  const mode = sharedTables(env);
  if (mode !== "move" && mode !== "back") return text(409, `SHARED_TABLES is "${mode}": set it to "move" or "back" to move keys`);
  const profile = url.searchParams.get("profile") ?? "default";
  if (!profileNames(env).includes(profile)) return text(400, `unknown profile: ${profile}`);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
  const cursor = url.searchParams.get("cursor") || undefined;
  if (cursor && !decodePos(cursor)) return text(400, "invalid cursor");

  const hint = profileLocationHint(env, profile); // an object made by this call lives near the data, not near the caller
  const page = await sweepPage(blobStore(env, profile), cursor, limit);
  const errors: Array<{ key: string; error: string }> = [];
  const queue = [...page.keys];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        try {
          await keyApi(env, key, hint).adopt(key);
        } catch (err) {
          console.error("kiwi: moving a key failed:", err);
          errors.push({ key, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }),
  );
  return json({ to: mode === "move" ? "shared" : "own", profile, keys: page.keys.length, errors, cursor: page.cursor });
}

/**
 * POST /admin/owners/{owner}/trim?dryRun=1&max=&profile=default&cursor=…&limit=50
 *
 * Prunes one page of an owner's keys to their version limits under the
 * owner's ceiling now, rather than at each key's next write: for after the
 * ceiling was lowered. Returns totals and the cursor for the next page (null
 * when done). With dryRun=1 nothing is removed and only counted; max then
 * counts under that ceiling instead of the owner's (e.g. a planned one).
 */
async function handleTrim(req: Request, env: KiwiEnv, url: URL, rawOwner: string): Promise<Response> {
  if (req.method !== "POST") return text(405, "method not allowed", { Allow: "POST" });
  let owner: string;
  try {
    owner = decodeURIComponent(rawOwner);
  } catch {
    return text(400, "invalid path");
  }
  const bad = ownerProblem(owner);
  if (bad) return text(400, bad);
  const dryRun = ["1", "true"].includes(url.searchParams.get("dryRun") ?? "");
  const rawMax = url.searchParams.get("max");
  let ceiling: number | null;
  if (rawMax !== null) {
    if (!dryRun) return text(400, "max needs dryRun=1: a real trim uses the owner's own ceiling");
    const n = versionsFrom(/^\d+$/.test(rawMax) ? Number(rawMax) : NaN);
    if (n === "bad" || n === null) return text(400, `max must be a whole number from 1 to ${MAX_VERSIONS_CAP}`);
    ceiling = n;
  } else {
    const [o] = await adminRegistry(env).listOwners(owner);
    if (!o) return text(404, "no such owner");
    ceiling = o.maxVersions;
  }
  const profile = url.searchParams.get("profile") ?? "default";
  if (!profileNames(env).includes(profile)) return text(400, `unknown profile: ${profile}`);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
  const cursor = url.searchParams.get("cursor") || undefined;

  const dir = `${nsDir(owner)}${VERSION_PREFIX}`;
  const hint = profileLocationHint(env, profile);
  const page = await blobStore(env, profile).listPrefixes(dir, { cursor }, limit);
  const keys = page.prefixes.map((p) => joinKey(owner, p.slice(dir.length, -1)));
  const totals: TrimResult & { keysTrimmed: number } = { removed: 0, bytes: 0, keysTrimmed: 0 };
  const errors: Array<{ key: string; error: string }> = [];
  const queue = [...keys];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        try {
          const r = await keyApi(env, key, hint).trim(key, ceiling, dryRun);
          totals.removed += r.removed;
          totals.bytes += r.bytes;
          if (r.removed > 0) totals.keysTrimmed++;
        } catch (err) {
          console.error("kiwi: trim failed for a key:", err);
          errors.push({ key, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }),
  );
  return json({ owner, dryRun, maxVersions: ceiling, profile, keys: keys.length, ...totals, errors, cursor: page.cursor ?? null });
}

async function handleList(env: KiwiEnv, url: URL, caller: Caller): Promise<Response> {
  const prefix = url.searchParams.get("prefix") ?? "";
  const cursor = url.searchParams.get("cursor") ?? undefined;
  const rawLimit = Number(url.searchParams.get("limit") ?? 1000);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 1000) : 1000;

  const page = await blobStore(env).listMarkers(prefix, cursor, limit, caller.ns);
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
          sharedTables(env); // a misspelled SHARED_TABLES would fail every request
          await keyring(env); // a malformed ENCRYPTION_KEY(S_PREVIOUS) would fail every encrypted write
          return new Response(null, { status: 200 });
        } catch (err) {
          console.error("kiwi: readyz check failed:", err); // details stay in the log, not the response
          return text(503, "not ready");
        }
      }

      if (path === "/admin" || path.startsWith("/admin/")) {
        // Its own token: data clients can't make keys or start a
        // re-encryption, and ALLOW_ANONYMOUS never opens it.
        if (!env.ADMIN_TOKEN) return text(503, "admin endpoints are off: set the ADMIN_TOKEN secret");
        if (!bearerIs(req, env.ADMIN_TOKEN)) {
          return text(401, "unauthorized", { "WWW-Authenticate": 'Bearer realm="kiwi"' });
        }
        if (path === "/admin/rekey") return await handleRekey(req, env, url);
        if (path === "/admin/move") return await handleMove(req, env, url);
        const trim = path.match(/^\/admin\/owners\/([^/]+)\/trim$/);
        if (trim) return await handleTrim(req, env, url, trim[1]);
        if (/^\/admin\/(keys|owners)(\/|$)/.test(path)) return await handleAdminKeys(req, env, url, path);
        return text(404, "not found");
      }

      if (path === "/kv" || path === "/kv/" || path.startsWith("/kv/") || path === "/usage") {
        const caller = await authenticate(req, env);
        if (caller instanceof Response) return caller;
        if (path === "/usage") return await handleUsage(req, env, caller);
        const rest = path.slice("/kv/".length);
        if (rest === "") {
          if (req.method !== "GET") return text(405, "method not allowed", { Allow: "GET" });
          return await handleList(env, url, caller);
        }
        const [rawKey, sub, ...extra] = rest.split("/");
        if (extra.length > 0) return text(404, "not found");
        return await handleKey(req, env, url, rawKey, sub, caller);
      }

      return text(404, "not found");
    } catch (err) {
      console.error("kiwi: request failed:", err);
      return text(500, "internal error");
    }
  },
} satisfies ExportedHandler<KiwiEnv>;
