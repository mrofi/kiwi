import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, sharedTables } from "./config";
import {
  type Accounts, type Change, countedBytes, type Entry, type EntryMeta, type IncrResult, type KeyIndex, type KeyState, KeyStore,
  type DeleteOptions, type DeleteResult, type ObjectVersion, type PutOptions, type PutResult, type RekeyResult, type Row, type TrimResult, type VersionLimit, wakeFor,
} from "./key-store";
import { createTable, migrate } from "./schema";
import { sharedKeys } from "./shared-keys";
import { splitKey } from "./storage";

export type {
  DeleteOptions, DeleteResult, Entry, EntryMeta, IncrResult, ObjectVersion, PutOptions, PutResult, RekeyResult, TrimResult, VersionLimit,
} from "./key-store";

/** Storage key of the key's own version setting (VersionLimit.setting). */
const KEEP = "keep";
/** Storage key of the latest value's expiry (epoch ms), when it has one. */
const EXPIRES = "expires";
/**
 * Storage key of the key's own name. An alarm needs it to find the key's
 * blobs and listing marker; ctx.id.name is not reliably set when an alarm
 * wakes the object.
 */
const KEY_NAME = "key";
/** Storage key set once the key was handed to its namespace's shared table. */
const MOVED = "moved";
/** Storage key set while the shared table may still hold a copy of a key that came back from it. */
const LEFT = "left";

/**
 * A key's index in a table of its own.
 *
 * The table is created on the first write, not in the constructor: an
 * object that only ever served reads (a GET of a missing key) then keeps
 * no storage at all, instead of a 16 KB empty database.
 *
 * seq is a plain rowid (no AUTOINCREMENT, so no sqlite_sequence write) and
 * version_id has no index: looking one up scans at most MAX_VERSIONS_CAP rows.
 * Each insert or delete is then exactly one row written. The schema itself
 * lives in schema.ts, with its migrations.
 */
class OwnIndex implements KeyIndex {
  private hasTable: boolean;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly sql: () => SqlStorage,
    private readonly beforeClear: (key: string) => Promise<void>,
  ) {
    this.hasTable = sql().exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'versions'").toArray().length > 0;
    // Runs before any request is delivered: the object's constructor is synchronous.
    if (this.hasTable) migrate(storage);
  }

  /** The key has been written since it was made or purged. */
  get exists(): boolean {
    return this.hasTable;
  }

  latest(): Row | null {
    if (!this.hasTable) return null;
    return this.sql().exec<Row>("SELECT * FROM versions ORDER BY seq DESC LIMIT 1").toArray()[0] ?? null;
  }

  find(versionId: string): Row | null {
    if (!this.hasTable) return null;
    return this.sql().exec<Row>("SELECT * FROM versions WHERE version_id = ?", versionId).toArray()[0] ?? null;
  }

  list(): Row[] {
    if (!this.hasTable) return [];
    return this.sql().exec<Row>("SELECT * FROM versions ORDER BY seq DESC").toArray();
  }

  get keep(): number | null {
    return this.storage.kv.get<number>(KEEP) ?? null;
  }

  get expires(): number | null {
    return this.storage.kv.get<number>(EXPIRES) ?? null;
  }

  async change(key: string, c: Change): Promise<Row | null> {
    const { kv } = this.storage;
    const row = c.add ? this.insert(c.add) : null;
    if (c.patch) {
      const { seq, ...columns } = c.patch;
      const names = Object.keys(columns) as Array<keyof typeof columns>;
      this.sql().exec(`UPDATE versions SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE seq = ?`, ...names.map((n) => columns[n] as SqlStorageValue), seq);
    }
    if (c.dropTo !== undefined) this.sql().exec("DELETE FROM versions WHERE seq <= ?", c.dropTo);
    if (c.keep === null) kv.delete(KEEP);
    else if (c.keep !== undefined) kv.put(KEEP, c.keep);
    if (c.expires === null) kv.delete(EXPIRES);
    else if (c.expires !== undefined) kv.put(EXPIRES, c.expires);
    if (c.wake === null) await this.storage.deleteAlarm();
    else if (c.wake !== undefined) {
      if (kv.get<string>(KEY_NAME) !== key) kv.put(KEY_NAME, key);
      await this.storage.setAlarm(c.wake);
    }
    return row;
  }

  private insert(row: Change["add"] & {}): Row {
    if (!this.hasTable) {
      createTable(this.storage);
      this.hasTable = true;
    }
    return this.sql()
      .exec<Row>(
        "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted, storage_profile, enc, dek) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *",
        row.version_id, row.etag, row.size, row.content_type, row.updated_at, row.deleted, row.storage_profile, row.enc, row.dek,
      )
      .one();
  }

  async clear(key: string): Promise<void> {
    await this.beforeClear(key);
    await this.storage.deleteAll();
    this.hasTable = false;
  }

  /** The storage was emptied from outside. */
  reset(): void {
    this.hasTable = false;
  }

  /** Fills an empty index with a key's state from elsewhere. */
  async load(key: string, s: KeyState, wake: number | null): Promise<void> {
    for (const row of [...s.rows].reverse()) {
      const added = this.insert(row);
      if (row.blob_gen !== 0) this.sql().exec("UPDATE versions SET blob_gen = ? WHERE seq = ?", row.blob_gen, added.seq);
    }
    await this.change(key, { keep: s.keep ?? undefined, expires: s.expires ?? undefined, wake: wake ?? undefined });
  }
}

