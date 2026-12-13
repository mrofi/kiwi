import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearClerkCache } from "../src/clerk";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { rawBlob, settle } from "./helpers";

const kenv = env as unknown as KiwiEnv;
const CLERK = "https://clerk.test";
let n = 0;
const fresh = (base = "ck") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const put = (token: string, key: string, body: BodyInit) => call(`/kv/${key}`, { method: "PUT", body, headers: as(token) });
const keyStub = (full: string) => kenv.KEYS.getByName(full) as DurableObjectStub<KeyObject>;

// A fake Clerk Backend API. Each test gets fresh subjects, so usage starts at 0.
let calls: string[] = [];
let users: Record<string, Record<string, unknown>> = {};
let keys: Record<string, Record<string, unknown>> = {};
let clerkDown = false;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = [];
  users = {};
  keys = {};
  clerkDown = false;
  clearClerkCache();
  Object.assign(kenv, {
    CLERK_SECRET_KEY: "sk_test_kiwi",
    CLERK_API_URL: CLERK,
    CLERK_STORAGE_LIMIT_KEY: "KIWI_MAX_LIMIT",
    CLERK_DEFAULT_STORAGE_LIMIT: "",
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    // Only Clerk calls are faked; anything else (S3) passes through untouched,
    // body unread.
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(CLERK)) return realFetch(input, init);
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    calls.push(`${req.method} ${path}`);
    expect(req.headers.get("Authorization")).toBe("Bearer sk_test_kiwi");
    if (clerkDown) return new Response("down", { status: 502 });
    if (req.method === "POST" && path === "/v1/api_keys/verify") {
      const { secret } = (await req.json()) as { secret: string };
      const k = keys[secret];
      return k ? Response.json({ type: "api_key", ...k }) : Response.json({ errors: [{ code: "not_found" }] }, { status: 404 });
    }
    const m = path.match(/^\/v1\/(users|organizations)\/(.+)$/);
    if (req.method === "GET" && m && users[m[2]]) return Response.json({ id: m[2], ...users[m[2]] });
    return new Response("not found", { status: 404 });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(kenv, { CLERK_SECRET_KEY: "", CLERK_STORAGE_LIMIT_KEY: "", CLERK_DEFAULT_STORAGE_LIMIT: "" });
});

/** A Clerk user with an API key, and optional metadata. */
function user(meta: Record<string, unknown> = {}) {
  const id = `user_${Date.now().toString(36)}${n++}`;
  const token = `ak_${id}`;
  keys[token] = { subject: id, revoked: false, expired: false };
  users[id] = { public_metadata: {}, private_metadata: {}, unsafe_metadata: {}, ...meta };
  return { id, token };
}
const usage = async (token: string) => (await (await call("/usage", { headers: as(token) })).json()) as { used: number; limit: number | null };

describe("Clerk API keys", () => {
  it("give each user their own namespace, invisible to others", async () => {
    const alice = user();
    const bob = user();
    const key = fresh();
    const res = await put(alice.token, key, "alice's");
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;

    expect((await call(`/kv/${key}`, { headers: as(bob.token) })).status).toBe(404);
    expect((await call(`/kv/${key}`)).status).toBe(404); // the shared namespace (anonymous here)
    expect((await put(bob.token, key, "bob's")).status).toBe(200);
    expect(await (await call(`/kv/${key}`, { headers: as(alice.token) })).text()).toBe("alice's");
    expect(await (await call(`/kv/${key}`, { headers: as(bob.token) })).text()).toBe("bob's");

    // Stored under the user's id in the bucket.
    expect(await rawBlob(`${alice.id}/ver/${key}/${vid}`)).not.toBeNull();
    await settle(`${alice.id}/${key}`, `${bob.id}/${key}`);
    const list = (await (await call(`/kv?prefix=${key}`, { headers: as(alice.token) })).json()) as { keys: Array<{ Key: string }> };
    expect(list.keys.map((k) => k.Key)).toEqual([key]);
    expect(((await (await call(`/kv?prefix=${key}`)).json()) as { keys: unknown[] }).keys).toEqual([]);
  });

  it("organization keys get the organization's namespace", async () => {
    keys.ak_org = { subject: "org_acme" + n++, revoked: false, expired: false };
    const org = keys.ak_org.subject as string;
    users[org] = { public_metadata: {}, private_metadata: {} }; // its limit is looked up under /organizations
    const key = fresh();
    const vid = (await put("ak_org", key, "team data")).headers.get("X-Version-Id")!;
    expect(await rawBlob(`${org}/ver/${key}/${vid}`)).not.toBeNull();
  });

  it("refuses unknown, revoked and expired keys, and answers 503 when Clerk is down", async () => {
    keys.ak_revoked = { subject: "user_r", revoked: true, expired: false };
    keys.ak_expired = { subject: "user_e", revoked: false, expired: true };
    for (const t of ["ak_unknown", "ak_revoked", "ak_expired", "not-a-clerk-key"]) {
      expect((await call("/kv/x", { headers: as(t) })).status).toBe(401);
    }
    const alice = user();
    clerkDown = true;
    expect((await call("/kv/x", { headers: as(alice.token) })).status).toBe(503);
  });

  it("verifies a key once, then serves from cache", async () => {
    const alice = user();
    for (let i = 0; i < 5; i++) await call(`/kv/${fresh()}`, { headers: as(alice.token) });
    expect(calls.filter((c) => c.endsWith("/api_keys/verify"))).toHaveLength(1);
  });

  it("/usage is for Clerk callers only", async () => {
    expect((await call("/usage")).status).toBe(404);
    const alice = user();
    expect(await usage(alice.token)).toEqual({ subject: alice.id, used: 0, limit: null });
  });
});

