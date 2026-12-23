import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressGroup, ApiKeys, clearKeyCache } from "../src/apikeys";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { rawBlob, settle } from "./helpers";

const kenv = env as unknown as KiwiEnv;
let n = 0;
const fresh = (base = "ak") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const put = (token: string, key: string, body: BodyInit) => call(`/kv/${key}`, { method: "PUT", body, headers: as(token) });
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

/** A new owner with one key, and optionally a limit. */
async function owner(limit?: unknown) {
  const name = fresh("owner");
  const res = await admin("/keys", "POST", limit === undefined ? { owner: name } : { owner: name, limit });
  expect(res.status).toBe(201);
  const key = (await res.json()) as { id: string; owner: string; secret: string };
  return { owner: name, id: key.id, token: key.secret };
}
const usage = async (token: string) => (await (await call("/usage", { headers: as(token) })).json()) as { owner: string; used: number; limit: number | null };

describe("admin key registry", () => {
  it("is behind ADMIN_TOKEN only", async () => {
    expect((await call("/admin/keys")).status).toBe(401);
    expect((await call("/admin/keys", { headers: as("nope") })).status).toBe(401);
    const alice = await owner();
    expect((await call("/admin/keys", { headers: as(alice.token) })).status).toBe(401); // a data key isn't an admin key
    kenv.ADMIN_TOKEN = "";
    expect((await call("/admin/keys", { headers: as("admin") })).status).toBe(503);
  });

  it("makes, lists and deletes keys; secrets are shown once and never stored", async () => {
    const alice = await owner("1GB");
    expect(alice.token).toMatch(/^kiwi_[A-Za-z0-9_-]{43}$/);
    const second = (await (await admin("/keys", "POST", { owner: alice.owner, name: "laptop" })).json()) as { id: string; secret: string };

    const listed = (await (await admin(`/keys?owner=${alice.owner}`)).json()) as { keys: Array<Record<string, unknown>> };
    expect(listed.keys.map((k) => k.id)).toEqual([alice.id, second.id]);
    expect(listed.keys[1]).toMatchObject({ owner: alice.owner, name: "laptop" });
    expect(JSON.stringify(listed)).not.toContain("kiwi_");

    const reg = kenv.API_KEYS.getByName("registry");
    const stored = await runInDurableObject(reg, (_i, s) => JSON.stringify(s.storage.sql.exec("SELECT * FROM keys").toArray()));
    expect(stored).not.toContain(alice.token);

    expect((await admin(`/keys/${second.id}`, "DELETE")).status).toBe(204);
    expect((await admin(`/keys/${second.id}`, "DELETE")).status).toBe(404);
    expect((await call("/kv/x", { headers: as(second.secret) })).status).toBe(401);
    expect((await call("/kv/x", { headers: as(alice.token) })).status).toBe(404); // the other key still works
  });

  it("validates owners and limits", async () => {
    for (const bad of [{ owner: "kv" }, { owner: "ver" }, { owner: "a/b" }, { owner: "" }, {}, { owner: "ok", limit: "lots" }]) {
      expect((await admin("/keys", "POST", bad)).status).toBe(400);
    }
    expect((await admin("/owners/kv", "PUT", { limit: 5 })).status).toBe(400);
    expect((await call("/admin/keys", { method: "POST", headers: as("admin"), body: "not json" })).status).toBe(400);
  });

  it("deletes an owner only once it has no keys and no data", async () => {
    const alice = await owner("1MB");
    const key = fresh();
    await put(alice.token, key, "kept");
    expect((await admin(`/owners/${alice.owner}`, "DELETE")).status).toBe(409); // has a key
    await call(`/kv/${key}`, { method: "DELETE", headers: as(alice.token) });
    await admin(`/keys/${alice.id}`, "DELETE");
    expect(await (await admin(`/owners/${alice.owner}`, "DELETE")).text()).toMatch(/4 bytes stored/); // still in retention

    const full = `${alice.owner}/${key}`;
    await runInDurableObject(keyStub(full), (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ?", 31 * 864e5);
    });
    await runDurableObjectAlarm(keyStub(full));
    expect((await admin(`/owners/${alice.owner}`, "DELETE")).status).toBe(204);
    expect((await admin(`/owners/${alice.owner}`)).status).toBe(404);
    expect((await admin(`/owners/${alice.owner}`, "DELETE")).status).toBe(404);
  });

  it("keeps an owner whose values are all empty until they are purged", async () => {
    const alice = await owner();
    const key = fresh();
    await put(alice.token, key, "");
    expect((await usage(alice.token)).used).toBe(0);
    await admin(`/keys/${alice.id}`, "DELETE");
    const res = await admin(`/owners/${alice.owner}`, "DELETE");
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/still has values stored/);

    // Same for a value homed in another region's bucket.
    const bob = await owner();
    await put(bob.token, `id:${key}`, "");
    await admin(`/keys/${bob.id}`, "DELETE");
    expect((await admin(`/owners/${bob.owner}`, "DELETE")).status).toBe(409);

    const again = (await (await admin("/keys", "POST", { owner: alice.owner })).json()) as { id: string; secret: string };
    await call(`/kv/${key}`, { method: "DELETE", headers: as(again.secret) });
    await admin(`/keys/${again.id}`, "DELETE");
    const full = `${alice.owner}/${key}`;
    await runInDurableObject(keyStub(full), (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ?", 31 * 864e5);
    });
    await runDurableObjectAlarm(keyStub(full));
    expect((await admin(`/owners/${alice.owner}`, "DELETE")).status).toBe(204);
  });

  it("refuses unknown keys", async () => {
    for (const t of ["kiwi_unknown", "not-a-key"]) expect((await call("/kv/x", { headers: as(t) })).status).toBe(401);
  });
});

