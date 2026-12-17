import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, MAX_VERSIONS_CAP, settings } from "./config";
import { decrypt, encrypt, importDek, importKey } from "./crypto";
import { dekAad, encryptionOn, type Keyring, keyring, newDek, unwrapDek, wrapDek, wrappedKeyId } from "./envelope";
import { decryptStream, encryptStream, maxPlainForCipher, streamCipherSize } from "./stream-crypto";
import { newVersionId } from "./ids";
import { createTable, migrate } from "./schema";
import { blobStore, DEFAULT_PROFILE, splitKey, versionPath } from "./storage";

export interface EntryMeta {
  versionId: string;
  etag: string;
  size: number;
  contentType: string | null;
  updatedAt: number; // epoch ms
  /** Storage profile (region) holding this version's bytes. */
  profile: string;
  /** When the key's latest value expires (epoch ms); set only on the latest version of an expiring key. */
  expiresAt?: number;
}

/** Exactly one of value (buffered, small) or stream (large) is set. */
export interface Entry extends EntryMeta {
  value?: ArrayBuffer;
  stream?: ReadableStream<Uint8Array>;
}

/**
 * How a version's bytes are stored:
 * - plain
 * - env-gcm, env-stream: encrypted with the version's own data key (single-shot
 *   or chunked), which is kept wrapped in the dek column. See envelope.ts.
 * - gcm, gcm-stream: legacy, encrypted directly with a master key, as written
 *   before envelope encryption. Still read; `rekey reencrypt` converts them.
 */
type StoredAs = "plain" | "env-gcm" | "env-stream" | "gcm" | "gcm-stream";

/** Result of rekey() for one key. */
export interface RekeyResult {
  /** Stored (non-delete-marker) versions looked at. */
  versions: number;
  /** Data keys re-wrapped with the current master key. */
  rewrapped: number;
  /** Versions whose bytes were re-encrypted under a fresh data key. */
  reencrypted: number;
  /** Versions left alone: blob missing, or too large for the backend once encrypted. */
  skipped: number;
  /**
   * rewrap only: versions it can't help, because they have no data key:
   * plain, or encrypted directly with a master key before envelope
   * encryption. Until `reencrypt` converts them, the old master keys must
   * stay configured, and plain ones stay readable in the bucket.
   */
  needsReencrypt: number;
}

/** Field names match the Go kv-store's JSON, so clients can switch backends. */
export interface ObjectVersion {
  VersionID: string;
  ETag: string;
  LastModified: string;
  IsDeleteMarker: boolean;
  Size: number;
  /** Kiwi addition: the storage profile holding this version. */
  Profile: string;
}

export interface PutOptions {
  /** Write only if the current live version has this id (compare-and-swap). */
  ifMatch?: string;
  /** Write only if the key has no live value (create-only). */
  ifNoneMatch?: boolean;
  contentType?: string | null;
  /**
   * Profile to home the key in if this is its first write (from
   * STORAGE_ROUTES). Ignored once the key has a home.
   */
  profile?: string;
  /** For an owner's key: the owner's storage limit in bytes; null or absent = none. */
  storageLimit?: number | null;
  /** The owner's version ceiling (see VersionLimit); null or absent = MAX_VERSIONS. */
  maxVersions?: number | null;
  /**
   * Sets how many versions this key keeps, from this write on: a number (the
   * caller checks it against the ceiling), or "default" to go back to
   * MAX_VERSIONS. Absent = leave the key's setting as it is. Only a write
   * that succeeds changes it.
   */
  keepVersions?: number | "default";
  /**
   * When the value written expires (epoch ms). Absent = never: every write
   * sets the key's expiry afresh, so a write without one clears it. "keep"
   * leaves the key's expiry as it is.
   */
  expiresAt?: number | "keep";
}

/**
 * How many versions a key keeps:
 * - setting: the key's own number (Kiwi-Max-Versions), or null for the default
 * - applied: what pruning keeps, i.e. the setting (or MAX_VERSIONS), never
 *   above the owner's ceiling. A key set above a lowered ceiling keeps its
 *   setting, but is pruned to the ceiling.
 */
export interface VersionLimit {
  setting: number | null;
  applied: number;
}

/** Result of trim() for one key: versions above its limit, removed or (dry run) that would be. */
export interface TrimResult {
  /** Entries dropped, delete markers included. */
  removed: number;
  /** Storage they counted: value bytes plus VERSION_OVERHEAD_BYTES each (delete markers count none). */
  bytes: number;
}

