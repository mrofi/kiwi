import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { KeyObject } from "../src/key-object";
import { rawBlob } from "./helpers";

let n = 0;
const fresh = () => `st-${Date.now()}-${n++}`;
const stubFor = (key: string) => env.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
const bytes = (s: string) => new TextEncoder().encode(s).buffer;
const DAY = 24 * 60 * 60 * 1000;

/** Rows written by SQL statements during fn, counted from SQLite's own cursor metrics. */
async function rowsWritten(key: string, fn: (inst: KeyObject) => Promise<unknown>): Promise<number> {
  return runInDurableObject<KeyObject, number>(stubFor(key), async (inst: any, state) => {
    const exec = state.storage.sql.exec.bind(state.storage.sql);
    let w = 0;
    inst.sql = {
      exec: (...args: unknown[]) => {
        const c = (exec as any)(...args);
        const rows = c.toArray();
        w += c.rowsWritten;
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
            return rows[0];
          },
        };
      },
    };
    try {
      await fn(inst);
      await inst.settle(); // count the deferred housekeeping too
    } finally {
      inst.sql = state.storage.sql;
    }
    return w;
  });
}

/** Pretends the latest delete happened `days` ago. */
const ageDelete = (key: string, days: number) =>
  runInDurableObject(stubFor(key), (_i, state) => {
    state.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", days * DAY);
  });

describe("sqlite cost", () => {
  it("a write is one row, a write that prunes is two", async () => {
    const key = fresh();
    // The key's first write also creates its table and records its schema
    // version: a one-time cost.
    expect(await rowsWritten(key, (o) => o.put(key, bytes("1")))).toBeLessThanOrEqual(4);
    expect(await rowsWritten(key, (o) => o.put(key, bytes("2")))).toBe(1);
    expect(await rowsWritten(key, (o) => o.put(key, bytes("3")))).toBe(1);
    // MAX_VERSIONS is 3 in tests: the 4th write also deletes the oldest.
    expect(await rowsWritten(key, (o) => o.put(key, bytes("4")))).toBe(2);
  });

  it("a read of a missing key leaves no storage behind", async () => {
    const key = fresh();
    expect(await stubFor(key).get(key)).toBeNull();
    expect(await stubFor(key).versions()).toEqual([]);
    const size = await runInDurableObject(stubFor(key), (_i, s) => s.storage.sql.databaseSize);
    expect(size).toBeLessThan(16384);
  });
});

describe("cleanup of deleted keys", () => {
  it("keeps history during retention, then purges blobs and storage", async () => {
    const key = fresh();
    const stub = stubFor(key);
    const put = await stub.put(key, bytes("old"));
    if (!put.ok) throw new Error("put failed");
    const v1 = put.entry.versionId;
    await stub.delete(key);

    // Within retention the alarm leaves everything alone.
    await runDurableObjectAlarm(stub);
    expect(new TextDecoder().decode((await stub.get(key, v1))!.value)).toBe("old");

    await ageDelete(key, 31);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await stub.versions()).toEqual([]);
    expect(await stub.get(key, v1)).toBeNull();
    expect(await rawBlob(`ver/${key}/${v1}`)).toBeNull();
    const size = await runInDurableObject(stub, (_i, s) => s.storage.sql.databaseSize);
    expect(size).toBeLessThan(16384);

    // The key is usable again afterwards.
    const again = await stub.put(key, bytes("new"));
    expect(again.ok).toBe(true);
    expect(new TextDecoder().decode((await stub.get(key))!.value)).toBe("new");
  });

  it("a key written again after its delete is not purged", async () => {
    const key = fresh();
    const stub = stubFor(key);
    await stub.put(key, bytes("a"));
    await stub.delete(key);
    await ageDelete(key, 31);
    await stub.put(key, bytes("back"));
    await runDurableObjectAlarm(stub);
    expect(new TextDecoder().decode((await stub.get(key))!.value)).toBe("back");
    expect((await stub.versions()).length).toBe(3);
  });
});

