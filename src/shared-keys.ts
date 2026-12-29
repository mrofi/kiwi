import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, sharedTables } from "./config";
import {
  type Accounts, type Change, countedBytes, type Entry, type EntryMeta, type IncrResult, type KeyIndex, type KeyState, KeyStore,
  type ObjectVersion, type PutOptions, type PutResult, type RekeyResult, type Row, type StoredAs, type TrimResult, type VersionLimit, wakeFor,
} from "./key-store";
import { splitKey } from "./storage";
import type { UsageObject } from "./usage";

/** Name of the shared table of keys without a namespace. No owner can have it: a name starts with a letter or digit. */
const ROOT = "/";
/** Keys kept in memory at most, and the bytes of their latest values. */
const MAX_OPEN = 5_000;
const MAX_HOT = 48 * 1024 * 1024;
/** How long a storage total is held back at most while writes come fast, for one call and row to cover them all. */
const SETTLE_MS = 5_000;
/**
 * Writes further apart than this are counted one by one. Waiting keeps this
 * object awake, and a second of that (128 MB, billed as duration) already
 * costs more than the call and the row it saves.
 */
const QUIET_MS = 1_000;
/** Between two alarms, so keys that expire one after another share them. Reads never return an expired value meanwhile. */
const ALARM_GAP_MS = 10_000;
/** Keys one alarm works through, and how many at a time. */
const ALARM_KEYS = 200;
const ALARM_LANES = 8;

/** The shared table that has a key. A namespace has one; split over several, the name would also say which. */
export function sharedKeys(env: KiwiEnv, key: string, hint?: DurableObjectLocationHint): DurableObjectStub<SharedKeys> {
  return env.SHARED!.getByName(splitKey(key).ns || ROOT, hint ? { locationHint: hint } : undefined);
}

/** A version in a row's JSON. Fields at the end are left out when they are the usual ones. */
type Packed = [
  seq: number, versionId: string, etag: string, size: number, updatedAt: number, type: string | null,
  deleted?: number, profile?: string, enc?: StoredAs, dek?: string | null, blobGen?: number,
];
/** The data column. k: version setting, e: expiry, m: handed over, l: the key's own object may still have a copy, v: versions, newest first, g: versions dropped whose blobs may be left. */
type Data = { k?: number; e?: number; m?: 1; l?: 1; v: Packed[]; g?: Packed[] };
type Rec = { id: number; wake: number | null; keep: number | null; expires: number | null; moved: boolean; left: boolean; rows: Row[]; gone: Row[] };

const toBase64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer as ArrayBuffer;

function pack(r: Row): Packed {
  const p: Packed = [
    r.seq, r.version_id, r.etag, r.size, r.updated_at, r.content_type,
    r.deleted, r.storage_profile, r.enc, r.dek ? toBase64(r.dek) : null, r.blob_gen,
  ];
  const usual = [0, "default", "plain", null, 0];
  while (p.length > 6 && p[p.length - 1] === usual[p.length - 7]) p.pop();
  return p;
}

const unpack = ([seq, version_id, etag, size, updated_at, content_type, deleted = 0, storage_profile = "default", enc = "plain", dek = null, blob_gen = 0]: Packed): Row => ({
  seq, version_id, etag, size, content_type, updated_at, deleted, storage_profile, enc, dek: dek === null ? null : fromBase64(dek), blob_gen,
});

/** What an index needs of the object it is in. */
type Table = {
  sql: SqlStorage;
  /** The table exists. */
  made: boolean;
  make(): void;
  /** A key's alarm() must run at `at`. */
  woken(at: number): Promise<void>;
  /** Removes the copy the key's own object may still have. */
  dropOwn(key: string): Promise<void>;
};

/**
 * A key's index in one row of the shared table: every change to the key is
 * one row written, however many versions it adds or drops (a new key also
 * writes its name into the index on names). Kept in memory while the key is
 * open; only this object writes the table, so the copy is always current.
 */
class SharedIndex implements KeyIndex {
  private rec: Rec | null;

  constructor(private readonly table: Table, key: string) {
    this.rec = table.made ? this.read(key) : null;
  }

  private get sql(): SqlStorage {
    return this.table.sql;
  }