describe("unknown keys", () => {
  const from = (ip: string, token: string) => call("/kv/x", { headers: { ...as(token), "CF-Connecting-IP": ip } });
  /** How many lookups reach the registry while `fn` runs. */
  const lookups = async (fn: () => Promise<unknown>) => {
    const spy = vi.spyOn(ApiKeys.prototype, "lookup");
    await fn();
    const n = spy.mock.calls.length;
    spy.mockRestore();
    return n;
  };
  const many = async (ip: string, count: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i++) statuses.push((await from(ip, `kiwi_${fresh("no")}`)).status);
    return statuses;
  };

  it("stop reaching the registry once an address has sent too many", async () => {
    let statuses: number[] = [];
    expect(await lookups(async () => void (statuses = await many("192.0.2.1", 60)))).toBe(50);
    expect(statuses).toEqual([...Array(50).fill(401), ...Array(10).fill(429)]);
    expect((await from("192.0.2.1", "kiwi_another")).headers.get("Retry-After")).toBe("10");
    expect((await from("192.0.2.2", "kiwi_another")).status).toBe(401); // another address has its own count
  });

  it("don't affect keys in use, and real keys don't count", async () => {
    const used = await owner();
    expect((await from("192.0.2.3", used.token)).status).toBe(404);
    // More real keys than the count allows, each sent twice at once.
    const keys = await Promise.all(Array.from({ length: 60 }, () => owner()));
    for (let i = 0; i < keys.length; i += 20) {
      const res = await Promise.all(keys.slice(i, i + 20).flatMap((k) => [from("192.0.2.3", k.token), from("192.0.2.3", k.token)]));
      expect(res.every((r) => r.status === 404)).toBe(true);
    }
    await many("192.0.2.3", 50);
    expect((await from("192.0.2.3", "kiwi_one-more")).status).toBe(429);
    expect((await from("192.0.2.3", used.token)).status).toBe(404);
  });

  it("are looked up again in the next window", async () => {
    await many("192.0.2.4", 50);
    expect((await from("192.0.2.4", "kiwi_later")).status).toBe(429);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_001);
    try {
      expect((await from("192.0.2.4", "kiwi_later")).status).toBe(401);
    } finally {
      clock.mockRestore();
    }
  });

  it("are counted by IPv4 address or IPv6 /64", () => {
    expect(addressGroup("192.0.2.1")).toBe("192.0.2.1");
    expect(addressGroup("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
    expect(addressGroup("2001:DB8:0001:2::9")).toBe("2001:db8:1:2");
    expect(addressGroup("2001:db8::1")).toBe("2001:db8:0:0");
    expect(addressGroup("::1")).toBe("0:0:0:0");
  });
});

describe("owners", () => {
  it("each get their own namespace, invisible to others", async () => {
    const alice = await owner();
    const bob = await owner();
    const key = fresh();
    const res = await put(alice.token, key, "alice's");
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;

    expect((await call(`/kv/${key}`, { headers: as(bob.token) })).status).toBe(404);
    expect((await call(`/kv/${key}`)).status).toBe(404); // the shared namespace (anonymous here)
    expect((await put(bob.token, key, "bob's")).status).toBe(200);
    expect(await (await call(`/kv/${key}`, { headers: as(alice.token) })).text()).toBe("alice's");
    expect(await (await call(`/kv/${key}`, { headers: as(bob.token) })).text()).toBe("bob's");

    expect(await rawBlob(`${alice.owner}/ver/${key}/${vid}`)).not.toBeNull();
    await settle(`${alice.owner}/${key}`, `${bob.owner}/${key}`);
    const list = (await (await call(`/kv?prefix=${key}`, { headers: as(alice.token) })).json()) as { keys: Array<{ Key: string }> };
    expect(list.keys.map((k) => k.Key)).toEqual([key]);
    expect(((await (await call(`/kv?prefix=${key}`)).json()) as { keys: unknown[] }).keys).toEqual([]);
  });

  it("share one namespace and limit across their keys", async () => {
    const alice = await owner(1000);
    const laptop = ((await (await admin("/keys", "POST", { owner: alice.owner })).json()) as { secret: string }).secret;
    const key = fresh();
    await put(alice.token, key, "x".repeat(600));
    expect(await (await call(`/kv/${key}`, { headers: as(laptop) })).text()).toBe("x".repeat(600));
    expect((await put(laptop, fresh(), "y".repeat(600))).status).toBe(507);
  });

  it("/usage is for API keys only", async () => {
    expect((await call("/usage")).status).toBe(404);
    const alice = await owner();
    expect(await usage(alice.token)).toEqual({ owner: alice.owner, used: 0, limit: null });
  });
});