/**
 * One instance per key. SQLite holds the version index (the source of truth
 * for "what is current"), the blob store (R2 or any S3-compatible service)
 * holds the bytes, and memory holds the latest
 * value. Every request for the key lands here, so the cache can never be
 * stale and writes are strictly ordered: no peer pushes, no TTL window.
 */
export class KeyObject extends DurableObject<KiwiEnv> {
  private sql: SqlStorage;
  private index: OwnIndex;
  private store: KeyStore;
  /** The key's move out of the shared table, while SHARED_TABLES is "back". */
  private moving: Promise<boolean> | null = null;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.index = new OwnIndex(ctx.storage, () => this.sql, async (key) => {
      if (ctx.storage.kv.get(LEFT)) await this.dropShared(key); // or the key would come back from there
    });
    this.store = new KeyStore({ env, ctx, index: this.index, accounts: (key) => this.accounts(key) });
  }

  /** The usage counter of the key's owner, or null in the shared namespace. */
  private accounts(key: string): Accounts | null {
    const { ns } = splitKey(key);
    return ns && this.env.USAGE ? (this.env.USAGE.getByName(ns) as unknown as Accounts) : null;
  }

  /** The key's store, once the key is here. */
  private async ready(key = this.ctx.id.name): Promise<KeyStore> {
    if (sharedTables(this.env) === "back") await this.adopt(key);
    // Only an instance of an earlier deploy can still be asked about a key that moved.
    else if (this.ctx.storage.kv.get(MOVED)) throw new Error("this key has moved to its namespace's shared table");
    return this.store;
  }

  async put(key: string, value: ArrayBuffer, opts?: PutOptions): Promise<PutResult> {
    return (await this.ready(key)).put(key, value, opts);
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>, size: number, opts?: PutOptions): Promise<PutResult> {
    return (await this.ready(key)).putStream(key, body, size, opts);
  }

  async incr(key: string, delta: number, opts?: PutOptions): Promise<IncrResult> {
    return (await this.ready(key)).incr(key, delta, opts);
  }

  async get(key: string, versionId?: string): Promise<Entry | null> {
    return (await this.ready(key)).get(key, versionId);
  }

  async head(versionId?: string): Promise<EntryMeta | null> {
    return (await this.ready()).head(versionId);
  }

  async versions(): Promise<ObjectVersion[]> {
    return (await this.ready()).versions();
  }

  async versionLimit(maxVersions?: number | null): Promise<VersionLimit> {
    return (await this.ready()).versionLimit(maxVersions);
  }

  async delete(key: string, opts?: DeleteOptions): Promise<DeleteResult> {
    return (await this.ready(key)).delete(key, opts);
  }

  async trim(key: string, maxVersions: number | null, dryRun?: boolean): Promise<TrimResult> {
    return (await this.ready(key)).trim(key, maxVersions, dryRun);
  }

  async rekey(key: string, mode: "rewrap" | "reencrypt"): Promise<RekeyResult> {
    return (await this.ready(key)).rekey(key, mode);
  }

  /** Resolves once every queued write and its housekeeping has finished. */
  async settle(): Promise<void> {
    await this.store.settle();
  }

  async alarm(): Promise<void> {
    const { kv } = this.ctx.storage;
    const key = kv.get<string>(KEY_NAME);
    if (key === undefined || kv.get(MOVED)) return;
    // Under shared tables only a deleted key can still be here (nothing of it
    // was left to move), and a new key of its name may be in the shared table:
    // the marker is that one's.
    const shared = sharedTables(this.env);
    await this.store.alarm(key, { keepMarker: shared === "on" || shared === "move" });
  }

  /**
   * Gives the key's index to the shared table, which has it for good once
   * drop() follows. From here on this object refuses the key and its alarm
   * does nothing. Safe to call again: null only when there is nothing here.
   */
  async handover(): Promise<KeyState | null> {
    return this.store.serialize(async () => {
      if (!this.index.exists) return null;
      this.ctx.storage.kv.put(MOVED, 1);
      await this.ctx.storage.deleteAlarm();
      return { rows: this.index.list(), keep: this.index.keep, expires: this.index.expires };
    });
  }

  /** Forgets a key that was handed over. Its blobs and listing marker stay: they are the other table's now. */
  async drop(key: string): Promise<void> {
    await this.store.serialize(async () => {
      if (!this.index.exists || !this.ctx.storage.kv.get(MOVED)) return;
      const bytes = countedBytes(this.env, this.index.list());
      if (bytes > 0) await this.accounts(key)?.credit(bytes);
      await this.ctx.storage.deleteAll();
      this.index.reset();
    });
  }

  /**
   * Brings the key back from the shared table, if it is there. Not in the
   * write queue: requests wait for it in ready(), and the shared table may ask
   * this object for the key at the same moment, while SHARED_TABLES changes.
   */
  async adopt(key = this.ctx.id.name): Promise<boolean> {
    if (key === undefined) return false;
    this.moving ??= this.bringBack(key).finally(() => (this.moving = null));
    return this.moving;
  }

  private async bringBack(key: string): Promise<boolean> {
    const { kv } = this.ctx.storage;
    if (this.index.exists && !kv.get(MOVED)) {
      if (kv.get(LEFT)) await this.dropShared(key).catch((err) => console.error("kiwi: removing a moved key's old copy failed (retried later):", err));
      return false;
    }
    const state = (await this.shared(key).handover(key)) as KeyState | null;
    if (!state) return false;
    if (this.index.exists) await this.ctx.storage.deleteAll();
    this.index.reset();
    kv.put(LEFT, 1);
    await this.index.load(key, state, wakeFor(this.env, { latest: state.rows[0] ?? null, expires: state.expires }));
    const bytes = countedBytes(this.env, state.rows);
    if (bytes > 0) await this.accounts(key)?.commit(bytes);
    await this.dropShared(key).catch((err) => console.error("kiwi: removing a moved key's old copy failed (retried later):", err));
    return true;
  }

  private async dropShared(key: string): Promise<void> {
    await this.shared(key).drop(key);
    this.ctx.storage.kv.delete(LEFT);
  }

  private shared(key: string) {
    return sharedKeys(this.env, key);
  }
}
