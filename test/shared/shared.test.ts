import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearKeyCache } from "../../src/apikeys";
import type { KiwiEnv, SharedTables } from "../../src/config";
import { keyApi } from "../../src/key-api";
import { placeOf, type SharedKeys } from "../../src/shared-keys";
import { blobStore } from "../../src/storage";
import { ownStub, rawBlob, sharedStub } from "../helpers";

// Shared tables on their own and moving keys in and out: this project starts
// with SHARED_TABLES "on" and real timings, and its tests switch the mode.
// The usual behavior is covered by running every other test both ways.
const kenv = env as unknown as KiwiEnv & Record<string, any>;
const DAY = 864e5;
let n = 0;
const fresh = (base = "sh") => `${base}-${Date.now()}-${n++}`;
const text = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const mode = (m: SharedTables) => void (kenv.SHARED_TABLES = m);

async function owner(limit?: string) {
  const name = fresh("owner");
  const res = await call("/admin/keys", { method: "POST", headers: as("admin"), body: JSON.stringify({ owner: name, ...(limit ? { limit } : {}) }) });
  const token = ((await res.json()) as { secret: string }).secret;
  const kv = (key: string, init: RequestInit = {}) => call(`/kv/${key}`, { ...init, headers: { ...as(token), ...(init.headers as Record<string, string>) } });
  return {
    name,
    kv,
    put: (key: string, body: BodyInit, headers?: Record<string, string>) => kv(key, { method: "PUT", body, headers }),
    read: async (key: string) => (await kv(key)).text(),
    versions: async (key: string) => (await (await kv(`${key}/versions`)).json()) as Array<{ VersionID: string; IsDeleteMarker: boolean }>,
    used: async () => ((await (await call("/usage", { headers: as(token) })).json()) as { used: number }).used,
    keys: async () => ((await (await call("/kv", { headers: as(token) })).json()) as { keys: Array<{ Key: string }> }).keys.map((k) => k.Key),
  };
}
const inTable = <T>(full: string, fn: (inst: any, s: DurableObjectState) => T | Promise<T>) => runInDurableObject<SharedKeys, T>(sharedStub(full), fn);
const rowIn = (full: string) =>
  inTable(full, (_i, s) =>
    s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'keys'").toArray().length === 0
      ? null
      : (s.storage.sql.exec<{ data: string; wake: number | null }>("SELECT data, wake FROM keys WHERE key = ?", full).toArray()[0] ?? null),
  );
