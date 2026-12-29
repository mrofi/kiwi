import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, sharedTables } from "./config";
import {
  type Accounts, type Change, countedBytes, type Entry, type EntryMeta, type IncrResult, type KeyIndex, type KeyState, KeyStore,
  type DeleteOptions, type DeleteResult, type ObjectVersion, type PutOptions, type PutResult, type RekeyResult, type Row, type StoredAs, type TrimResult, type VersionLimit, wakeFor,
} from "./key-store";
import { splitKey } from "./storage";
import type { UsageObject } from "./usage";

/** Name of the shared table of keys without a namespace. No owner can have it: a name starts with a letter or digit. */
const ROOT = "/";
/** Where the total is stored, once it is kept here. */
const TOTAL = "total";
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
/**
 * How many changes the namespace's total is kept in memory for, or how many
 * bytes: stored with every change, it would be a second row each time. An
 * object that is stopped forgets that much of it, and recount() finds it.
 */
const TOTAL_CHANGES = 50;
const TOTAL_BYTES = 64 * 1024;
/** Between two recounts at most: an hour for every so many keys, up to a day. */
const RECOUNT_KEYS = 100_000;
const HOUR_MS = 3600_000;
/** Between two alarms, so keys that expire one after another share them. Reads never return an expired value meanwhile. */
const ALARM_GAP_MS = 10_000;
/** Keys one alarm works through, and how many at a time once ALARM_ALONE storage calls went well. */
const ALARM_KEYS = 200;
const ALARM_LANES = 8;
/**
 * An alarm starts with one key at a time until it has made about this many
 * storage calls. Cloudflare's free plan stops a run after 50: with several
 * keys in progress by then, none of them might be finished, in every run.
 */
const ALARM_ALONE = 60;
/** Failures one after another that end an alarm: the rest would most likely fail too. */
const ALARM_FAILURES = 3;
/** The next alarm, when one got nothing done and every key it leaves has failed before. */
const ALARM_RETRY_MS = 60_000;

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
type Rec = { id: number; bytes: number; wake: number | null; keep: number | null; expires: number | null; moved: boolean; left: boolean; rows: Row[]; gone: Row[] };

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

function unpackData(json: string, at: Pick<Rec, "id" | "bytes" | "wake">): Rec {
  const d = JSON.parse(json) as Data;
  return { ...at, keep: d.k ?? null, expires: d.e ?? null, moved: d.m === 1, left: d.l === 1, rows: d.v.map(unpack), gone: (d.g ?? []).map(unpack) };
}

function makeTable(sql: SqlStorage): void {
  sql.exec("CREATE TABLE keys (id INTEGER PRIMARY KEY, key TEXT NOT NULL, wake INTEGER, bytes INTEGER NOT NULL, data TEXT NOT NULL)");
  sql.exec("CREATE INDEX keys_wake ON keys (wake) WHERE wake IS NOT NULL");
}

/**
 * A key's place in the table: 53 bits of its hash (cyrb53), so the table
 * needs no index on names, which would be a second row written for every new
 * key. Must never change: it is where stored keys are looked for.
 */
