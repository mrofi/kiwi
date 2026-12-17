import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearKeyCache } from "../src/apikeys";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { settle } from "./helpers";

// MAX_VERSIONS is 3 in tests.
const kenv = env as unknown as KiwiEnv;
let n = 0;
const fresh = (base = "mv") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const put = (token: string, key: string, body: BodyInit, keep?: string) =>
  call(`/kv/${key}`, { method: "PUT", body, headers: { ...as(token), ...(keep === undefined ? {} : { "Kiwi-Max-Versions": keep }) } });
const keyStub = (full: string) => kenv.KEYS.getByName(full) as DurableObjectStub<KeyObject>;
const admin = (path: string, method = "GET", body?: unknown) =>
  call(`/admin${path}`, { method, headers: as("admin"), body: body === undefined ? undefined : JSON.stringify(body) });

beforeEach(() => {
  clearKeyCache();
  kenv.ADMIN_TOKEN = "admin";
});
afterEach(() => {
  kenv.ADMIN_TOKEN = "";
});

async function owner(maxVersions?: number) {
  const name = fresh("owner");
  const res = await admin("/keys", "POST", { owner: name });
  expect(res.status).toBe(201);
  const key = (await res.json()) as { secret: string };
  if (maxVersions !== undefined) {
    expect((await admin(`/owners/${name}`, "PUT", { maxVersions })).status).toBe(200);
    clearKeyCache();
  }
  return { owner: name, token: key.secret };
}

async function history(o: { owner: string; token: string }, key: string) {
  await settle(`${o.owner}/${key}`);
  const res = await call(`/kv/${key}/versions`, { headers: as(o.token) });
  expect(res.status).toBe(200);
  return { count: ((await res.json()) as unknown[]).length, applied: res.headers.get("Kiwi-Max-Versions") };
}

const used = async (token: string) => ((await (await call("/usage", { headers: as(token) })).json()) as { used: number }).used;

describe("versions per key", () => {
  it("keeps MAX_VERSIONS by default and says so", async () => {
    const alice = await owner();
    const key = fresh();
    for (let i = 0; i < 5; i++) await put(alice.token, key, `v${i}`);
    expect(await history(alice, key)).toEqual({ count: 3, applied: "3" });
  });

  it("validates Kiwi-Max-Versions against the ceiling, and writes nothing when it is refused", async () => {
    const alice = await owner();
    const key = fresh();
    for (const bad of ["0", "-1", "2.5", "abc", "", "4", "99999999"]) {
      const res = await put(alice.token, key, "x", bad);
      expect(res.status, bad).toBe(400);
    }
    expect((await call(`/kv/${key}`, { headers: as(alice.token) })).status).toBe(404);
    const ok = await put(alice.token, key, "x", "2");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Kiwi-Max-Versions")).toBe("2");
  });

  it("lets a key keep fewer versions, and go back to the default", async () => {
    const alice = await owner();
    const key = fresh();
    await put(alice.token, key, "a", "1");
    await put(alice.token, key, "b");
    await put(alice.token, key, "c"); // the setting stays without the header
    expect(await history(alice, key)).toEqual({ count: 1, applied: "1" });
    expect(await (await call(`/kv/${key}`, { headers: as(alice.token) })).text()).toBe("c");
    await put(alice.token, key, "d", "default");
    await put(alice.token, key, "e");
    await put(alice.token, key, "f");
    expect(await history(alice, key)).toEqual({ count: 3, applied: "3" });
  });

  it("lets an owner's ceiling go above MAX_VERSIONS, for keys that ask", async () => {
    const alice = await owner(5);
    const asked = fresh();
    const plain = fresh();
    expect((await put(alice.token, asked, "x", "6")).status).toBe(400);
    for (let i = 0; i < 7; i++) {
      await put(alice.token, asked, `v${i}`, i === 0 ? "5" : undefined);
      await put(alice.token, plain, `v${i}`);
    }
    expect(await history(alice, asked)).toEqual({ count: 5, applied: "5" });
    expect(await history(alice, plain)).toEqual({ count: 3, applied: "3" }); // the default stays MAX_VERSIONS
  });

  it("applies a delete marker under the same limit", async () => {
    const alice = await owner();
    const key = fresh();
    await put(alice.token, key, "a", "2");
    await put(alice.token, key, "b");
    expect((await call(`/kv/${key}`, { method: "DELETE", headers: as(alice.token) })).status).toBe(204);
    expect(await history(alice, key)).toEqual({ count: 2, applied: "2" }); // "b" and the marker
  });
});