export type PutResult =
  | { ok: true; entry: EntryMeta }
  | { ok: false; reason: "precondition"; current: EntryMeta | null }
  /** The key's storage backend can't take an object this large; `limit` is the largest value it can. */
  | { ok: false; reason: "too-large"; limit: number }
  /** The namespace's storage limit would be exceeded. */
  | { ok: false; reason: "quota"; used: number; limit: number };

/** What incr() gives back: the new number and its version, or why it wrote nothing. */
export type IncrResult =
  | { ok: true; entry: EntryMeta; value: number }
  /** The current value is not a whole number, or the sum would leave the safe integer range. */
  | { ok: false; reason: "not-a-number" | "overflow" }
  | Exclude<PutResult, { ok: true }>;

/** The longest value incr() will read as a number: "-9007199254740991" with room for whitespace. */
const MAX_COUNTER_BYTES = 32;

type Row = {
  seq: number;
  version_id: string;
  etag: string;
  size: number;
  content_type: string | null;
  updated_at: number;
  deleted: number;
  storage_profile: string;
  enc: StoredAs;
  /** Wrapped data key (envelope.ts); null for plain and legacy versions. */
  dek: ArrayBuffer | null;
  blob_gen: number;
};

/** What a write supplies; seq and blob_gen come from the table. */
type NewRow = Omit<Row, "seq" | "blob_gen">;

/** Paths of a version's copies up to generation `gen` (re-encryption leaves at most one, but a failed delete can leave more). */
const allGenerations = (key: string, versionId: string, gen: number) =>
  Array.from({ length: gen + 1 }, (_, g) => versionPath(key, versionId, g));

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

const toMeta = (r: Row): EntryMeta => ({
  versionId: r.version_id,
  etag: r.etag,
  size: r.size,
  contentType: r.content_type,
  updatedAt: r.updated_at,
  profile: r.storage_profile,
});

/**
 * One instance per key. SQLite holds the version index (the source of truth
 * for "what is current"), the blob store (R2 or any S3-compatible service)
 * holds the bytes, and memory holds the latest
 * value. Every request for the key lands here, so the cache can never be
 * stale and writes are strictly ordered: no peer pushes, no TTL window.
 */