describe("housekeeping after the reply", () => {
  /**
   * Makes marker updates wait for `gate`, recording the order of events.
   * The store object is shared, so the patch is removed after each test.
   */
  async function slowMarkers(key: string, gate: Promise<void>, log: string[]): Promise<() => Promise<void>> {
    const patch = (inst: unknown, on: boolean) => {
      const store = (inst as { markers: { putMarker: (m: unknown) => Promise<void> } }).markers as any;
      if (!on) return void delete store.putMarker;
      const original = store.putMarker.bind(store);
      store.putMarker = async (m: unknown) => {
        log.push("marker start");
        await gate;
        await original(m);
        log.push("marker done");
      };
    };
    await runInDurableObject<KeyObject, void>(stubFor(key), (inst) => patch(inst, true));
    return () => runInDurableObject<KeyObject, void>(stubFor(key), (inst) => patch(inst, false));
  }

  it("answers a write before its marker is updated", async () => {
    const key = fresh();
    let open!: () => void;
    const log: string[] = [];
    const restore = await slowMarkers(key, new Promise<void>((r) => (open = r)), log);
    try {
      expect((await stubFor(key).put(key, bytes("v1"))).ok).toBe(true);
      log.push("replied");
      // The value is readable before the marker exists.
      expect(new TextDecoder().decode((await stubFor(key).get(key))!.value)).toBe("v1");
      open();
      await stubFor(key).settle();
      expect(log).toEqual(["marker start", "replied", "marker done"]);
    } finally {
      open();
      await restore();
    }
  });

  it("does not start the next write until the previous one's housekeeping is done", async () => {
    const key = fresh();
    let open!: () => void;
    const log: string[] = [];
    const restore = await slowMarkers(key, new Promise<void>((r) => (open = r)), log);
    try {
      await stubFor(key).put(key, bytes("v1"));
      const second = stubFor(key).put(key, bytes("v2")).then(() => log.push("second replied"));
      await new Promise((r) => setTimeout(r, 50));
      expect(log).toEqual(["marker start"]); // the second write is still queued
      open();
      await second;
      await stubFor(key).settle();
      // Marker updates never overlap: each finishes before the next begins.
      expect(log.filter((e) => e.startsWith("marker"))).toEqual(["marker start", "marker done", "marker start", "marker done"]);
      expect(log).toContain("second replied");
    } finally {
      open();
      await restore();
    }
  });
});

describe("listing keys that have versions (for rekey)", () => {
  it("pages through every key once, including deleted ones and odd names", async () => {
    const { blobStore } = await import("../src/storage");
    const base = fresh();
    const keys = [`${base}.a b+c`, `${base}.x&y<z>`, `${base}.ünï`, `${base}.deleted`];
    for (const k of keys) await stubFor(k).put(k, bytes("v"));
    await stubFor(keys[3]).delete(keys[3]); // no marker now, but its versions remain

    const store = blobStore(env as any);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listPrefixes("ver/", { cursor }, 2);
      expect(page.prefixes.length).toBeLessThanOrEqual(2);
      seen.push(...page.prefixes.map((p) => p.slice("ver/".length, -1)));
      cursor = page.cursor ?? undefined;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length); // each key once, though some have several versions
    for (const k of keys) expect(seen).toContain(k);
  });

  it("lists the files under a prefix, a page at a time", async () => {
    const { blobStore } = await import("../src/storage");
    const store = blobStore(env as any);
    const dir = `_test-files-${Date.now()}/`;
    const names = ["a/1", "a/2", "b/1", "c"];
    for (const n of names) await store.putBlob(dir + n, new TextEncoder().encode(n).buffer as ArrayBuffer);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listPaths(dir, cursor, 3);
      expect(page.paths.length).toBeLessThanOrEqual(3);
      seen.push(...page.paths);
      cursor = page.cursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(names.map((n) => dir + n));
    expect((await store.listPaths(`${dir}a/`, undefined, 10)).paths).toEqual([`${dir}a/1`, `${dir}a/2`]);
    await store.deleteBlobs(seen);
  });
});