/** Whether a key's own object stores anything. */
const ownHas = (full: string) =>
  runInDurableObject(ownStub(full), (_i, s) => s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'versions'").toArray().length > 0);
/** Every page of /admin/move: all keys there are, those of the tests before too, so it can take a slow machine over 5 s. */
async function moveAll() {
  let cursor = "";
  let keys = 0;
  const errors: unknown[] = [];
  do {
    const res = await call(`/admin/move?limit=5${cursor && `&cursor=${encodeURIComponent(cursor)}`}`, { method: "POST", headers: as("admin") });
    expect(res.status).toBe(200);
    const page = (await res.json()) as { keys: number; errors: unknown[]; cursor: string | null };
    keys += page.keys;
    errors.push(...page.errors);
    cursor = page.cursor ?? "";
  } while (cursor);
  return { keys, errors };
}
/** Waits for the storage total a burst of writes sends last. */
const settled = (full: string) => inTable(full, (i) => i.settleNow());

beforeEach(() => {
  clearKeyCache();
  mode("on");
});
afterEach(() => mode("on"));

describe("what a shared table writes", () => {
  /** Rows written by the table's own statements during fn. */
  async function rows(full: string, fn: () => Promise<unknown>): Promise<number> {
    await inTable(full, (inst) => {
      const { sql } = inst.table;
      inst.cursors = [];
      inst.table.sql = { exec: (...a: unknown[]) => (inst.cursors.push(sql.exec(...a)), inst.cursors.at(-1)) };
      inst.uncount = () => (inst.table.sql = sql);
      for (const o of inst.open.values()) o.index.table = inst.table;
    });
    await fn();
    return inTable(full, (inst) => {
      inst.uncount();
      return inst.cursors.reduce((w: number, c: { rowsWritten: number }) => w + c.rowsWritten, 0);
    });
  }

  it("one row for a write, new key or not, however full the history", async () => {
    const alice = await owner();
    await alice.put("first", "makes the table");
    const full = `${alice.name}/k`;
    const write = (body: string, headers?: Record<string, string>) => async () => {
      expect((await alice.put("k", body, headers)).status).toBe(200);
      await sharedStub(full).settle(full);
    };
    expect(await rows(full, write("1"))).toBe(1);
    for (const v of ["2", "3", "4", "5"]) expect(await rows(full, write(v))).toBe(1); // MAX_VERSIONS is 3
    expect(await alice.versions("k")).toHaveLength(3);
    expect(await rows(full, () => alice.read("k"))).toBe(0);
    // An expiry or a delete also goes into the index of what to wake for.
    expect(await rows(full, write("6", { "Kiwi-Expires-In": "600" }))).toBe(2);
    expect(await rows(full, write("7", { "Kiwi-Expires-In": "900" }))).toBeLessThanOrEqual(3);
  });

  it("uses no object of the key's own, and nothing at all for keys that are only read", async () => {
    const alice = await owner();
    expect((await alice.kv("nothing")).status).toBe(404);
    expect(await inTable(`${alice.name}/nothing`, (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'keys'").toArray())).toEqual([]);
    await alice.put("k", "v");
    expect(await ownHas(`${alice.name}/k`)).toBe(false);
  });
});

describe("a namespace's total, kept beside its keys", () => {
  /** What the object does for the total during fn: calls to a UsageObject, and times it is stored. */
  async function work(full: string, fn: () => Promise<unknown>): Promise<{ calls: number; stored: number }> {
    await inTable(full, (inst, s) => {
      const { usage } = inst;
      const { put } = s.storage.kv;
      inst.seen = { calls: 0, stored: 0 };
      inst.usage = () => new Proxy(usage.call(inst), { get: (t: any, name) => (...a: unknown[]) => (inst.seen.calls++, t[name](...a)) });
      s.storage.kv.put = (...a: [string, unknown]) => (inst.seen.stored++, put.apply(s.storage.kv, a));
      inst.unwatch = () => ((inst.usage = usage), (s.storage.kv.put = put));
    });
    try {
      await fn();
    } finally {
      await inTable(full, (inst) => void inst.unwatch());
    }
    return inTable(full, (inst) => inst.seen);
  }
  /** As if the object was stopped and started again. */
  const restart = (full: string) =>
    inTable(full, (inst) => {
      inst.open.clear();
      Object.assign(inst, { total: undefined, exact: false, recountAt: 0, unsaved: { changes: 0, bytes: 0 }, held: 0 });
    });
  const sum = (full: string) => inTable(full, (_i, s) => s.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM keys").one().n);

  it("counts every write at once, with no call and seldom a row", async () => {
    const alice = await owner("10000");
    const full = `${alice.name}/any`;
    await alice.put("first", "1");
    const { calls, stored } = await work(full, async () => {
      for (let i = 0; i < 60; i++) expect((await alice.put(`k${i % 30}`, "22")).status).toBe(200);
      expect(await alice.used()).toBe(121);
      await alice.kv("k0", { method: "DELETE" });
      await sharedStub(`${alice.name}/k0`).settle(`${alice.name}/k0`);
    });
    expect(calls).toBe(0);
    expect(stored).toBe(1); // of 61 changes
    // MAX_VERSIONS is 3: the delete marker is the third, and nothing was dropped.
    expect(await alice.used()).toBe(121);
    expect(await sum(full)).toBe(121);
    expect((await call(`/admin/owners/${alice.name}`, { headers: as("admin") }).then((r) => r.json()) as { used: number }).used).toBe(121);
  });

  it("stores the total with a large value at once", async () => {
    const alice = await owner();
    await alice.put("first", "1");
    expect((await work(`${alice.name}/any`, () => alice.put("big", "x".repeat(70_000)))).stored).toBe(1);
  });

  it("holds the limit exactly, for writes that come together too", async () => {
    const alice = await owner("1000");
    const full = `${alice.name}/any`;
    await alice.put("first", "x".repeat(100));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => alice.put(`k${i}`, "x".repeat(100))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(results.filter((r) => r.status === 507)).toHaveLength(11);
    expect(await alice.used()).toBe(1000);
    expect((await alice.put("more", "y")).status).toBe(507);
    // Nothing is held any more once they are done.
    expect(await inTable(full, (inst) => inst.held)).toBe(0);
  });

  it("gives back what a refused or failed write held", async () => {
    const alice = await owner("1000");
    const full = `${alice.name}/any`;
    await alice.put("k", "12345");
    expect((await alice.put("k", "no", { "If-None-Match": "*" })).status).toBe(412);
    const store = blobStore(kenv) as any;
    store.putBlob = () => Promise.reject(new Error("bucket unavailable"));
    try {
      expect((await alice.put("k", "lost")).status).toBeGreaterThanOrEqual(500);
    } finally {
      delete store.putBlob;
    }
    expect(await inTable(full, (inst) => inst.held)).toBe(0);
    expect(await alice.used()).toBe(5);
  });

  it("finds what was forgotten when the object stopped", async () => {
    const alice = await owner("100");
    const full = `${alice.name}/any`;
    await alice.put("a", "12345"); // stored with the first key
    await alice.put("b", "12345"); // only in memory
    await restart(full);
    // Reading the usage always gives the right total.
    expect(await alice.used()).toBe(10);
    await alice.put("c", "12345");
    await restart(full);
    // A write goes by the total stored last...
    expect((await sharedStub(full).stored(alice.name, true))!.used).toBe(10);
    expect((await alice.put("d", "x".repeat(90))).status).toBe(200);
    expect(await sum(full)).toBe(105);
    expect((await alice.put("e", "1")).status).toBe(507);
    // ...until it is time to add it all up again.
    await restart(full);
    await inTable(full, (_i, s) => s.storage.kv.put("total", { ...s.storage.kv.get<object>("total"), n: 0, at: Date.now() - 1 }));
    await alice.put("a", "123456");
    await inTable(full, (inst) => inst.recounting);
    expect(await inTable(full, (inst) => [inst.total, inst.exact])).toEqual([await sum(full), true]);
  });

  it("adds up many keys in steps, with the changes made meanwhile", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    await Promise.all(Array.from({ length: 40 }, (_, i) => alice.put(`k${i}`, "12345", { "Kiwi-Max-Versions": "1" })));
    await restart(full);
    await inTable(full, (inst) => (inst.page = 3));
    const [used] = await Promise.all([
      alice.used(),
      ...Array.from({ length: 40 }, (_, i) => (i % 2 ? alice.put(`k${i}`, "123") : alice.put(`new${i}`, "1234567"))),
    ]);
    expect(used).toBeGreaterThan(0);
    await Promise.all((await alice.keys()).map((k) => sharedStub(`${alice.name}/${k}`).settle(`${alice.name}/${k}`)));
    expect(await alice.used()).toBe(20 * 5 + 20 * 3 + 20 * 7);
    expect(await sum(full)).toBe(300);
  });

  it("counts an owner's writes in progress before the owner can be deleted", async () => {
    const alice = await owner();
    await alice.put("k", "");
    await inTable(`${alice.name}/k`, (inst) => (inst.held = 5));
    expect((await call(`/admin/owners/${alice.name}`, { method: "DELETE", headers: as("admin") })).status).toBe(409);
    await inTable(`${alice.name}/k`, (inst) => (inst.held = 0));
  });
});

describe("two keys with the same place in the table", () => {
  it("keeps them apart, through restarts, deletes and expiries", async () => {
    const alice = await owner();
    const full = (k: string) => `${alice.name}/${k}`;
    const reopen = () => inTable(full("a"), (inst) => inst.open.clear());
    // Every key wants the same place.
    await inTable(full("a"), (inst) => (inst.table.place = () => 7));
    const keys = ["a", "b", "c"];
    for (const k of keys) await alice.put(k, `${k}1`);
    await reopen();
    for (const k of keys) await alice.put(k, `${k}22`);
    await reopen();
    for (const k of keys) expect(await alice.read(k)).toBe(`${k}22`);
    for (const k of keys) expect(await alice.versions(k)).toHaveLength(2);
    expect((await alice.kv("d")).status).toBe(404);
    const ids = () => inTable(full("a"), (_i, s) => s.storage.sql.exec<{ id: number; key: string }>("SELECT id, key FROM keys ORDER BY id DESC").toArray().map((r) => [r.key.split("/")[1], r.id]));
    expect(await ids()).toEqual([["a", 7], ["b", -1], ["c", -2]]);

    // The key in the shared place goes for good; the others are still found, and it can come back.
    const purge = async (k: string) => {
      await alice.put(k, "x", { "Kiwi-Expires-In": "60" });
      await sharedStub(full(k)).settle(full(k));
      await inTable(full(k), (inst, s) => {
        inst.open.clear();
        const { data } = s.storage.sql.exec<{ data: string }>("SELECT data FROM keys WHERE key = ?", full(k)).one();
        s.storage.sql.exec("UPDATE keys SET data = ?, wake = 1 WHERE key = ?", JSON.stringify({ ...JSON.parse(data), e: 1 }), full(k));
        inst.notBefore = 0;
      });
      await inTable(full(k), (inst) => inst.alarm());
      expect((await alice.kv(k)).status).toBe(404);
    };
    await purge("a");
    await reopen();
    expect(await alice.read("b")).toBe("b22");
    expect(await alice.read("c")).toBe("c22");
    await alice.put("a", "again");
    await purge("b");
    await reopen();
    expect(await ids()).toEqual([["a", 7], ["c", -2]]);
    expect(await inTable(full("a"), (_i, s) => s.storage.sql.exec("SELECT key FROM clashes").toArray())).toEqual([{ key: full("c") }]);
    expect([await alice.read("a"), await alice.read("c")]).toEqual(["again", "c22"]);
    expect(await alice.used()).toBe("again".length + "c1".length + "c22".length);
  });

  it("never changes a key's place", () => {
    // Stored keys are looked for there: a new hash would lose them all.
    expect([placeOf(""), placeOf("alice/user:1"), placeOf("alice/ключ")]).toEqual([3338908027751811, 4733245563633039, 5355127936520436]);
    const seen = new Set(Array.from({ length: 200_000 }, (_, i) => placeOf(`alice/user:${i}:cart`)));
    expect(seen.size).toBe(200_000);
    expect(Math.min(...[...seen].slice(0, 50_000))).toBeGreaterThanOrEqual(0);
  });
});

describe("a table from before keys had a place of their own", () => {
  it("is rewritten once, with everything in it", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    await alice.put("k", "one");
    await alice.put("k", "two", { "Kiwi-Max-Versions": "2" });
    await alice.put("temp", "12345", { "Kiwi-Expires-In": "600" });
    const before = [await alice.versions("k"), await alice.versions("temp")];
    await inTable(full, (inst, s) => {
      const { sql, kv } = s.storage;
      const rows = sql.exec<{ key: string; wake: number | null; data: string }>("SELECT key, wake, data FROM keys").toArray();
      sql.exec("DROP TABLE keys");
      sql.exec("CREATE TABLE keys (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, wake INTEGER, data TEXT NOT NULL)");
      sql.exec("CREATE INDEX keys_wake ON keys (wake) WHERE wake IS NOT NULL");
      for (const r of rows) sql.exec("INSERT INTO keys (key, wake, data) VALUES (?, ?, ?)", r.key, r.wake, r.data);
      kv.delete("total");
      inst.open.clear();
      Object.assign(inst, { total: undefined, exact: false });
      inst.upgrade();
      inst.upgrade(); // nothing more to do
    });
    expect([await alice.versions("k"), await alice.versions("temp")]).toEqual(before);
    expect(await alice.read("k")).toBe("two");
    expect(await alice.used()).toBe(11);
    expect((await rowIn(`${alice.name}/temp`))!.wake).toBeGreaterThan(Date.now());
    expect(await inTable(full, (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'old%'").toArray())).toEqual([]);
  });
});

describe("storage counted in batches, while keys are moving", () => {
  beforeEach(() => mode("move"));

  /** Runs fn and gives back the calls to the counter: [added, released] each. */
  async function sent(full: string, fn: () => Promise<unknown>): Promise<number[][]> {
    const calls: number[][] = [];
    await inTable(full, (inst) => {
      const real = inst.usage;
      inst.usage = () => ({
        reserve: (...a: unknown[]) => real.call(inst).reserve(...a),
        settle: (...a: number[]) => (calls.push(a), real.call(inst).settle(...a)),
      });
      inst.restoreUsage = () => (inst.usage = real);
    });
    await fn();
    await inTable(full, (inst) => inst.restoreUsage());
    return calls;
  }
  /** As if the last total was sent long enough ago. */
  const later = (full: string) => inTable(full, (inst) => (inst.lastSettle = 0));

  it("counts a write on its own at once, and never waits after it", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    await alice.put("k", "1");
    const calls = await sent(full, async () => {
      for (const body of ["22", "333", "4444"]) {
        await later(full);
        await alice.put("k", body);
        // Nothing left that would keep the object awake.
        expect(await inTable(full, (inst) => [inst.batch, inst.pending])).toEqual([null, { added: 0, released: 0 }]);
      }
    });
    // One call each, also for the last write, which drops the first version (MAX_VERSIONS is 3).
    expect(calls).toEqual([[2, 2], [3, 3], [3, 4]]);
    expect(await alice.used()).toBe(9);
  });

  it("counts a deleted key's versions soon after, in one call", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    for (const body of ["1", "22", "333"]) await alice.put("k", body);
    await settled(full);
    expect(await alice.used()).toBe(6);
    await later(full);
    const calls = await sent(full, async () => {
      expect((await alice.kv("k", { method: "DELETE" })).status).toBe(204);
      await sharedStub(`${alice.name}/k`).settle(`${alice.name}/k`);
      await inTable(full, (inst) => inst.batch?.done);
    });
    expect(calls).toEqual([[-1, 0]]);
    expect(await alice.used()).toBe(5);
  });

  it("sends the total of a burst once writes pause, not after the full wait", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    await alice.put("a", "1");
    const start = Date.now();
    const calls = await sent(full, async () => {
      for (const k of ["b", "c", "d"]) await alice.put(k, "1");
      await inTable(full, (inst) => inst.batch.done);
    });
    expect(calls).toEqual([[3, 3]]);
    expect(Date.now() - start).toBeLessThan(3000); // a second's pause, not five
    expect(await alice.used()).toBe(4);
  });

  it("sends one total for many writes, and holds the limit before it is sent", async () => {
    const alice = await owner("1000");
    const full = `${alice.name}/any`;
    await alice.put("first", "x".repeat(100)); // sent at once
    expect(await alice.used()).toBe(100);

    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => alice.put(`k${i}`, "x".repeat(100))));
    // 9 more fit in 1000 bytes, though the counter has only been told about the first key.
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(results.filter((r) => r.status === 507)).toHaveLength(11);
    expect(await alice.used()).toBe(100);
    expect((await alice.put("more", "y")).status).toBe(507);

    await settled(full);
    expect(await alice.used()).toBe(1000);
    expect((await alice.put("more", "y")).status).toBe(507);
  });

  it("sends the last total by itself", async () => {
    const alice = await owner();
    kenv.SHARED_SETTLE_MS = "50";
    try {
      for (let i = 0; i < 5; i++) await alice.put(`k${i}`, "12345");
      await new Promise((r) => setTimeout(r, 200));
      expect(await alice.used()).toBe(25);
    } finally {
      delete kenv.SHARED_SETTLE_MS;
    }
  });

  it("keeps a total that could not be sent for the next write", async () => {
    const alice = await owner();
    const full = `${alice.name}/any`;
    await alice.put("a", "12345");
    await inTable(full, (inst) => {
      inst.lastSettle = 0;
      const real = inst.usage;
      inst.usage = () => ({ reserve: (...a: unknown[]) => real.call(inst).reserve(...a), settle: () => Promise.reject(new Error("counter unavailable")) });
      inst.restoreUsage = () => (inst.usage = real);
    });
    expect((await alice.put("b", "12345")).status).toBe(200);
    expect(await alice.used()).toBe(5);
    await inTable(full, (inst) => inst.restoreUsage());
    await settled(full);
    expect(await alice.used()).toBe(10);
  });
});

describe("one table, many keys", () => {
  it("reads everything back after the object restarts", async () => {
    const alice = await owner();
    await alice.put("k", "one", { "Kiwi-Max-Versions": "2", "Content-Type": "text/plain" });
    const at = Math.floor(Date.now() / 1000) + 900;
    await alice.put("k", "two", { "Kiwi-Expires-At": String(at), "Content-Type": "text/plain" });
    const before = await alice.versions("k");
    await sharedStub(`${alice.name}/k`).settle(`${alice.name}/k`);
    await inTable(`${alice.name}/k`, (inst) => inst.open.clear());
    expect(await alice.versions("k")).toEqual(before);
    const res = await alice.kv("k");
    expect(await res.text()).toBe("two");
    expect(res.headers.get("Kiwi-Expires-At")).toBe(String(at));
    expect(res.headers.get("Content-Type")).toBe("text/plain");
    expect((await alice.kv("k/versions")).headers.get("Kiwi-Max-Versions")).toBe("2");
  });

  it("ends many expired and deleted keys with one alarm, and leaves the others", async () => {
    const alice = await owner();
    const full = (k: string) => `${alice.name}/${k}`;
    for (let i = 0; i < 12; i++) await alice.put(`gone${i}`, "12345", { "Kiwi-Expires-In": "60" });
    await alice.put("later", "12345", { "Kiwi-Expires-In": "3600" });
    await alice.put("kept", "12345");
    await alice.put("deleted", "12345");
    await alice.kv("deleted", { method: "DELETE" });
    await Promise.all((await alice.keys()).concat("deleted").map((k) => sharedStub(full(k)).settle(full(k))));

    // Their time comes.
    await inTable(full("any"), (inst, s) => {
      inst.open.clear();
      for (const { key, data } of s.storage.sql.exec<{ key: string; data: string }>("SELECT key, data FROM keys").toArray()) {
        const d = JSON.parse(data);
        if (key.includes("/gone")) d.e = Date.now() - 1000;
        else if (key.endsWith("/deleted")) d.v[0][4] -= 31 * DAY;
        else continue;
        s.storage.sql.exec("UPDATE keys SET data = ?, wake = ? WHERE key = ?", JSON.stringify(d), Date.now() - 1000, key);
      }
    });
    expect(await runDurableObjectAlarm(sharedStub(full("any")))).toBe(true);
    expect((await alice.keys()).sort()).toEqual(["kept", "later"]);
    expect(await inTable(full("any"), (_i, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM keys").one().n)).toBe(2);
    expect(await alice.used()).toBe(10);
    // The alarm is set again, for the key that expires in an hour.
    expect(await inTable(full("any"), (_i, s) => s.storage.getAlarm())).toBeGreaterThan(Date.now() + 3000_000);
  });

  it("tries again later when a key's blobs can't be deleted", async () => {
    const alice = await owner();
    const full = `${alice.name}/k`;
    await alice.put("k", "12345", { "Kiwi-Expires-In": "60" });
    await sharedStub(full).settle(full);
    await inTable(full, (inst, s) => {
      inst.open.clear();
      const { data } = s.storage.sql.exec<{ data: string }>("SELECT data FROM keys").one();
      s.storage.sql.exec("UPDATE keys SET data = ?, wake = ?", JSON.stringify({ ...JSON.parse(data), e: 1 }), 1);
    });
    const store = blobStore(kenv) as any;
    const real = store.deleteBlobs.bind(store);
    store.deleteBlobs = () => Promise.reject(new Error("bucket unavailable"));
    try {
      await runDurableObjectAlarm(sharedStub(full));
    } finally {
      delete store.deleteBlobs;
    }
    expect(real).toBeTypeOf("function");
    expect(await rowIn(full)).not.toBeNull();
    expect((await alice.kv("k")).status).toBe(404); // expired all the same
    expect(await runDurableObjectAlarm(sharedStub(full))).toBe(true);
    expect(await rowIn(full)).toBeNull();
    expect(await alice.used()).toBe(0);
  });

  it("deletes a dropped version's blob at the next write when it couldn't at first", async () => {
    const alice = await owner();
    const full = `${alice.name}/k`;
    const first = (await alice.put("k", "0", { "Kiwi-Max-Versions": "1" })).headers.get("X-Version-Id")!;
    await sharedStub(full).settle(full);
    const store = blobStore(kenv) as any;
    store.deleteBlobs = () => Promise.reject(new Error("bucket unavailable"));
    try {
      expect((await alice.put("k", "1")).status).toBe(200);
      await sharedStub(full).settle(full);
    } finally {
      delete store.deleteBlobs;
    }
    expect(await rawBlob(`${alice.name}/ver/k/${first}`)).not.toBeNull();
    await inTable(full, (inst) => inst.open.clear()); // even after a restart
    await alice.put("k", "2");
    await sharedStub(full).settle(full);
    expect(await rawBlob(`${alice.name}/ver/k/${first}`)).toBeNull();
    expect(await alice.versions("k")).toHaveLength(1);
  });

  it("keeps the values in memory within bounds", async () => {
    const alice = await owner();
    const full = (i: number) => `${alice.name}/big${i}`;
    const value = new Uint8Array(250 * 1024).fill(1).buffer;
    const stub = sharedStub(full(0));
    for (let i = 0; i < 220; i += 20) await Promise.all(Array.from({ length: 20 }, (_, j) => stub.put(full(i + j), value)));
    await Promise.all(Array.from({ length: 220 }, (_, i) => stub.settle(full(i))));
    // 220 values of 250 KiB are more than the 48 MiB it keeps.
    const kept = await inTable(full(0), (inst) => [...inst.open.values()].reduce((n: number, o: any) => n + o.store.hotBytes, 0));
    expect(kept).toBeGreaterThan(40 * 1024 * 1024);
    expect(kept).toBeLessThanOrEqual(48 * 1024 * 1024);
    expect((await stub.get(full(0)))!.size).toBe(250 * 1024); // read from the bucket again
  });
});

describe("the same answers as an object per key", () => {
  it("through a long run of random calls", async () => {
    // Deterministic, so a failure can be run again.
    let seed = 42;
    const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
    const base = fresh("same");
    const apis = [
      { ...kenv, SHARED_TABLES: "off" },
      { ...kenv, SHARED_TABLES: "on" },
    ].map((e) => (key: string) => keyApi(e as unknown as KiwiEnv, key));
    const [a, b] = apis;
    // Two owners' worth of the same keys, one kept each way.
    const names = Array.from({ length: 4 }, (_, i) => [`${base}a/k${i}`, `${base}b/k${i}`] as const);
    const shape = (v: any) =>
      v === null || typeof v !== "object" ? v
        : { ok: v.ok, reason: v.reason, value: v.value instanceof ArrayBuffer ? new TextDecoder().decode(v.value) : v.value, size: v.size ?? v.entry?.size, type: v.contentType ?? v.entry?.contentType, removed: v.removed, bytes: v.bytes, setting: v.setting, applied: v.applied };
    for (let step = 0; step < 400; step++) {
      const [ka, kb] = names[rnd(names.length)];
      const what = rnd(10);
      const body = String(rnd(1000));
      const opts: any = { contentType: ["text/plain", null][rnd(2)], maxVersions: [null, 5][rnd(2)] };
      if (rnd(5) === 0) opts.keepVersions = [1, 2, 4, "default"][rnd(4)];
      if (rnd(8) === 0) opts.ifNoneMatch = true;
      const both = async (fn: (api: ReturnType<typeof a>, key: string) => Promise<unknown>) => {
        const [x, y] = await Promise.all([fn(a(ka), ka), fn(b(kb), kb)]);
        expect(shape(y), `step ${step}, call ${what}`).toEqual(shape(x));
      };
      if (what < 4) await both((s, k) => s.put(k, text(body), opts) as Promise<unknown>);
      else if (what < 5) await both((s, k) => s.incr(k, 3, { ...opts, ifNoneMatch: undefined }) as Promise<unknown>);
      else if (what < 6) await both((s, k) => s.delete(k, body.endsWith("7") ? { ifMatch: "0".repeat(28) } : {}) as Promise<unknown>);
      else if (what < 7) await both((s, k) => s.trim(k, 2, rnd(1) === 0 && step % 2 === 0) as Promise<unknown>);
      else if (what < 8) await both((s) => s.versionLimit(null) as Promise<unknown>);
      else await both((s, k) => s.get(k) as Promise<unknown>);
      await ownStub(ka).settle();
      await sharedStub(kb).settle(kb);
      const { used } = (await runInDurableObject(kenv.USAGE.getByName(`${base}a`), (_i, s) => ({ used: s.storage.kv.get<number>("used") ?? 0 })));
      expect(await inTable(kb, (inst) => inst.total), `total after step ${step}, call ${what}`).toBe(used);
      const lists = await Promise.all([a(ka).versions(), b(kb).versions()]);
      const plain = (l: any[]) => l.map((v) => [v.Size, v.IsDeleteMarker, v.Profile]);
      expect(plain(lists[1]), `versions after step ${step}, call ${what}`).toEqual(plain(lists[0]));
      // Every version listed can be read, on both sides.
      for (const [i, v] of lists[1].entries()) {
        if (v.IsDeleteMarker) continue;
        const [x, y] = await Promise.all([a(ka).get(ka, lists[0][i].VersionID), b(kb).get(kb, v.VersionID)]);
        expect(shape(y)).toEqual(shape(x));
      }
    }
  }, 60_000);
});

describe("moving keys", () => {
  /** An owner with a bit of everything, each key in an object of its own. */
  async function filled() {
    mode("off");
    const alice = await owner();
    await alice.put("plain", "v1");
    await alice.put("plain", "v2", { "Content-Type": "text/plain" });
    await alice.put("two", "a", { "Kiwi-Max-Versions": "2" });
    const at = Math.floor(Date.now() / 1000) + 3600;
    await alice.put("temp", "t", { "Kiwi-Expires-At": String(at) });
    await alice.put("removed", "r");
    await alice.kv("removed", { method: "DELETE" });
    kenv.ENCRYPTION_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
    await alice.put("secret", "s");
    const all = ["plain", "two", "temp", "removed", "secret"];
    await Promise.all(all.map((k) => ownStub(`${alice.name}/${k}`).settle()));
    const look = async () => ({
      plain: await alice.read("plain"),
      type: (await alice.kv("plain")).headers.get("Content-Type"),
      old: await (await alice.kv(`plain?version=${(await alice.versions("plain"))[1].VersionID}`)).text(),
      secret: await alice.read("secret"),
      expires: (await alice.kv("temp")).headers.get("Kiwi-Expires-At"),
      keep: (await alice.kv("two/versions")).headers.get("Kiwi-Max-Versions"),
      removed: (await alice.kv("removed")).status,
      versions: Object.fromEntries(await Promise.all(all.map(async (k) => [k, await alice.versions(k)] as const))),
      keys: await alice.keys(),
    });
    return { alice, all, look, at };
  }
  afterEach(() => void (kenv.ENCRYPTION_KEY = ""));

  it("brings each key over when it is next used, with its history and settings, and empties its own object", async () => {
    const { alice, all, look } = await filled();
    const before = await look();
    const used = await alice.used();
    mode("move");
    expect(await look()).toEqual(before);
    for (const k of all) {
      expect(await ownHas(`${alice.name}/${k}`), k).toBe(false);
      expect(await rowIn(`${alice.name}/${k}`), k).not.toBeNull();
    }
    await settled(`${alice.name}/any`);
    expect(await alice.used()).toBe(used);

    // Writes go on from there: a new version on top, the old ones still counted.
    const [latest] = await alice.versions("plain");
    expect((await alice.put("plain", "v3", { "If-Match": latest.VersionID })).status).toBe(200);
    expect(await alice.versions("plain")).toHaveLength(3);
    // The expiry and the retention have their alarm.
    expect((await rowIn(`${alice.name}/temp`))!.wake).toBe(Number(before.expires) * 1000);
    expect((await rowIn(`${alice.name}/removed`))!.wake).toBeGreaterThan(Date.now() + 29 * DAY);
    // Once everything has moved, nothing needs to look for old keys.
    mode("on");
    expect((await look()).removed).toBe(404);
    expect(await alice.read("secret")).toBe("s");
  });

  it("moves everything with /admin/move, and back", async () => {
    const { alice, all, look } = await filled();
    const before = await look();
    const used = await alice.used();
    expect((await call("/admin/move", { method: "POST", headers: as("admin") })).status).toBe(409); // "off"
    mode("move");
    const there = await moveAll();
    expect(there.errors).toEqual([]);
    expect(there.keys).toBeGreaterThanOrEqual(all.length);
    for (const k of all) expect(await ownHas(`${alice.name}/${k}`), k).toBe(false);
    mode("on");
    expect(await look()).toEqual(before);
    expect(await alice.used()).toBe(used);
    await alice.put("late", "12345"); // counted by the table alone
    all.push("late");
    Object.assign(before, await look());

    mode("back");
    expect(await alice.used()).toBe(used + 5);
    expect((await moveAll()).errors).toEqual([]);
    for (const k of all) {
      expect(await ownHas(`${alice.name}/${k}`), k).toBe(true);
      expect(await rowIn(`${alice.name}/${k}`), k).toBeNull();
    }
    await settled(`${alice.name}/any`);
    expect(await alice.used()).toBe(used + 5);
    mode("off");
    expect(await look()).toEqual(before);
    expect(await alice.used()).toBe(used + 5);
    // An expiring key has its own alarm again.
    expect(await runInDurableObject(ownStub(`${alice.name}/temp`), (_i, s) => s.storage.getAlarm())).toBe(Number(before.expires) * 1000);
    // And there once more, over what is left in memory.
    mode("move");
    expect(await look()).toEqual(before);
  }, 60_000);

  it("makes the table near the data when /admin/move is the first to use it, not near the caller", async () => {
    mode("off");
    const alice = await owner();
    await alice.put("k", "v");
    const real = kenv.SHARED!;
    const hints: Array<[string, unknown]> = [];
    kenv.SHARED = { getByName: (name: string, opts?: DurableObjectNamespaceGetDurableObjectOptions) => (hints.push([name, opts?.locationHint]), real.getByName(name, opts)) } as typeof real;
    const settings = kenv as { LOCATION_HINT?: string };
    settings.LOCATION_HINT = "apac-se";
    try {
      mode("move");
      expect((await moveAll()).errors).toEqual([]);
    } finally {
      kenv.SHARED = real;
      settings.LOCATION_HINT = "";
    }
    expect(hints.filter(([name]) => name === alice.name)).toEqual([[alice.name, "apac-se"]]);
  }, 60_000);

  it("moves a key once when many requests ask for it at the same time", async () => {
    mode("off");
    const alice = await owner();
    await alice.put("count", "10");
    mode("move");
    const results = await Promise.all(Array.from({ length: 10 }, () => alice.kv("count/incr", { method: "POST" })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await alice.read("count")).toBe("20");
  });

  it("refuses a write that still goes to the key's own object", async () => {
    mode("off");
    const alice = await owner();
    const full = `${alice.name}/k`;
    await alice.put("k", "v");
    // Handed over, and the last step not done yet.
    expect((await ownStub(full).handover())!.rows).toHaveLength(1);
    await expect(ownStub(full).put(full, text("lost")).then((r) => r.ok)).rejects.toThrow(/has moved/);
    mode("move");
    expect(await alice.read("k")).toBe("v");
  });

  it("does not bring a purged key back from a copy that could not be removed", async () => {
    mode("off");
    const alice = await owner();
    const full = `${alice.name}/k`;
    await alice.put("k", "old", { "Kiwi-Expires-In": "60" });
    mode("move");
    // The own object can't be reached for its last step.
    await inTable(full, (inst) => {
      inst.realDrop = inst.table.dropOwn;
      inst.table.dropOwn = () => Promise.reject(new Error("unreachable"));
    });
    expect(await alice.read("k")).toBe("old");
    expect(await ownHas(full)).toBe(true);
    expect(JSON.parse((await rowIn(full))!.data).l).toBe(1);
    const expire = () =>
      inTable(full, (inst, s) => {
        inst.open.clear();
        const { data } = s.storage.sql.exec<{ data: string }>("SELECT data FROM keys").one();
        s.storage.sql.exec("UPDATE keys SET data = ?, wake = 1", JSON.stringify({ ...JSON.parse(data), e: 1 }));
      });
    await expire();
    await runDurableObjectAlarm(sharedStub(full));
    expect(await rowIn(full)).not.toBeNull(); // the purge waits: the copy would come back
    await inTable(full, (inst) => (inst.table.dropOwn = inst.realDrop) && undefined);
    await runDurableObjectAlarm(sharedStub(full));
    expect(await rowIn(full)).toBeNull();
    expect(await ownHas(full)).toBe(false);
    expect((await alice.kv("k")).status).toBe(404);
    expect(await alice.versions("k")).toEqual([]);
  });

  it("leaves a new key's listing alone when an old object of its name is purged", async () => {
    // MAX_VERSIONS 1 and a delete: only a delete marker is left, which /admin/move doesn't see.
    mode("off");
    const alice = await owner();
    const full = `${alice.name}/k`;
    await alice.put("k", "v", { "Kiwi-Max-Versions": "1" });
    await alice.kv("k", { method: "DELETE" });
    await ownStub(full).settle();
    mode("on");
    await alice.put("k", "new");
    await sharedStub(full).settle(full);
    await runInDurableObject(ownStub(full), (_i, s) => void s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ?", 31 * DAY));
    expect(await runDurableObjectAlarm(ownStub(full))).toBe(true);
    expect(await ownHas(full)).toBe(false);
    expect(await alice.keys()).toEqual(["k"]);
    expect(await alice.read("k")).toBe("new");
  });
});

describe("settings", () => {
  it("fails loudly on a misspelled mode, instead of showing an empty store", async () => {
    mode("shared" as SharedTables);
    expect((await call("/readyz")).status).toBe(503);
    kenv.SHARED_TABLES = "on";
    expect((await call("/readyz")).status).toBe(200);
  });
});