export function placeOf(key: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

/** What an index needs of the object it is in. */
type Table = {
  sql: SqlStorage;
  /** The table exists. */
  made: boolean;
  make(): void;
  /** Some keys are not in their own place, because another key has the same one: `clashes` says where they are. */
  clashes: boolean;
  makeClashes(): void;
  place(key: string): number;
  /** The storage a key's versions count. */
  bytes(rows: Row[]): number;
  /** The row `id` now counts `more` bytes more, and the write that `held` bytes for it is done. */
  counted(id: number, more: number, held: number): void;
  /** A key's alarm() must run at `at`. */
  woken(at: number): Promise<void>;
  /** Removes the copy the key's own object may still have. */
  dropOwn(key: string): Promise<void>;
};

/**
 * A key's index in one row of the shared table: every change to the key is
 * one row written, however many versions it adds or drops. Kept in memory
 * while the key is open; only this object writes the table, so the copy is
 * always current.
 */
class SharedIndex implements KeyIndex {
  private rec: Rec | null;
  /** Bytes a write in progress holds of the storage limit. */
  held = 0;

  constructor(private readonly table: Table, key: string) {
    this.rec = table.made ? this.read(key) : null;
  }

  private get sql(): SqlStorage {
    return this.table.sql;
  }

  private read(key: string): Rec | null {
    type Stored = { id: number; key: string; wake: number | null; bytes: number; data: string };
    let row: Stored | undefined = this.sql.exec<Stored>("SELECT id, key, wake, bytes, data FROM keys WHERE id = ?", this.table.place(key)).toArray()[0];
    if (row?.key !== key) {
      row = this.table.clashes
        ? this.sql.exec<Stored>("SELECT k.id, k.key, k.wake, k.bytes, k.data FROM clashes c JOIN keys k ON k.id = c.id WHERE c.key = ?", key).toArray()[0]
        : undefined;
    }
    if (!row) return null;
    return unpackData(row.data, { id: row.id, bytes: row.bytes, wake: row.wake });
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
    const now: Rec = this.rec ?? { id: 0, bytes: 0, wake: null, keep: null, expires: null, moved: false, left: false, rows: [], gone: [] };
    const next: Rec = { ...now, rows: [...now.rows], gone: [...now.gone] };
    let added: Row | null = null;
    if (c.add) {
      added = { ...c.add, seq: (now.rows[0]?.seq ?? 0) + 1, blob_gen: 0 };
      next.rows.unshift(added);
    }
    if (c.patch) next.rows = next.rows.map((r) => (r.seq === c.patch!.seq ? { ...r, ...c.patch } : r));
    if (c.dropTo !== undefined) {
      if (!c.cleaned) next.gone.push(...next.rows.filter((r) => r.seq <= c.dropTo! && !r.deleted));
      next.rows = next.rows.filter((r) => r.seq > c.dropTo!);
    }
    if (c.keep !== undefined) next.keep = c.keep;
    if (c.expires !== undefined) next.expires = c.expires;
    if (c.wake !== undefined) next.wake = c.wake;
    // Written again after a delete: its purge is off.
    else if (added && !added.deleted && next.expires === null) next.wake = null;
    this.write(key, next, added ? this.held : 0);
    if (added) this.held = 0;
    if (next.wake !== null && next.wake !== now.wake) await this.table.woken(next.wake);
    return added;
  }

  private write(key: string, next: Rec, held = 0): void {
    const data: Data = { v: next.rows.map(pack) };
    if (next.keep !== null) data.k = next.keep;
    if (next.expires !== null) data.e = next.expires;
    if (next.moved) data.m = 1;
    if (next.left) data.l = 1;
    if (next.gone.length > 0) data.g = next.gone.map(pack);
    const json = JSON.stringify(data);
    next.bytes = this.table.bytes(next.rows);
    this.table.make();
    // The index on wake is only touched when wake changes: it would be billed as rows too.
    if (this.rec === null) next.id = this.insert(key, next, json);
    else if (next.wake === this.rec.wake) this.sql.exec("UPDATE keys SET data = ?, bytes = ? WHERE id = ?", json, next.bytes, next.id).toArray();
    else this.sql.exec("UPDATE keys SET data = ?, bytes = ?, wake = ? WHERE id = ?", json, next.bytes, next.wake, next.id).toArray();
    this.table.counted(next.id, next.bytes - (this.rec?.bytes ?? 0), held);
    this.rec = next;
  }

  private insert(key: string, next: Rec, json: string): number {
    const at = (id: number) =>
      this.sql.exec("INSERT INTO keys (id, key, wake, bytes, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id", id, key, next.wake, next.bytes, json).toArray().length > 0;
    const place = this.table.place(key);
    if (at(place)) return place;
    // Another key is there. Places are never negative, so those are free for this.
    this.table.makeClashes();
    const id = Math.min(0, this.sql.exec<{ id: number }>("SELECT MIN(id) AS id FROM keys").one().id) - 1;
    at(id);
    this.sql.exec("INSERT INTO clashes (key, id) VALUES (?, ?)", key, id).toArray();
    return id;
  }

  async clear(key: string): Promise<void> {
    if (this.rec?.left) await this.table.dropOwn(key); // or the key would come back from there
    if (this.rec) {
      const { id, bytes } = this.rec;
      this.sql.exec("DELETE FROM keys WHERE id = ?", id).toArray();
      if (id < 0) this.sql.exec("DELETE FROM clashes WHERE key = ?", key).toArray();
      this.table.counted(id, -bytes, 0);
    }
    this.rec = null;
  }

  /** Fills an empty index with a row of the table's earlier form. */
  bringOld(key: string, wake: number | null, data: string): void {
    this.write(key, unpackData(data, { id: 0, bytes: 0, wake }));
  }
  /** Fills an empty index with a key's state from its own object, which still has a copy until notLeft(). */
  async load(key: string, s: KeyState, wake: number | null): Promise<void> {
    this.write(key, { id: 0, bytes: 0, wake, keep: s.keep, expires: s.expires, moved: false, left: true, rows: s.rows, gone: [] });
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
  /**
   * Keys whose clean-up failed with nothing done before it in that alarm (after
   * something was, the platform's limit is the likelier cause), the longest ago
   * first. An alarm takes them last and in that order, so no key keeps another
   * from its turn.
   */
  private readonly failing = new Set<string>();

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const has = (name: string) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
    const table: Table = (this.table = {
      sql,
      made: has("keys"),
      // On the first write, so a namespace that was only ever read stores nothing.
      make() {
        if (table.made) return;
        ctx.storage.transactionSync(() => makeTable(sql));
        table.made = true;
      },
      clashes: has("clashes"),
      makeClashes() {
        if (!table.clashes) sql.exec("CREATE TABLE clashes (key TEXT PRIMARY KEY, id INTEGER NOT NULL) WITHOUT ROWID");
        table.clashes = true;
      },
      place: placeOf,
      bytes: (rows) => countedBytes(env, rows),
      counted: (id, more, held) => this.counted(id, more, held),
      woken: (at) => this.wakeAt(at),
      dropOwn: (key) => env.KEYS.getByName(key).drop(key),
    });
    if (table.made) this.upgrade();
    // An alarm lost between a key's row and setAlarm is set again here.
    if (table.made) ctx.waitUntil(this.arm());
  }

  /** Rewrites a table from before keys had a place of their own, once. */
  private upgrade(): void {
    const { sql } = this.table;
    if (sql.exec("SELECT 1 FROM pragma_table_info('keys') WHERE name = 'bytes'").toArray().length > 0) return;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DROP INDEX keys_wake");
      sql.exec("ALTER TABLE keys RENAME TO old_keys");
      makeTable(sql);
      for (let last = 0; ; ) {
        const page = sql.exec<{ id: number; key: string; wake: number | null; data: string }>("SELECT id, key, wake, data FROM old_keys WHERE id > ? ORDER BY id LIMIT 1000", last).toArray();
        if (page.length === 0) break;
        for (const { key, wake, data } of page) new SharedIndex(this.table, key).bringOld(key, wake, data);
        last = page[page.length - 1].id;
      }
      sql.exec("DROP TABLE old_keys");
    });
  }

  // ---- keys in memory

  /** Runs `fn` on a key, once the key is here. */
  private async use<T>(key: string, fn: (store: KeyStore, index: SharedIndex) => Promise<T> | T, opts: { bring?: boolean } = {}): Promise<T> {
    this.ns = splitKey(key).ns;
    if (!this.countsHere && this.usage()) await this.giveTotal();
    let o = this.open.get(key);
    if (o) this.open.delete(key); // back in as the most recent
    else {
      const index = new SharedIndex(this.table, key);
      const own = this.accountsOf(index);
      const accounts = () => (!this.usage() ? null : this.countsHere ? own : this.accounts);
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

  // ---- storage counting, once every key of the namespace is here ("on")

  /** The bytes the namespace stores; undefined: not looked up yet, or not kept here. */
  private total: number | undefined;
  /** No change was missed: this object has added up all rows since it started. */
  private exact = false;
  /** When to add them up again, and how long that is good for. */
  private recountAt = 0;
  private every = HOUR_MS;
  /** Changes since the total was last stored. */
  private unsaved = { changes: 0, bytes: 0 };
  /** Bytes writes in progress hold of the limit. */
  private held = 0;
  /** A recount in progress: the rows up to `upTo` are in `sum`. */
  private scan: { upTo: number; sum: number } | null = null;
  private recounting: Promise<void> | null = null;
  /** Keys a recount adds up before it lets other calls run. */
  private page = 20_000;

  /**
   * The total is kept here, not in the namespace's UsageObject: all the keys
   * that count are in this table. Otherwise some may be in objects of their
   * own, and UsageObject is where they all meet.
   */
  private get countsHere(): boolean {
    return sharedTables(this.env) === "on";
  }

  /** Holds a key's writes to the limit. The bytes count as stored with the row itself; see counted(). */
  private accountsOf(index: SharedIndex): Accounts {
    const end = async () => {
      this.held -= index.held;
      index.held = 0;
    };
    return {
      reserve: async (bytes, limit) => {
        await this.known();
        const used = this.total!;
        if (limit !== null && used + this.held + bytes > limit) return { ok: false, used, limit };
        this.held += bytes;
        index.held = bytes;
        return { ok: true };
      },
      commit: end,
      release: end,
      credit: async () => {},
    };
  }

  /** The total, from what was stored of it, or else from the rows. Added up again now and then, while writes go on. */
  private async known(): Promise<void> {
    if (this.total === undefined) this.recall();
    if (this.total === undefined) await this.recount();
    else if (!this.exact && Date.now() >= this.recountAt) this.ctx.waitUntil(this.recount());
  }

  private recall(): void {
    const kept = this.ctx.storage.kv.get<{ n: number; at: number; every: number }>(TOTAL);
    if (kept) ({ n: this.total, at: this.recountAt, every: this.every } = kept);
    else if (!this.table.made) {
      this.total = 0;
      this.exact = true;
      this.unsaved.changes = TOTAL_CHANGES; // stored with the first key: from there on it is known to be kept here
    }
  }

  private counted(id: number, more: number, held: number): void {
    this.held -= held;
    if (!this.countsHere || !this.usage()) return;
    if (this.scan && id <= this.scan.upTo) this.scan.sum += more;
    if (this.total === undefined) this.recall();
    if (this.total === undefined) return this.ctx.waitUntil(this.recount()); // which finds this change too
    this.total += more;
    this.unsaved.changes++;
    this.unsaved.bytes += more;
    if (this.unsaved.changes >= TOTAL_CHANGES || Math.abs(this.unsaved.bytes) >= TOTAL_BYTES) this.keep();
  }

  /** Stores the total. */
  private keep(): void {
    if (this.exact) this.recountAt = Date.now() + this.every;
    this.unsaved = { changes: 0, bytes: 0 };
    this.ctx.storage.kv.put(TOTAL, { n: this.total!, at: this.recountAt, every: this.every });
  }

  /** Adds up the rows, a page at a time; what changes meanwhile is added by counted(). */
  private recount(): Promise<void> {
    return (this.recounting ??= this.addUp().finally(() => (this.recounting = null)));
  }

  private async addUp(): Promise<void> {
    try {
      const scan = (this.scan = { upTo: -Number.MAX_SAFE_INTEGER, sum: 0 });
      const size = this.page;
      let keys = 0;
      while (this.table.made) {
        const page = this.table.sql
          .exec<{ n: number; last: number | null; sum: number | null }>("SELECT COUNT(*) AS n, MAX(id) AS last, SUM(bytes) AS sum FROM (SELECT id, bytes FROM keys WHERE id > ? ORDER BY id LIMIT ?)", scan.upTo, size)
          .one();
        keys += page.n;
        scan.sum += page.sum ?? 0;
        if (page.n < size) break;
        scan.upTo = page.last!;
        await new Promise((done) => setTimeout(done, 0));
      }
      this.total = scan.sum;
      this.exact = true;
      this.every = HOUR_MS * Math.min(24, Math.max(1, keys / RECOUNT_KEYS));
      if (this.table.made && this.countsHere) this.keep();
    } finally {
      this.scan = null;
    }
  }

  /**
   * What the namespace `ns` stores, and what writes in progress add to it;
   * null when that is counted by its UsageObject. `about` is enough to hold a
   * limit: it doesn't add up the rows again after a restart.
   */
  async stored(ns: string, about = false): Promise<{ used: number; reserved: number } | null> {
    this.ns = ns;
    if (!this.countsHere) {
      await this.giveTotal();
      return null;
    }
    if (about) await this.known();
    else {
      if (this.total === undefined) this.recall();
      if (!this.exact) await this.recount();
    }
    return { used: Math.max(0, this.total!), reserved: this.held };
  }

  /** No longer "on": the UsageObject counts from here, starting from the total kept here. */
  private giveTotal(): Promise<void> {
    if (this.total === undefined && this.ctx.storage.kv.get(TOTAL) === undefined) return Promise.resolve();
    return (this.giving ??= this.give().finally(() => (this.giving = null)));
  }
  private giving: Promise<void> | null = null;

  private async give(): Promise<void> {
    if (!this.exact) await this.recount();
    await this.usage()!.start(this.total!);
    this.ctx.storage.kv.delete(TOTAL);
    this.total = undefined;
    this.exact = false;
  }

  // ---- storage counting, while keys are moving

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

  /** Ends expired keys, and deleted ones whose retention is over. What it doesn't get to, the next alarm does. */
  async alarm(): Promise<void> {
    this.armed = null;
    this.notBefore = Date.now() + ALARM_GAP_MS;
    if (!this.table.made) return;
    const found = this.table.sql.exec<{ key: string; wake: number }>("SELECT key, wake FROM keys WHERE wake <= ? ORDER BY wake LIMIT ?", Date.now(), ALARM_KEYS).toArray();
    const turn = [...this.failing];
    const due = [
      ...found.filter((d) => !this.failing.has(d.key)),
      ...found.filter((d) => this.failing.has(d.key)).sort((a, b) => turn.indexOf(a.key) - turn.indexOf(b.key)),
    ];
    /** Storage calls made for keys that are done, about: one a version, one to find the marker and one to delete it. */
    let calls = 0;
    let inARow = 0;
    let progress = false;
    const lane = async (goOn: () => boolean) => {
      while (goOn() && inARow < ALARM_FAILURES) {
        const d = due.shift();
        if (!d) return;
        const { key, wake } = d;
        let versions = 0;
        let left = () => versions;
        try {
          await this.use(key, async (store, index) => {
            versions = index.list().length;
            left = () => index.list().length;
            await store.alarm(key);
            // Nothing to do for it after all: written again, or kept forever.
            if (index.wake === wake) await index.change(key, { wake: null });
          }, { bring: false });
          calls += versions + 2;
          inARow = 0;
          progress = true;
          this.failing.delete(key);
        } catch (err) {
          inARow++;
          if (left() < versions) progress = true;
          this.failing.delete(key);
          if (!progress) this.failing.add(key);
          console.error("kiwi: ending an expired or deleted key failed (goes on later):", err);
        }
      }
    };
    await lane(() => calls < ALARM_ALONE);
    await Promise.all(Array.from({ length: ALARM_LANES }, () => lane(() => true)));
    await this.batch?.done;
    if (inARow > 0 && !progress && due.every((d) => this.failing.has(d.key))) this.notBefore = Date.now() + ALARM_RETRY_MS;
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
  async delete(key: string, opts?: DeleteOptions): Promise<DeleteResult> {
    return this.use(key, (s) => s.delete(key, opts));
  }
  async trim(key: string, maxVersions: number | null, dryRun?: boolean): Promise<TrimResult> {
    return this.use(key, async (s) => {
      const result = await s.trim(key, maxVersions, dryRun); // counted before the reply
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