describe("owner version ceilings", () => {
  it("are set, shown and validated in the registry", async () => {
    const alice = await owner();
    expect(await (await admin(`/owners/${alice.owner}`, "PUT", { maxVersions: 50 })).json()).toMatchObject({ maxVersions: 50, limit: null });
    expect(await (await admin(`/owners/${alice.owner}`, "PUT", { limit: "1MB" })).json()).toMatchObject({ maxVersions: 50, limit: 1_000_000 });
    expect(await (await admin(`/owners/${alice.owner}`)).json()).toMatchObject({ maxVersions: 50 });
    expect(await (await admin(`/owners/${alice.owner}`, "PUT", { maxVersions: null })).json()).toMatchObject({ maxVersions: null });
    for (const bad of [{ maxVersions: 0 }, { maxVersions: 1001 }, { maxVersions: "5" }, { maxVersions: 2.5 }, {}]) {
      expect((await admin(`/owners/${alice.owner}`, "PUT", bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("prune a lowered ceiling with trim, after a dry run that only counts", async () => {
    const alice = await owner(5);
    const key = fresh();
    for (let i = 1; i <= 5; i++) await put(alice.token, key, "v".repeat(i * 100), i === 1 ? "5" : undefined);
    expect(await history(alice, key)).toEqual({ count: 5, applied: "5" });
    expect(await used(alice.token)).toBe(1500);

    // What a ceiling of 4 would remove, before it is set.
    const planned = await (await admin(`/owners/${alice.owner}/trim?dryRun=1&max=4`, "POST")).json();
    expect(planned).toMatchObject({ dryRun: true, maxVersions: 4, keys: 1, removed: 1, bytes: 100, keysTrimmed: 1, cursor: null });

    expect((await admin(`/owners/${alice.owner}`, "PUT", { maxVersions: 2 })).status).toBe(200);
    clearKeyCache();
    expect(await history(alice, key)).toEqual({ count: 5, applied: "2" }); // over the ceiling until trimmed
    expect(await (await admin(`/owners/${alice.owner}/trim?dryRun=1`, "POST")).json()).toMatchObject({ removed: 3, bytes: 600 });
    expect(await history(alice, key)).toMatchObject({ count: 5 });

    const done = await (await admin(`/owners/${alice.owner}/trim`, "POST")).json();
    expect(done).toMatchObject({ dryRun: false, maxVersions: 2, removed: 3, bytes: 600, errors: [] });
    expect(await history(alice, key)).toEqual({ count: 2, applied: "2" });
    expect(await used(alice.token)).toBe(900);
    expect(await (await call(`/kv/${key}`, { headers: as(alice.token) })).text()).toBe("v".repeat(500));

    // The key keeps its own setting of 5: a higher ceiling lets it keep 5 again.
    expect((await put(alice.token, key, "x", "3")).status).toBe(400);
    expect(await runKeep(alice.owner, key)).toBe(5);
  });

  it("refuse a bad trim request", async () => {
    const alice = await owner();
    expect((await admin(`/owners/${alice.owner}/trim?max=2`, "POST")).status).toBe(400); // max needs dryRun
    expect((await admin(`/owners/${alice.owner}/trim?dryRun=1&max=0`, "POST")).status).toBe(400);
    expect((await admin(`/owners/${alice.owner}/trim`)).status).toBe(405);
    expect((await admin("/owners/nobody-here/trim", "POST")).status).toBe(404);
    expect((await call(`/admin/owners/${alice.owner}/trim`, { method: "POST", headers: as(alice.token) })).status).toBe(401);
  });
});

const runKeep = async (owner: string, key: string) => (await keyStub(`${owner}/${key}`).versionLimit(null)).setting;