  private read(key: string): Rec | null {
    const row = this.sql.exec<{ id: number; wake: number | null; data: string }>("SELECT id, wake, data FROM keys WHERE key = ?", key).toArray()[0];
    if (!row) return null;
    const d = JSON.parse(row.data) as Data;
    return {
      id: row.id, wake: row.wake, keep: d.k ?? null, expires: d.e ?? null, moved: d.m === 1, left: d.l === 1,
      rows: d.v.map(unpack), gone: (d.g ?? []).map(unpack),
    };
  }

  get exists(): boolean {
    return this.rec !== null;
  }
  get moved(): boolean {
    return this.rec?.moved ?? false;
  }
  get left(): boolean {
    return this.rec?.left ?? false;
  }
  get wake(): number | null {
    return this.rec?.wake ?? null;
  }
  get keep(): number | null {
    return this.rec?.keep ?? null;
  }
  get expires(): number | null {
    return this.rec?.expires ?? null;
  }
  get gone(): Row[] {
    return this.rec?.gone ?? [];
  }
  /** In memory only: the next change writes it. Lost before that, the blobs are deleted once more, which does no harm. */
  forgetGone(): void {
    if (this.rec) this.rec.gone = [];
  }
  latest(): Row | null {
    return this.rec?.rows[0] ?? null;
  }
  find(versionId: string): Row | null {
    return this.rec?.rows.find((r) => r.version_id === versionId) ?? null;
  }
  list(): Row[] {
    return this.rec ? [...this.rec.rows] : [];
  }

  async change(key: string, c: Change): Promise<Row | null> {
    const now: Rec = this.rec ?? { id: 0, wake: null, keep: null, expires: null, moved: false, left: false, rows: [], gone: [] };
    const next: Rec = { ...now, rows: [...now.rows], gone: [...now.gone] };
    let added: Row | null = null;
    if (c.add) {
      added = { ...c.add, seq: (now.rows[0]?.seq ?? 0) + 1, blob_gen: 0 };
      next.rows.unshift(added);
    }
    if (c.patch) next.rows = next.rows.map((r) => (r.seq === c.patch!.seq ? { ...r, ...c.patch } : r));
    if (c.dropTo !== undefined) {
      next.gone.push(...next.rows.filter((r) => r.seq <= c.dropTo! && !r.deleted));
      next.rows = next.rows.filter((r) => r.seq > c.dropTo!);
    }
    if (c.keep !== undefined) next.keep = c.keep;
    if (c.expires !== undefined) next.expires = c.expires;
    if (c.wake !== undefined) next.wake = c.wake;
    // Written again after a delete: its purge is off.
    else if (added && !added.deleted && next.expires === null) next.wake = null;
    this.write(key, next);
    if (next.wake !== null && next.wake !== now.wake) await this.table.woken(next.wake);
    return added;
  }

  private write(key: string, next: Rec): void {
    const data: Data = { v: next.rows.map(pack) };
    if (next.keep !== null) data.k = next.keep;
    if (next.expires !== null) data.e = next.expires;
    if (next.moved) data.m = 1;
    if (next.left) data.l = 1;
    if (next.gone.length > 0) data.g = next.gone.map(pack);
    const json = JSON.stringify(data);
    this.table.make();
    // The index on wake is only touched when wake changes: it would be billed as rows too.
    if (this.rec === null) next.id = this.sql.exec<{ id: number }>("INSERT INTO keys (key, wake, data) VALUES (?, ?, ?) RETURNING id", key, next.wake, json).one().id;
    else if (next.wake === this.rec.wake) this.sql.exec("UPDATE keys SET data = ? WHERE id = ?", json, next.id).toArray();
    else this.sql.exec("UPDATE keys SET data = ?, wake = ? WHERE id = ?", json, next.wake, next.id).toArray();
    this.rec = next;
  }

  async clear(key: string): Promise<void> {
    if (this.rec?.left) await this.table.dropOwn(key); // or the key would come back from there
    if (this.rec) this.sql.exec("DELETE FROM keys WHERE id = ?", this.rec.id).toArray();
    this.rec = null;
  }