describe("storage limits", () => {
  it("refuse writes past the limit with 507", async () => {
    const alice = await owner("1KB");
    expect((await put(alice.token, fresh(), "x".repeat(600))).status).toBe(200);
    const res = await put(alice.token, fresh(), "y".repeat(600));
    expect(res.status).toBe(507);
    expect(res.headers.get("X-Storage-Used")).toBe("600");
    expect(res.headers.get("X-Storage-Limit")).toBe("1000");
    expect(await usage(alice.token)).toMatchObject({ used: 600, limit: 1000 });
  });

  it("count counter steps too", async () => {
    const alice = await owner(100);
    const counter = fresh();
    expect((await put(alice.token, fresh(), "x".repeat(98))).status).toBe(200);
    const step = () => call(`/kv/${counter}/incr`, { method: "POST", headers: as(alice.token) });
    expect(await (await step()).text()).toBe("1");
    expect(await (await step()).text()).toBe("2");
    expect((await step()).status).toBe(507);
    expect(await usage(alice.token)).toMatchObject({ used: 100, limit: 100 });
    expect((await call(`/kv/${counter}`)).status).toBe(404); // in Alice's namespace, not the shared one
  });

  it("can be changed or removed, and the owner list shows usage", async () => {
    const alice = await owner(100);
    expect((await put(alice.token, fresh(), "z".repeat(101))).status).toBe(507);
    expect(await (await admin(`/owners/${alice.owner}`, "PUT", { limit: "1KiB" })).json()).toMatchObject({ limit: 1024, keys: 1 });
    expect((await put(alice.token, fresh(), "z".repeat(101))).status).toBe(200);
    await admin(`/owners/${alice.owner}`, "PUT", { limit: null });
    expect((await put(alice.token, fresh(), "z".repeat(5000))).status).toBe(200);

    const owners = (await (await admin("/owners")).json()) as { owners: Array<{ owner: string; used: number; limit: number | null }> };
    expect(owners.owners.find((o) => o.owner === alice.owner)).toMatchObject({ used: 5101, limit: null });
    expect(await (await admin(`/owners/${alice.owner}`)).json()).toMatchObject({ used: 5101 });
    expect((await admin("/owners/nobody-here")).status).toBe(404);
  });

  it("count history, and give space back when old versions are pruned", async () => {
    const alice = await owner("10KB");
    const key = fresh();
    for (const size of [100, 200, 300]) await put(alice.token, key, "v".repeat(size));
    expect((await usage(alice.token)).used).toBe(600); // all three versions are kept
    await put(alice.token, key, "v".repeat(400)); // MAX_VERSIONS is 3 in tests: the 100-byte one goes
    await settle(`${alice.owner}/${key}`);
    expect((await usage(alice.token)).used).toBe(900);
  });

  it("give space back when a deleted key is purged", async () => {
    const alice = await owner();
    const key = fresh();
    await put(alice.token, key, "d".repeat(700));
    await call(`/kv/${key}`, { method: "DELETE", headers: as(alice.token) });
    expect((await usage(alice.token)).used).toBe(700); // still restorable during retention
    const full = `${alice.owner}/${key}`;
    await runInDurableObject(keyStub(full), (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", 31 * 864e5);
    });
    expect(await runDurableObjectAlarm(keyStub(full))).toBe(true);
    expect((await usage(alice.token)).used).toBe(0);
  });

  it("refuse a streamed upload over the limit before reading it", async () => {
    const alice = await owner("100KiB");
    const res = await put(alice.token, fresh(), new Uint8Array(300 * 1024)); // above the 256 KiB stream threshold
    expect(res.status).toBe(507);
    expect((await usage(alice.token)).used).toBe(0);
  });

  it("hold under parallel writes", async () => {
    const alice = await owner(2000);
    const results = await Promise.all(Array.from({ length: 5 }, () => put(alice.token, fresh(), "p".repeat(600))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3); // 3 × 600 fits in 2000; a 4th would not
    expect(results.filter((r) => r.status === 507)).toHaveLength(2);
    expect((await usage(alice.token)).used).toBe(1800);
  });
});

describe("rekey covers owner namespaces", () => {
  it("re-encrypts keys stored under an owner's prefix", async () => {
    const alice = await owner();
    const key = fresh();
    await put(alice.token, key, "plain before encryption");
    const full = `${alice.owner}/${key}`;
    kenv.ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    try {
      let cursor = "";
      const errors: unknown[] = [];
      do {
        const res = await admin(`/rekey?mode=reencrypt&limit=3${cursor ? `&cursor=${cursor}` : ""}`, "POST");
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
      kenv.ENCRYPTION_KEY = "";
    }
  });
});
