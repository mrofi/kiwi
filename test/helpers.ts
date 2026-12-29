import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { type KiwiEnv, sharedTables } from "../src/config";
import { keyApi } from "../src/key-api";
import type { KeyObject } from "../src/key-object";
import { type SharedKeys, sharedKeys } from "../src/shared-keys";
import { blobStore } from "../src/storage";

const kenv = env as unknown as KiwiEnv;
const DAY = 24 * 60 * 60 * 1000;

/** Whether this project's keys are in shared tables: the same tests run both ways (vitest.config.ts). */
export const shared = ["move", "on"].includes(sharedTables(kenv));

/** Reads a stored object straight from a profile's backend (default: the default profile). */
export const rawBlob = (path: string, profile = "default") => blobStore(kenv, profile).getBlob(path);

/** What requests call for a key, in whichever object has it. */
export const stubFor = (key: string) => keyApi(kenv, key);

/** A key's own object. */
export const ownStub = (key: string) => kenv.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
/** The shared table that would have a key. */
export const sharedStub = (key: string) => sharedKeys(kenv, key);

/** Waits until a key's queued writes and their housekeeping (marker, pruning) have finished. */
export const settle = (...keys: string[]) => Promise.all(keys.map((k) => (shared ? sharedStub(k).settle(k) : ownStub(k).settle())));

/** Runs code in the object that has a key. */
export const inObjectOf = <T>(key: string, fn: (inst: any, state: DurableObjectState) => T | Promise<T>): Promise<T> =>
  shared ? runInDurableObject<SharedKeys, T>(sharedStub(key), fn) : runInDurableObject<KeyObject, T>(ownStub(key), fn);

/** Changes a key's row in the shared table behind the object's back, and has it read again. */
const editRow = (key: string, edit: (data: any) => void, wake?: number) =>
  runInDurableObject<SharedKeys, void>(sharedStub(key), async (inst: any, s) => {
    await inst.settle(key);
    const row = s.storage.sql.exec<{ data: string; wake: number | null }>("SELECT data, wake FROM keys WHERE key = ?", key).one();
    const data = JSON.parse(row.data);
    edit(data);
    s.storage.sql.exec("UPDATE keys SET data = ?, wake = ? WHERE key = ?", JSON.stringify(data), wake ?? row.wake, key);
    inst.open.delete(key);
  });

/** Pretends a key's latest delete happened `days` ago. */
export const ageDelete = (key: string, days: number) =>
  shared
    ? editRow(key, (d) => d.v.forEach((v: any[]) => v[6] && (v[4] -= days * DAY)), Date.now() - 1000)
    : runInDurableObject(ownStub(key), (_i, s) => {
        s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", days * DAY);
      });

/** Moves a key's expiry into the past, as if its time had come. */
export const expireNow = (key: string) =>
  shared
    ? editRow(key, (d) => (d.e = Date.now() - 1000), Date.now() - 1000)
    : runInDurableObject(ownStub(key), (_i, s) => {
        s.storage.kv.put("expires", Date.now() - 1000);
      });

/** Runs the alarm that ends a key's expiry or retention. */
export const runAlarm = (key: string): Promise<boolean> => (shared ? runDurableObjectAlarm(sharedStub(key)) : runDurableObjectAlarm(ownStub(key)));

/** When a key's alarm is due, or null. */
export const alarmAt = (key: string): Promise<number | null> =>
  shared
    ? runInDurableObject<SharedKeys, number | null>(sharedStub(key), (_i, s) => s.storage.sql.exec<{ wake: number | null }>("SELECT wake FROM keys WHERE key = ?", key).toArray()[0]?.wake ?? null)
    : runInDurableObject(ownStub(key), (_i, s) => s.storage.getAlarm());

export type StoredVersion = { version_id: string; enc: string; dek: ArrayBuffer | null; blob_gen: number };
/** A key's stored versions as its index has them, oldest first, delete markers left out. */
export const storedVersions = (key: string): Promise<StoredVersion[]> =>
  shared
    ? runInDurableObject<SharedKeys, StoredVersion[]>(sharedStub(key), (_i, s) => {
        const row = s.storage.sql.exec<{ data: string }>("SELECT data FROM keys WHERE key = ?", key).toArray()[0];
        const versions = (row ? JSON.parse(row.data).v : []) as any[][];
        return versions
          .filter((v) => !v[6])
          .reverse()
          .map((v) => ({ version_id: v[1], enc: v[8] ?? "plain", dek: v[9] ? (Uint8Array.from(atob(v[9]), (c) => c.charCodeAt(0)).buffer as ArrayBuffer) : null, blob_gen: v[10] ?? 0 }));
      })
    : runInDurableObject<KeyObject, StoredVersion[]>(ownStub(key), (_i, s) =>
        s.storage.sql.exec<StoredVersion>("SELECT version_id, enc, dek, blob_gen FROM versions WHERE deleted = 0 ORDER BY seq").toArray(),
      );

/** Adds versions to a key's index as an earlier Kiwi wrote them, newest last. */
export const addVersions = (key: string, list: Array<{ id: string; size: number; enc: string }>) =>
  shared
    ? editRow(key, (d) => {
        for (const v of list) d.v.unshift([d.v[0][0] + 1, v.id, "e", v.size, Date.now(), null, 0, "default", v.enc]);
      })
    : runInDurableObject(ownStub(key), (_i, s) => {
        for (const v of list) s.storage.sql.exec("INSERT INTO versions (version_id, etag, size, updated_at, enc) VALUES (?, 'e', ?, ?, ?)", v.id, v.size, Date.now(), v.enc);
      });