export class KeyObject extends DurableObject<KiwiEnv> {
  private sql: SqlStorage;
  private hot: { versionId: string; value: ArrayBuffer } | null = null;
  /** Tail of the write queue: writes run one at a time, even across awaits on storage. */
  private writes: Promise<unknown> = Promise.resolve();
  /**
   * The table is created on the first write, not in the constructor: an
   * object that only ever served reads (a GET of a missing key) then keeps
   * no storage at all, instead of a 16 KB empty database.
   */
  private hasTable: boolean;

  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.hasTable =
      this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'versions'").toArray().length > 0;
    // Runs before any request is delivered: the constructor is synchronous.
    if (this.hasTable) migrate(ctx.storage);
  }

  /**
   * seq is a plain rowid (no AUTOINCREMENT, so no sqlite_sequence write) and
   * version_id has no index: looking one up scans at most MAX_VERSIONS_CAP rows.
   * Each insert or delete is then exactly one row written. The schema itself
   * lives in schema.ts, with its migrations.
   */
  private ensureTable(): void {
    if (this.hasTable) return;
    createTable(this.ctx.storage);
    this.hasTable = true;
  }

  /**
   * Runs writes one at a time. Housekeeping a write defers (listing marker,
   * pruning) runs after its caller has had the reply but before the next
   * write starts, so a slow marker update can never overwrite a newer one.
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn, fn);
    this.writes = run.catch(() => {}).then(() => this.runDeferred());
    this.ctx.waitUntil(this.writes);
    return run;
  }

  private deferred: Array<() => Promise<unknown>> = [];

  private async runDeferred(): Promise<void> {
    const steps = this.deferred;
    this.deferred = [];
    if (steps.length) await this.housekeep(...steps);
  }

  /** Resolves once every queued write and its housekeeping has finished. */
  async settle(): Promise<void> {
    await this.writes;
  }

  private latest(): Row | null {
    if (!this.hasTable) return null;
    return this.sql.exec<Row>("SELECT * FROM versions ORDER BY seq DESC LIMIT 1").toArray()[0] ?? null;
  }

  /** The latest value, unless it is a delete marker or has expired. */
  private live(): Row | null {
    const r = this.latest();
    if (!r || r.deleted) return null;
    const expires = this.expiresAt();
    return expires !== null && Date.now() >= expires ? null : r;
  }

  /** When the latest value expires (epoch ms), or null when it doesn't. */
  private expiresAt(): number | null {
    return this.ctx.storage.kv.get<number>(EXPIRES) ?? null;
  }

  /** A version's metadata, with the key's expiry when it is the latest version. */
  private meta(r: Row): EntryMeta {
    const m = toMeta(r);
    const expires = this.expiresAt();
    if (expires !== null && this.latest()?.seq === r.seq) m.expiresAt = expires;
    return m;
  }

  private rememberKey(key: string): void {
    if (this.ctx.storage.kv.get<string>(KEY_NAME) !== key) this.ctx.storage.kv.put(KEY_NAME, key);
  }

  /**
   * Sets or clears the latest value's expiry, with the alarm that ends it.
   * Clearing deletes the alarm: while an expiry is set, the key is live, so
   * the alarm can only be the expiry's own.
   */
  private async setExpiry(key: string, expiresAt: number | "keep" | undefined): Promise<void> {
    if (expiresAt === "keep") {
      const current = this.expiresAt();
      // A value written after the old one expired starts without an expiry.
      if (current === null || Date.now() < current) return;
      expiresAt = undefined;
    }
    if (expiresAt !== undefined) {
      if (this.expiresAt() === expiresAt) return; // same deadline: nothing to write

      this.ctx.storage.kv.put(EXPIRES, expiresAt);
      this.rememberKey(key);
      await this.ctx.storage.setAlarm(expiresAt);
    } else if (this.expiresAt() !== null) {
      this.ctx.storage.kv.delete(EXPIRES);
      await this.ctx.storage.deleteAlarm();
    }
  }

  /** Listing markers live in the default profile, so one list call covers every region. */
  private get markers() {
    return blobStore(this.env, DEFAULT_PROFILE);
  }

  /** The key's home profile: set by its first write, then fixed until the key is purged. */
  private home(requested?: string): string {
    return this.latest()?.storage_profile ?? requested ?? DEFAULT_PROFILE;
  }

  /** Deletes blobs, each from the profile its version was written to. */
  private async deleteVersionBlobs(
    key: string,
    rows: Array<{ version_id: string; storage_profile: string; blob_gen: number; size: number }>,
  ) {
    const byProfile = new Map<string, string[]>();
    for (const r of rows) {
      const list = byProfile.get(r.storage_profile) ?? [];
      list.push(...allGenerations(key, r.version_id, r.blob_gen));
      byProfile.set(r.storage_profile, list);
    }
    for (const [profile, paths] of byProfile) await blobStore(this.env, profile).deleteBlobs(paths);
    // These versions no longer count towards the namespace's storage.
    const overhead = settings(this.env).versionOverhead;
    await this.usageFor(key)?.credit(rows.reduce((n, r) => n + r.size + overhead, 0));
  }

  /** The master keys; throws when a version is encrypted but none is configured. */
  private async requireRing(): Promise<Keyring> {
    const ring = keyring(this.env);
    if (!ring) throw new Error("this version is encrypted but ENCRYPTION_KEY is not set");
    return ring;
  }

  /** A fresh data key and its wrapped form, for a new version or a re-encryption. */
  private async sealDek(ring: Keyring, key: string, versionId: string) {
    const dek = newDek();
    return { dek, wrapped: await wrapDek(ring, dek, dekAad(key, versionId)) };
  }

  private async openDek(key: string, row: Row): Promise<Uint8Array<ArrayBuffer>> {
    if (!row.dek) throw new Error("version has no data key");
    return unwrapDek(await this.requireRing(), new Uint8Array(row.dek), dekAad(key, row.version_id));
  }

  /** Whether a version's bytes are read as a stream (true) or whole. */
  private streamed(row: Row): boolean {
    if (row.enc === "gcm-stream" || row.enc === "env-stream") return true;
    if (row.enc === "plain") return row.size > settings(this.env).streamThreshold;
    return false; // single-shot ciphertext can only be decrypted whole
  }

  /** Decrypts a stored stream (see streamed()). */
  private async plainStream(key: string, row: Row, raw: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
    if (row.enc === "env-stream") return raw.pipeThrough(decryptStream(await this.openDek(key, row), row.size));
    if (row.enc === "gcm-stream") {
      const ring = await this.requireRing();
      return raw.pipeThrough(decryptStream(ring.all.map((k) => k.raw), row.size));
    }
    return raw;
  }

  /** Decrypts stored bytes read whole (see streamed()). */
  private async plainValue(key: string, row: Row, stored: ArrayBuffer): Promise<ArrayBuffer> {
    if (row.enc === "env-gcm") return decrypt(await importDek(await this.openDek(key, row)), stored);
    if (row.enc === "gcm") {
      // Legacy: written with whichever master key was current then.
      const ring = await this.requireRing();
      let lastErr: unknown;
      for (const k of ring.all) {
        try {
          return await decrypt(await importKey(k.raw), stored);
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    }
    return stored;
  }

  private precondition(opts: PutOptions): PutResult | null {
    const current = this.live();
    if (opts.ifNoneMatch && current) return { ok: false, reason: "precondition", current: toMeta(current) };
    if (opts.ifMatch !== undefined && current?.version_id !== opts.ifMatch) {
      return { ok: false, reason: "precondition", current: current ? toMeta(current) : null };
    }
    return null;
  }

  /** Records a stored version, then does the housekeeping shared by both write paths. */
  private async commit(key: string, row: NewRow, opts: PutOptions): Promise<PutResult> {
    this.ensureTable();
    const inserted = this.sql
      .exec<Row>(
        "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted, storage_profile, enc, dek) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?) RETURNING *",
        row.version_id, row.etag, row.size, row.content_type, row.updated_at, row.storage_profile, row.enc, row.dek,
      )
      .one();
    if (opts.keepVersions === "default") this.ctx.storage.kv.delete(KEEP);
    else if (opts.keepVersions !== undefined) this.ctx.storage.kv.put(KEEP, opts.keepVersions);
    await this.setExpiry(key, opts.expiresAt);
    const keep = this.limit(opts.maxVersions).applied;
    // The write is committed once the row exists. The marker and pruning are
    // housekeeping: they run after the reply, and their failure never turns
    // a success into a 500.
    this.deferred.push(
      () => this.markers.putMarker({ key, versionId: row.version_id, size: row.size, updatedAt: row.updated_at }),
      () => this.prune(key, keep),
    );
    return { ok: true, entry: this.meta(inserted) };
  }

  /** Buffered write, for values up to STREAM_THRESHOLD. Encrypted in the Go-compatible format. */
  async put(key: string, value: ArrayBuffer, opts: PutOptions = {}): Promise<PutResult> {
    return this.serialize(async () => {
      const refused = this.precondition(opts);
      if (refused) return refused;
      return this.withQuota(key, value.byteLength, opts, () => this.writeBuffered(key, value, opts));
    });
  }

  /**
   * Adds `delta` to the key's value, read as a whole number (a missing key
   * counts as 0), and writes the sum as a new version. Runs in the write
   * queue, so concurrent increments never lose a count.
   */
  async incr(key: string, delta: number, opts: PutOptions = {}): Promise<IncrResult> {
    return this.serialize(async () => {
      const refused = this.precondition(opts);
      if (refused) return refused as IncrResult;
      let current = 0;
      const row = this.live();
      if (row) {
        if (row.size > MAX_COUNTER_BYTES) return { ok: false, reason: "not-a-number" };
        const entry = await this.get(key);
        const text = entry?.value ? new TextDecoder().decode(entry.value).trim() : "";
        if (!/^-?\d{1,16}$/.test(text)) return { ok: false, reason: "not-a-number" };
        current = Number(text);
        if (!Number.isSafeInteger(current)) return { ok: false, reason: "not-a-number" };
      }
      const next = current + delta;
      if (!Number.isSafeInteger(next)) return { ok: false, reason: "overflow" };
      const value = new TextEncoder().encode(String(next)).buffer as ArrayBuffer;
      const result = await this.withQuota(key, value.byteLength, opts, () =>
        this.writeBuffered(key, value, { ...opts, contentType: "text/plain; charset=utf-8" }),
      );
      return result.ok ? { ...result, value: next } : result;
    });
  }

  private async writeBuffered(key: string, value: ArrayBuffer, opts: PutOptions): Promise<PutResult> {
    const versionId = newVersionId();
    const ring = keyring(this.env);
    const sealed = ring ? await this.sealDek(await ring, key, versionId) : null;
    const stored = sealed ? await encrypt(await importDek(sealed.dek), value) : value;
    const profile = this.home(opts.profile);
    const { etag } = await blobStore(this.env, profile).putBlob(versionPath(key, versionId), stored);

    const result = await this.commit(key, {
      version_id: versionId,
      etag,
      size: value.byteLength,
      content_type: opts.contentType ?? null,
      updated_at: Date.now(),
      deleted: 0,
      storage_profile: profile,
      enc: sealed ? "env-gcm" : "plain",
      dek: sealed ? sealed.wrapped.buffer : null,
    }, opts);
    this.hot = value.byteLength <= settings(this.env).cacheMaxValueSize ? { versionId, value } : null;
    return result;
  }

  /** The usage counter of the key's owner, or null in the shared namespace. */
  private usageFor(key: string) {
    const { ns } = splitKey(key);
    return ns && this.env.USAGE ? this.env.USAGE.getByName(ns) : null;
  }

  /**
   * Runs a write within its namespace's storage limit: reserves the bytes
   * first, then commits them if the write succeeded or releases them if not.
   */
  private async withQuota(key: string, size: number, opts: PutOptions, write: () => Promise<PutResult>): Promise<PutResult> {
    const usage = this.usageFor(key);
    if (!usage) return write();
    // Each write is one new version: its value plus the fixed cost of a version.
    const bytes = size + settings(this.env).versionOverhead;
    const r = await usage.reserve(bytes, opts.storageLimit ?? null);
    if (!r.ok) return { ok: false, reason: "quota", used: r.used, limit: r.limit };
    let result: PutResult;
    try {
      result = await write();
    } catch (err) {
      await usage.release(bytes).catch(() => {});
      throw err;
    }
    try {
      await (result.ok ? usage.commit(bytes) : usage.release(bytes));
    } catch (err) {
      // The write itself succeeded; a missed commit only under-counts.
      console.error("kiwi: updating storage usage failed:", err);
    }
    return result;
  }

  /**
   * Streaming write, for values above STREAM_THRESHOLD: the bytes flow from
   * the client through this object to storage without being held in
   * memory, encrypted chunk by chunk when ENCRYPTION_KEY is set. `size` is
   * the request's Content-Length; a body of any other length fails.
   */
  async putStream(key: string, body: ReadableStream<Uint8Array>, size: number, opts: PutOptions = {}): Promise<PutResult> {
    return this.serialize(async () => {
      const refused = this.precondition(opts);
      if (refused) {
        await body.cancel().catch(() => {});
        return refused;
      }
      const result = await this.withQuota(key, size, opts, () => this.writeStream(key, body, size, opts));
      if (!result.ok && result.reason === "quota") await body.cancel().catch(() => {}); // refused before reading it
      return result;
    });
  }

  private async writeStream(key: string, body: ReadableStream<Uint8Array>, size: number, opts: PutOptions): Promise<PutResult> {
    const versionId = newVersionId();
    const encrypted = encryptionOn(this.env);
    const storedSize = encrypted ? streamCipherSize(size) : size;
    const profile = this.home(opts.profile);
    const store = blobStore(this.env, profile);

    // Refuse before reading a byte, rather than failing after the upload.
    if (store.maxPutSize !== undefined && storedSize > store.maxPutSize) {
      await body.cancel().catch(() => {});
      return { ok: false, reason: "too-large", limit: encrypted ? maxPlainForCipher(store.maxPutSize) : store.maxPutSize };
    }

    const ring = keyring(this.env);
    const sealed = ring ? await this.sealDek(await ring, key, versionId) : null;
    const source = sealed ? body.pipeThrough(await encryptStream(sealed.dek, size)) : body;
    const fixed = new FixedLengthStream(storedSize);
    const [{ etag }] = await Promise.all([
      store.putBlobStream(versionPath(key, versionId), fixed.readable, storedSize),
      source.pipeTo(fixed.writable),
    ]);

    this.hot = null; // streamed values are never cached, and the cached one is no longer latest
    return this.commit(key, {
      version_id: versionId,
      etag,
      size,
      content_type: opts.contentType ?? null,
      updated_at: Date.now(),
      deleted: 0,
      storage_profile: profile,
      enc: sealed ? "env-stream" : "plain",
      dek: sealed ? sealed.wrapped.buffer : null,
    }, opts);
  }

  /**
   * Latest live value, or the given version; null when absent or a delete
   * marker. Versions above STREAM_THRESHOLD come back as a stream, except
   * single-shot encrypted ones, which can only be decrypted whole (they were
   * written buffered, so they always fit).
   */
  async get(key: string, versionId?: string): Promise<Entry | null> {
    const row = versionId ? this.byVersion(versionId) : this.live();
    if (!row || row.deleted) return null;

    if (this.hot?.versionId === row.version_id) return { ...this.meta(row), value: this.hot.value };

    const store = blobStore(this.env, row.storage_profile);
    const path = versionPath(key, row.version_id, row.blob_gen);

    const found: { value?: ArrayBuffer; stream?: ReadableStream<Uint8Array> } | null = this.streamed(row)
      ? await store.getBlobStream(path).then(async (raw) => raw && { stream: await this.plainStream(key, row, raw) })
      : await store.getBlob(path).then(async (raw) => raw && { value: await this.plainValue(key, row, raw) });

    if (!found) {
      // Re-encrypted between the index read and the fetch: the bytes moved, read again.
      const now = this.byVersion(row.version_id);
      if (now && !now.deleted && now.blob_gen !== row.blob_gen) return this.get(key, versionId);
      return null; // pruned meanwhile: the caller sees "gone"
    }

    if (found.value) {
      const latest = this.latest();
      if (latest?.version_id === row.version_id && found.value.byteLength <= settings(this.env).cacheMaxValueSize) {
        this.hot = { versionId: row.version_id, value: found.value };
      }
    }
    return { ...this.meta(row), ...found };
  }

  private byVersion(versionId: string): Row | null {
    if (!this.hasTable) return null;
    return this.sql.exec<Row>("SELECT * FROM versions WHERE version_id = ?", versionId).toArray()[0] ?? null;
  }

  /** Metadata of the live value (or of a given version), without touching storage. */
  async head(versionId?: string): Promise<EntryMeta | null> {
    const r = versionId ? this.byVersion(versionId) : this.live();
    return r && !r.deleted ? this.meta(r) : null;
  }

  async versions(): Promise<ObjectVersion[]> {
    if (!this.hasTable) return [];
    return this.sql
      .exec<Row>("SELECT * FROM versions ORDER BY seq DESC")
      .toArray()
      .map((r) => ({
        VersionID: r.version_id,
        ETag: r.etag,
        LastModified: new Date(r.updated_at).toISOString(),
        IsDeleteMarker: !!r.deleted,
        Size: r.size,
        Profile: r.storage_profile,
      }));
  }

  /** How many versions this key keeps under an owner ceiling (null or absent = MAX_VERSIONS). */
  async versionLimit(maxVersions?: number | null): Promise<VersionLimit> {
    return this.limit(maxVersions);
  }

  private limit(ceiling?: number | null): VersionLimit {
    const fallback = settings(this.env).maxVersions;
    const setting = this.ctx.storage.kv.get<number>(KEEP) ?? null;
    const top = Math.min(ceiling ?? fallback, MAX_VERSIONS_CAP);
    return { setting, applied: Math.max(1, Math.min(setting ?? fallback, top)) };
  }

  /**
   * Drops the versions above this key's limit under an owner ceiling, as the
   * next write would, or (dryRun) only counts them. For a lowered ceiling,
   * so an owner's keys shrink now rather than at their next write.
   */
  async trim(key: string, maxVersions: number | null, dryRun = false): Promise<TrimResult> {
    const count = (keep: number): TrimResult => {
      if (!this.hasTable) return { removed: 0, bytes: 0 };
      const old = this.sql
        .exec<{ size: number; deleted: number }>("SELECT size, deleted FROM versions ORDER BY seq DESC LIMIT -1 OFFSET ?", keep)
        .toArray();
      const overhead = settings(this.env).versionOverhead;
      return { removed: old.length, bytes: old.reduce((n, r) => n + (r.deleted ? 0 : r.size + overhead), 0) };
    };
    if (dryRun) return count(this.limit(maxVersions).applied);
    return this.serialize(async () => {
      const keep = this.limit(maxVersions).applied;
      const result = count(keep);
      if (result.removed > 0) await this.prune(key, keep);
      return result;
    });
  }

  /**
   * Leaves a delete marker, like S3 versioning: history stays readable by
   * version id. Unless DELETED_KEY_RETENTION_DAYS is "never", an alarm then
   * purges the key for good once the retention period has passed.
   */
  async delete(key: string, opts: { maxVersions?: number | null } = {}): Promise<boolean> {
    return this.serialize(async () => {
      if (!this.live()) return false;
      await this.markDeleted(key, Date.now());
      this.deferred.push(() => this.prune(key, this.limit(opts.maxVersions).applied));
      return true;
    });
  }

  /**
   * Writes a delete marker dated `at`, for a DELETE or an expiry. Unless
   * DELETED_KEY_RETENTION_DAYS is "never", an alarm then purges the key for
   * good once the retention period has passed. Runs inside serialize().
   */
  private async markDeleted(key: string, at: number): Promise<void> {
    this.sql.exec(
      "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted, storage_profile) VALUES (?, '', 0, NULL, ?, 1, ?)",
      newVersionId(at), at, this.home(),
    );
    this.hot = null;
    const hadExpiry = this.expiresAt() !== null;
    if (hadExpiry) this.ctx.storage.kv.delete(EXPIRES);
    const retention = settings(this.env).deletedRetentionMs;
    if (retention !== null) {
      this.rememberKey(key);
      await this.ctx.storage.setAlarm(at + retention);
    } else if (hadExpiry) {
      await this.ctx.storage.deleteAlarm();
    }
    this.deferred.push(() => this.markers.deleteMarker(key));
  }

  /**
   * Brings this key's stored versions under the current master key.
   *
   * - "rewrap": re-encrypts each version's data key with the current master
   *   key. Only SQLite changes. For routine rotation, or a leaked master key.
   * - "reencrypt": re-encrypts each version's bytes under a fresh data key,
   *   written to a new object; the row switches over, then the old object is
   *   deleted. For leaked data keys, and to convert legacy or plain versions.
   *
   * Idempotent: running it again only redoes work (rewrap skips versions
   * already under the current key).
   */
  async rekey(key: string, mode: "rewrap" | "reencrypt"): Promise<RekeyResult> {
    return this.serialize(async () => {
      const result: RekeyResult = { versions: 0, rewrapped: 0, reencrypted: 0, skipped: 0, needsReencrypt: 0 };
      if (!this.hasTable) return result;
      const ring = await this.requireRing();
      const rows = this.sql.exec<Row>("SELECT * FROM versions WHERE deleted = 0 ORDER BY seq").toArray();
      for (const row of rows) {
        result.versions++;
        if (mode === "rewrap") {
          if (!row.dek) {
            result.needsReencrypt++;
            continue;
          }
          if (wrappedKeyId(new Uint8Array(row.dek)) === ring.current.id) continue;
          const aad = dekAad(key, row.version_id);
          const wrapped = await wrapDek(ring, await unwrapDek(ring, new Uint8Array(row.dek), aad), aad);
          this.sql.exec("UPDATE versions SET dek = ? WHERE seq = ?", wrapped.buffer, row.seq);
          result.rewrapped++;
        } else if (await this.reencrypt(key, row, ring)) {
          result.reencrypted++;
        } else {
          result.skipped++;
        }
      }
      return result;
    });
  }

  /** Re-encrypts one version under a fresh data key. False when it was left alone. */
  private async reencrypt(key: string, row: Row, ring: Keyring): Promise<boolean> {
    const store = blobStore(this.env, row.storage_profile);
    const oldPath = versionPath(key, row.version_id, row.blob_gen);
    const gen = row.blob_gen + 1;
    const newPath = versionPath(key, row.version_id, gen);
    const { dek, wrapped } = await this.sealDek(ring, key, row.version_id);
    // Above the threshold the result is chunked, so it never needs holding whole.
    const asStream = row.size > settings(this.env).streamThreshold;
    const storedSize = asStream ? streamCipherSize(row.size) : row.size + 28;
    if (store.maxPutSize !== undefined && storedSize > store.maxPutSize) return false;

    let etag: string;
    if (asStream) {
      let plain: ReadableStream<Uint8Array>;
      if (this.streamed(row)) {
        const raw = await store.getBlobStream(oldPath);
        if (!raw) return false;
        plain = await this.plainStream(key, row, raw);
      } else {
        const raw = await store.getBlob(oldPath); // a legacy single-shot value, bigger than today's threshold
        if (!raw) return false;
        plain = new Response(await this.plainValue(key, row, raw)).body!;
      }
      const fixed = new FixedLengthStream(storedSize);
      [{ etag }] = await Promise.all([
        store.putBlobStream(newPath, fixed.readable, storedSize),
        plain.pipeThrough(await encryptStream(dek, row.size)).pipeTo(fixed.writable),
      ]);
    } else {
      let value: ArrayBuffer;
      if (this.streamed(row)) {
        const raw = await store.getBlobStream(oldPath);
        if (!raw) return false;
        value = await new Response(await this.plainStream(key, row, raw)).arrayBuffer();
      } else {
        const raw = await store.getBlob(oldPath);
        if (!raw) return false;
        value = await this.plainValue(key, row, raw);
      }
      ({ etag } = await store.putBlob(newPath, await encrypt(await importDek(dek), value)));
    }

    // The new object is complete: switch the row to it in one statement.
    this.sql.exec(
      "UPDATE versions SET dek = ?, enc = ?, blob_gen = ?, etag = ? WHERE seq = ?",
      wrapped.buffer, asStream ? "env-stream" : "env-gcm", gen, etag, row.seq,
    );
    // Every earlier copy, not just the last: one whose deletion failed in an
    // earlier run still holds the bytes under an old data key. Done here, not
    // as housekeeping, so a failure is reported: the old copies are what a
    // re-encryption exists to get rid of. The row already points at the new
    // copy, so running rekey again is safe and retries the delete.
    try {
      await store.deleteBlobs(allGenerations(key, row.version_id, gen - 1));
    } catch (err) {
      throw new Error(`re-encrypted ${row.version_id}, but deleting its earlier copies failed; run reencrypt again: ${err}`);
    }
    return true;
  }

  /**
   * Ends an expired value with a delete marker dated at its expiry, so it
   * stays restorable for the retention period like any delete. Then, or
   * otherwise, purges a key that has stayed deleted past its retention:
   * blobs, history, everything.
   */
  async alarm(): Promise<void> {
    await this.serialize(async () => {
      const expires = this.expiresAt();
      if (expires !== null) {
        const latest = this.latest();
        const key = this.ctx.storage.kv.get<string>(KEY_NAME);
        if (latest && !latest.deleted && key !== undefined) {
          if (Date.now() < expires) {
            await this.ctx.storage.setAlarm(expires);
            return;
          }
          // Gone for good, history included, as in Redis: no delete marker and
          // no 30 days of storage for a value that was meant to be short-lived.
          await this.purge(key);
          return;
        }
        this.ctx.storage.kv.delete(EXPIRES); // nothing left to expire
      }
      const latest = this.latest();
      const retention = settings(this.env).deletedRetentionMs;
      // Written again since the delete, or retention turned off: keep it.
      if (!latest?.deleted || retention === null) return;
      const due = latest.updated_at + retention;
      if (Date.now() < due) {
        await this.ctx.storage.setAlarm(due);
        return;
      }
      const key = this.ctx.storage.kv.get<string>(KEY_NAME);
      if (key === undefined) return;
      await this.purge(key);
    });
  }

  /** Removes the key for good: every version's blobs, its listing marker and all its storage. */
  private async purge(key: string): Promise<void> {
    await this.deleteVersionBlobs(
      key,
      this.sql
        .exec<{ version_id: string; storage_profile: string; blob_gen: number; size: number }>(
          "SELECT version_id, storage_profile, blob_gen, size FROM versions WHERE deleted = 0",
        )
        .toArray(),
    );
    await this.markers.deleteMarker(key); // an expiry still has one; after a DELETE, in case its removal failed

    await this.ctx.storage.deleteAll();
    this.hasTable = false;
    this.hot = null;
  }

  private async housekeep(...steps: Array<() => Promise<unknown>>): Promise<void> {
    for (const step of steps) {
      try {
        await step();
      } catch (err) {
        console.error("kiwi: housekeeping failed (retried on the next write):", err);
      }
    }
  }

  /** Keeps the newest maxVersions entries (delete markers included) and drops the rest. */
  private async prune(key: string, maxVersions: number): Promise<void> {
    const old = this.sql
      .exec<{ seq: number; version_id: string; deleted: number; storage_profile: string; blob_gen: number; size: number }>(
        "SELECT seq, version_id, deleted, storage_profile, blob_gen, size FROM versions ORDER BY seq DESC LIMIT -1 OFFSET ?",
        maxVersions,
      )
      .toArray();
    if (old.length === 0) return;
    await this.deleteVersionBlobs(key, old.filter((r) => !r.deleted));
    this.sql.exec("DELETE FROM versions WHERE seq <= ?", old[0].seq);
  }
}