describe("storage limit from Clerk metadata", () => {
  it("reads the limit from private metadata, and refuses writes past it with 507", async () => {
    const alice = user({ private_metadata: { KIWI_MAX_LIMIT: "1KB" }, public_metadata: { KIWI_MAX_LIMIT: "1GB" } });
    expect((await put(alice.token, fresh(), "x".repeat(600))).status).toBe(200);
    const res = await put(alice.token, fresh(), "y".repeat(600));
    expect(res.status).toBe(507);
    expect(res.headers.get("X-Storage-Used")).toBe("600");
    expect(res.headers.get("X-Storage-Limit")).toBe("1000");
    expect(await usage(alice.token)).toMatchObject({ used: 600, limit: 1000 });
  });

  it("falls back to public metadata, then the default; never unsafe metadata", async () => {
    const pub = user({ public_metadata: { KIWI_MAX_LIMIT: 100 } });
    expect((await put(pub.token, fresh(), "z".repeat(101))).status).toBe(507);

    kenv.CLERK_DEFAULT_STORAGE_LIMIT = "50";
    const sneaky = user({ unsafe_metadata: { KIWI_MAX_LIMIT: "1TB" } });
    expect((await put(sneaky.token, fresh(), "z".repeat(51))).status).toBe(507);
    expect((await put(sneaky.token, fresh(), "z".repeat(50))).status).toBe(200);
  });

  it("fails closed on a limit that isn't a size", async () => {
    const typo = user({ private_metadata: { KIWI_MAX_LIMIT: "lots" } });
    const res = await put(typo.token, fresh(), "a");
    expect(res.status).toBe(500);
    expect(await res.text()).toMatch(/storage limit is misconfigured/);
  });

  it("counts history, and gives space back when old versions are pruned", async () => {
    const alice = user({ private_metadata: { KIWI_MAX_LIMIT: "10KB" } });
    const key = fresh();
    for (const size of [100, 200, 300]) await put(alice.token, key, "v".repeat(size));
    expect((await usage(alice.token)).used).toBe(600); // all three versions are kept
    await put(alice.token, key, "v".repeat(400)); // MAX_VERSIONS is 3 in tests: the 100-byte one goes
    await settle(`${alice.id}/${key}`);
    expect((await usage(alice.token)).used).toBe(900);
  });

  it("gives space back when a deleted key is purged", async () => {
    const alice = user();
    const key = fresh();
    await put(alice.token, key, "d".repeat(700));
    await call(`/kv/${key}`, { method: "DELETE", headers: as(alice.token) });
    expect((await usage(alice.token)).used).toBe(700); // still restorable during retention
    const full = `${alice.id}/${key}`;
    await runInDurableObject(keyStub(full), (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", 31 * 864e5);
    });
    expect(await runDurableObjectAlarm(keyStub(full))).toBe(true);
    expect((await usage(alice.token)).used).toBe(0);
  });

  it("refuses a streamed upload over the limit before reading it", async () => {
    const alice = user({ private_metadata: { KIWI_MAX_LIMIT: "100KiB" } });
    const res = await put(alice.token, fresh(), new Uint8Array(300 * 1024)); // above the 256 KiB stream threshold
    expect(res.status).toBe(507);
    expect((await usage(alice.token)).used).toBe(0);
  });

  it("parallel writes can't overshoot the limit together", async () => {
    const alice = user({ private_metadata: { KIWI_MAX_LIMIT: 2000 } });
    const results = await Promise.all(Array.from({ length: 5 }, () => put(alice.token, fresh(), "p".repeat(600))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3); // 3 × 600 fits in 2000; a 4th would not
    expect(results.filter((r) => r.status === 507)).toHaveLength(2);
    expect((await usage(alice.token)).used).toBe(1800);
  });
});

describe("rekey covers Clerk namespaces", () => {
  it("re-encrypts keys stored under a user's prefix", async () => {
    const alice = user();
    const key = fresh();
    await put(alice.token, key, "plain before encryption");
    const full = `${alice.id}/${key}`;
    Object.assign(kenv, { ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", ADMIN_TOKEN: "admin" });
    try {
      let cursor = "";
      const errors: unknown[] = [];
      do {
        const res = await call(`/admin/rekey?mode=reencrypt&limit=3${cursor ? `&cursor=${cursor}` : ""}`, {
          method: "POST",
          headers: as("admin"),
        });
        expect(res.status).toBe(200);
        const page = (await res.json()) as { cursor: string | null; errors: Array<{ key: string }> };
        errors.push(...page.errors.filter((e) => e.key === full));
        cursor = page.cursor ?? "";
      } while (cursor);
      expect(errors).toEqual([]);
      const enc = await runInDurableObject(keyStub(full), (_i, s) => s.storage.sql.exec<{ enc: string }>("SELECT enc FROM versions").one().enc);
      expect(enc).toBe("env-gcm");
      expect(await (await call(`/kv/${key}`, { headers: as(alice.token) })).text()).toBe("plain before encryption");
    } finally {
      Object.assign(kenv, { ENCRYPTION_KEY: "", ADMIN_TOKEN: "" });
    }
  });
});