  /** Fills an empty index with a key's state from its own object, which still has a copy until notLeft(). */
  async load(key: string, s: KeyState, wake: number | null): Promise<void> {
    this.write(key, { id: 0, wake, keep: s.keep, expires: s.expires, moved: false, left: true, rows: s.rows, gone: [] });
    if (wake !== null) await this.table.woken(wake);
  }
  notLeft(key: string): void {
    if (this.rec) this.write(key, { ...this.rec, left: false });
  }
  /** Marks the key as handed over, with no alarm of its own any more. */
  handOver(key: string): void {
    if (this.rec) this.write(key, { ...this.rec, moved: true, wake: null });
  }
}

/** A key in use: its index, what it does, and the calls that hold it open. */
type Open = { index: SharedIndex; store: KeyStore; calls: number; ready: Promise<void> | null };

/**
 * The keys of one namespace, in one table (SHARED_TABLES; see sharedTables).
 *
 * Each key works as it does in an object of its own, with the same code
 * (KeyStore): its writes run one at a time, its latest value is kept in
 * memory, its versions' bytes are in the bucket. What differs is the index:
 * one row a key here, instead of a database of its own (at least 12 KB) with
 * a row a version.
 */
export class SharedKeys extends DurableObject<KiwiEnv> {
  private readonly table: Table;
  /** The namespace, from the keys asked for: ctx.id.name is not reliably set when an alarm wakes the object. */
  private ns = "";
  /** Keys in use, least recently used first. */
  private readonly open = new Map<string, Open>();
  private hot = 0;
  /** When the alarm is set for; undefined: not looked up yet. */
  private armed: number | null | undefined;
  private notBefore = 0;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const table: Table = (this.table = {
      sql,
      made: sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'keys'").toArray().length > 0,
      // On the first write, so a namespace that was only ever read stores nothing.
      make() {
        if (table.made) return;
        ctx.storage.transactionSync(() => {
          sql.exec("CREATE TABLE keys (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, wake INTEGER, data TEXT NOT NULL)");
          sql.exec("CREATE INDEX keys_wake ON keys (wake) WHERE wake IS NOT NULL");
        });
        table.made = true;
      },
      woken: (at) => this.wakeAt(at),
      dropOwn: (key) => env.KEYS.getByName(key).drop(key),
    });
    // An alarm lost between a key's row and setAlarm is set again here.
    if (table.made) ctx.waitUntil(this.arm());
  }

  // ---- keys in memory

  /** Runs `fn` on a key, once the key is here. */
  private async use<T>(key: string, fn: (store: KeyStore, index: SharedIndex) => Promise<T> | T, opts: { bring?: boolean } = {}): Promise<T> {
    this.ns = splitKey(key).ns;
    let o = this.open.get(key);
    if (o) this.open.delete(key); // back in as the most recent
    else {
      const index = new SharedIndex(this.table, key);
      const accounts = () => (this.usage() ? this.accounts : null);
      o = { index, store: new KeyStore({ env: this.env, ctx: this.ctx, index, accounts }), calls: 0, ready: null };
    }
    this.open.set(key, o);
    const before = o.store.hotBytes;
    o.calls++;
    try {
      if (opts.bring !== false) {
        o.ready ??= this.bring(key, o.index);
        try {
          await o.ready;
        } catch (err) {
          o.ready = null; // the next call tries again
          throw err;
        }
        if (o.index.moved) throw new Error("this key has moved back to its own object");
      }
      return await fn(o.store, o.index);
    } finally {
      o.calls--;
      this.hot += o.store.hotBytes - before;
      this.shut();
    }
  }

  /** Drops the least recently used keys from memory when they hold too much. Never one in use: its write queue lives there. */
  private shut(): void {
    if (this.open.size <= MAX_OPEN && this.hot <= MAX_HOT) return;
    this.hot = 0;
    for (const o of this.open.values()) this.hot += o.store.hotBytes; // exact again: calls that overlapped may have counted twice
    for (const [key, o] of this.open) {
      if (this.open.size <= MAX_OPEN && this.hot <= MAX_HOT) return;
      if (o.calls > 0 || !o.store.idle) continue;
      this.open.delete(key);
      this.hot -= o.store.hotBytes;
    }
  }

  // ---- storage counting

  private pending = { added: 0, released: 0 };
  /** The total being collected. quick: it goes at once, so a write can wait for it. */
  private batch: { quick: boolean; done: Promise<void> } | null = null;
  private lastChange = 0;
  private lastSettle = 0;

  /**
   * The namespace's storage counter. A write on its own is counted at once,
   * before its reply. Writes that come fast share one call and one row: bytes
   * not sent yet stay reserved there, so the limit holds all the same. If this
   * object is stopped in between, those last few writes go uncounted.
   */
  private readonly accounts: Accounts = {
    reserve: (bytes, limit) => this.usage()!.reserve(bytes, limit) as ReturnType<Accounts["reserve"]>,
    commit: (bytes) => this.account(bytes, bytes),
    release: (bytes) => this.account(0, bytes),
    // Not waited for: a write that drops an old version counts itself right after, in the same batch.
    credit: async (bytes) => void this.account(-bytes, 0),
  };

  private usage(): DurableObjectStub<UsageObject> | null {
    return this.ns && this.env.USAGE ? (this.env.USAGE.getByName(this.ns) as DurableObjectStub<UsageObject>) : null;
  }

  /** Adds to the total. Resolves when it is sent, if that is at once. */
  private async account(added: number, released: number): Promise<void> {
    this.pending.added += added;
    this.pending.released += released;
    this.lastChange = Date.now();
    if (!this.batch) {
      const quick = this.lastChange - this.lastSettle >= Math.min(QUIET_MS, this.gap);
      this.batch = { quick, done: this.collect(quick) };
      this.ctx.waitUntil(this.batch.done);
    }
    if (this.batch.quick) await this.batch.done;
  }

  private get gap(): number {
    const n = Number(this.env.SHARED_SETTLE_MS ?? SETTLE_MS);
    return Number.isFinite(n) && n >= 0 ? n : SETTLE_MS;
  }

  /** Sends the total: at once (quick), or when writes pause, or after SETTLE_MS of them. */
  private async collect(quick: boolean): Promise<void> {
    const start = Date.now();
    const due = () => (quick ? start : Math.min(start + this.gap, this.lastChange + Math.min(QUIET_MS, this.gap)));
    do await new Promise((done) => setTimeout(done, Math.max(0, due() - Date.now())));
    while (Date.now() < due());
    this.batch = null;
    await this.settleNow();
  }

  private async settleNow(): Promise<void> {
    const { added, released } = this.pending;
    if (added === 0 && released === 0) return;
    this.pending = { added: 0, released: 0 };
    this.lastSettle = Date.now();
    try {
      await this.usage()?.settle(added, released);
    } catch (err) {
      // Counted with the next ones.
      this.pending.added += added;
      this.pending.released += released;
      console.error("kiwi: updating storage usage failed (sent again with the next write):", err);
    }
  }

  // ---- alarms

  private async wakeAt(at: number): Promise<void> {
    const target = Math.max(at, this.notBefore);
    if (this.armed === undefined) this.armed = await this.ctx.storage.getAlarm();
    if (this.armed !== null && this.armed <= target) return;
    this.armed = target;
    await this.ctx.storage.setAlarm(target);
  }

  /** Sets the alarm for the first key that needs one. */
  private async arm(): Promise<void> {
    const { at } = this.table.sql.exec<{ at: number | null }>("SELECT MIN(wake) AS at FROM keys WHERE wake IS NOT NULL").one();
    if (at !== null) await this.wakeAt(at);
  }

  async alarm(): Promise<void> {
    this.armed = null;
    this.notBefore = Date.now() + ALARM_GAP_MS;
    if (!this.table.made) return;
    const due = this.table.sql.exec<{ key: string; wake: number }>("SELECT key, wake FROM keys WHERE wake <= ? ORDER BY wake LIMIT ?", Date.now(), ALARM_KEYS).toArray();
    let failed = false;
    await Promise.all(
      Array.from({ length: ALARM_LANES }, async () => {
        for (let d = due.shift(); d; d = due.shift()) {
          const { key, wake } = d;
          try {
            await this.use(key, async (store, index) => {
              await store.alarm(key);
              // Nothing to do for it after all: written again, or kept forever.
              if (index.wake === wake) await index.change(key, { wake: null });
            }, { bring: false });
          } catch (err) {
            failed = true;
            console.error("kiwi: ending an expired or deleted key failed (tried again later):", err);
          }
        }
      }),
    );
    await this.batch?.done;
    if (failed) this.notBefore = Date.now() + 60_000;
    await this.arm();
  }

  // ---- moving keys between their own objects and here

  /** Brings a key over from its own object when it isn't here yet, and removes what is left of one that came. */
  private async bring(key: string, index: SharedIndex): Promise<void> {
    if (index.left) await this.dropOwn(key, index).catch((err) => console.error("kiwi: removing a moved key's old copy failed (retried later):", err));
    if (sharedTables(this.env) !== "move" || (index.exists && !index.moved)) return;
    const own = this.env.KEYS.getByName(key);
    const state = (await own.handover()) as KeyState | null;
    if (!state) return;
    if (index.exists) await index.clear(key);
    await index.load(key, state, wakeFor(this.env, { latest: state.rows[0] ?? null, expires: state.expires }));
    const bytes = countedBytes(this.env, state.rows);
    if (bytes > 0 && this.usage()) await this.account(bytes, 0);
    await this.dropOwn(key, index).catch((err) => console.error("kiwi: removing a moved key's old copy failed (retried later):", err));
  }

  private async dropOwn(key: string, index: SharedIndex): Promise<void> {
    await this.table.dropOwn(key);
    index.notLeft(key);
  }

  /** Brings a key here now. True when it came over or was here already. */
  async adopt(key: string): Promise<boolean> {
    return this.use(key, (_store, index) => index.exists);
  }

  /** Gives a key's index back to its own object, which has it for good once drop() follows. */
  async handover(key: string): Promise<KeyState | null> {
    return this.use(key, (store, index) =>
      store.serialize(async () => {
        if (!index.exists) return null;
        if (index.left) await this.dropOwn(key, index);
        const state = { rows: index.list(), keep: index.keep, expires: index.expires };
        if (!index.moved) index.handOver(key);
        return state;
      }), { bring: false });
  }

  /** Forgets a key that was handed over. Its blobs and listing marker stay: they are its own object's now. */
  async drop(key: string): Promise<void> {
    await this.use(key, (store, index) =>
      store.serialize(async () => {
        if (!index.moved) return;
        const bytes = countedBytes(this.env, index.list());
        await index.clear(key);
        if (bytes > 0 && this.usage()) await this.account(-bytes, 0);
      }), { bring: false });
    const o = this.open.get(key);
    if (o) o.ready = null; // looked for afresh, should it move here again
  }

  // ---- what a key does (see KeyStore)

  async put(key: string, value: ArrayBuffer, opts?: PutOptions): Promise<PutResult> {
    return this.use(key, (s) => s.put(key, value, opts));
  }
  async putStream(key: string, body: ReadableStream<Uint8Array>, size: number, opts?: PutOptions): Promise<PutResult> {
    return this.use(key, (s) => s.putStream(key, body, size, opts));
  }
  async incr(key: string, delta: number, opts?: PutOptions): Promise<IncrResult> {
    return this.use(key, (s) => s.incr(key, delta, opts));
  }
  async get(key: string, versionId?: string): Promise<Entry | null> {
    return this.use(key, (s) => s.get(key, versionId));
  }
  async head(key: string, versionId?: string): Promise<EntryMeta | null> {
    return this.use(key, (s) => s.head(versionId));
  }
  async versions(key: string): Promise<ObjectVersion[]> {
    return this.use(key, (s) => s.versions());
  }
  async versionLimit(key: string, maxVersions?: number | null): Promise<VersionLimit> {
    return this.use(key, (s) => s.versionLimit(maxVersions));
  }
  async delete(key: string, opts?: { maxVersions?: number | null }): Promise<boolean> {
    return this.use(key, (s) => s.delete(key, opts));
  }
  async trim(key: string, maxVersions: number | null, dryRun?: boolean): Promise<TrimResult> {
    return this.use(key, async (s) => {
      const result = await s.trim(key, maxVersions, dryRun);
      if (this.batch?.quick) await this.batch.done;
      return result;
    });
  }
  async rekey(key: string, mode: "rewrap" | "reencrypt"): Promise<RekeyResult> {
    return this.use(key, (s) => s.rekey(key, mode));
  }
  /** Resolves once every queued write of the key and its housekeeping has finished. */
  async settle(key: string): Promise<void> {
    await this.use(key, (s) => s.settle(), { bring: false });
  }
}
