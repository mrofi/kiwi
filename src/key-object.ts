import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, settings } from "./config";
import { decrypt, encrypt, importKey } from "./crypto";
import { decryptStream, encryptStream, maxPlainForCipher, streamCipherSize } from "./stream-crypto";
import { newVersionId } from "./ids";
import { blobStore, DEFAULT_PROFILE, versionPath } from "./storage";

export interface EntryMeta {
  versionId: string;
  etag: string;
  size: number;
  contentType: string | null;
  updatedAt: number; // epoch ms
  /** Storage profile (region) holding this version's bytes. */
  profile: string;
}

/** Exactly one of value (buffered, small) or stream (large) is set. */
export interface Entry extends EntryMeta {
  value?: ArrayBuffer;
  stream?: ReadableStream<Uint8Array>;
}

/** How a version's bytes are stored: plain, single-shot GCM (Go-compatible) or chunked GCM. */
type StoredAs = "plain" | "gcm" | "gcm-stream";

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
}

export type PutResult =
  | { ok: true; entry: EntryMeta }
  | { ok: false; reason: "precondition"; current: EntryMeta | null }
  /** The key's storage backend can't take an object this large; `limit` is the largest value it can. */
  | { ok: false; reason: "too-large"; limit: number };

type Row = {
  version_id: string;
  etag: string;
  size: number;
  content_type: string | null;
  updated_at: number;
  deleted: number;
  storage_profile: string;
  enc: StoredAs;
};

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
  }

  /**
   * seq is a plain rowid (no AUTOINCREMENT, so no sqlite_sequence write) and
   * version_id has no index: looking one up scans at most MAX_VERSIONS rows.
   * Each insert or delete is then exactly one row written.
   */
  private ensureTable(): void {
    if (this.hasTable) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS versions (
        seq          INTEGER PRIMARY KEY,
        version_id   TEXT    NOT NULL,
        etag         TEXT    NOT NULL,
        size         INTEGER NOT NULL,
        content_type TEXT,
        updated_at   INTEGER NOT NULL,
        deleted      INTEGER NOT NULL DEFAULT 0,
        storage_profile TEXT NOT NULL DEFAULT 'default',
        enc          TEXT    NOT NULL DEFAULT 'plain'
      )`);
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

  private live(): Row | null {
    const r = this.latest();
    return r && !r.deleted ? r : null;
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
  private async deleteVersionBlobs(key: string, rows: Array<{ version_id: string; storage_profile: string }>) {
    const byProfile = new Map<string, string[]>();
    for (const r of rows) {
      const list = byProfile.get(r.storage_profile) ?? [];
      list.push(versionPath(key, r.version_id));
      byProfile.set(r.storage_profile, list);
    }
    for (const [profile, paths] of byProfile) await blobStore(this.env, profile).deleteBlobs(paths);
  }

  private async cipherKey(): Promise<CryptoKey | null> {
    return this.env.ENCRYPTION_KEY ? importKey(this.env.ENCRYPTION_KEY) : null;
  }

  private rawKey(): string {
    if (!this.env.ENCRYPTION_KEY) throw new Error("this version is encrypted but ENCRYPTION_KEY is not set");
    return this.env.ENCRYPTION_KEY;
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
  private async commit(key: string, row: Row): Promise<PutResult> {
    this.ensureTable();
    this.sql.exec(
      "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted, storage_profile, enc) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
      row.version_id, row.etag, row.size, row.content_type, row.updated_at, row.storage_profile, row.enc,
    );
    // The write is committed once the row exists. The marker and pruning are
    // housekeeping: they run after the reply, and their failure never turns
    // a success into a 500.
    this.deferred.push(
      () => this.markers.putMarker({ key, versionId: row.version_id, size: row.size, updatedAt: row.updated_at }),
      () => this.prune(key, settings(this.env).maxVersions),
    );
    return { ok: true, entry: toMeta(row) };
  }

  /** Buffered write, for values up to STREAM_THRESHOLD. Encrypted in the Go-compatible format. */
  async put(key: string, value: ArrayBuffer, opts: PutOptions = {}): Promise<PutResult> {
    return this.serialize(async () => {
      const refused = this.precondition(opts);
      if (refused) return refused;

      const versionId = newVersionId();
      const ck = await this.cipherKey();
      const stored = ck ? await encrypt(ck, value) : value;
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
        enc: ck ? "gcm" : "plain",
      });
      this.hot = value.byteLength <= settings(this.env).cacheMaxValueSize ? { versionId, value } : null;
      return result;
    });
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

      const versionId = newVersionId();
      const encrypted = !!this.env.ENCRYPTION_KEY;
      const storedSize = encrypted ? streamCipherSize(size) : size;
      const profile = this.home(opts.profile);
      const store = blobStore(this.env, profile);

      // Refuse before reading a byte, rather than failing after the upload.
      if (store.maxPutSize !== undefined && storedSize > store.maxPutSize) {
        await body.cancel().catch(() => {});
        return { ok: false, reason: "too-large", limit: encrypted ? maxPlainForCipher(store.maxPutSize) : store.maxPutSize };
      }

      const source = encrypted ? body.pipeThrough(await encryptStream(this.rawKey(), size)) : body;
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
        enc: encrypted ? "gcm-stream" : "plain",
      });
    });
  }

  /**
   * Latest live value, or the given version; null when absent or a delete
   * marker. Versions above STREAM_THRESHOLD come back as a stream, except
   * single-shot encrypted ones, which can only be decrypted whole (they were
   * written buffered, so they always fit).
   */
  async get(key: string, versionId?: string): Promise<Entry | null> {
    const row = versionId
      ? !this.hasTable
        ? null
        : (this.sql.exec<Row>("SELECT * FROM versions WHERE version_id = ?", versionId).toArray()[0] ?? null)
      : this.live();
    if (!row || row.deleted) return null;

    if (this.hot?.versionId === row.version_id) return { ...toMeta(row), value: this.hot.value };

    const store = blobStore(this.env, row.storage_profile);
    const path = versionPath(key, row.version_id);
    const cfg = settings(this.env);

    if (row.enc === "gcm-stream" || (row.enc === "plain" && row.size > cfg.streamThreshold)) {
      const raw = await store.getBlobStream(path);
      if (!raw) return null;
      const stream = row.enc === "gcm-stream" ? raw.pipeThrough(decryptStream(this.rawKey(), row.size)) : raw;
      return { ...toMeta(row), stream };
    }

    let value = await store.getBlob(path);
    // Pruned between the index read and the fetch; the caller sees "gone".
    if (!value) return null;
    if (row.enc === "gcm") {
      const ck = await this.cipherKey();
      if (!ck) this.rawKey(); // throws the explanatory error
      value = await decrypt(ck!, value);
    }

    const latest = this.latest();
    if (latest?.version_id === row.version_id && value.byteLength <= cfg.cacheMaxValueSize) {
      this.hot = { versionId: row.version_id, value };
    }
    return { ...toMeta(row), value };
  }

  /** Metadata of the live value (or of a given version), without touching storage. */
  async head(versionId?: string): Promise<EntryMeta | null> {
    const r = versionId
      ? this.hasTable
        ? (this.sql.exec<Row>("SELECT * FROM versions WHERE version_id = ?", versionId).toArray()[0] ?? null)
        : null
      : this.live();
    return r && !r.deleted ? toMeta(r) : null;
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

  /**
   * Leaves a delete marker, like S3 versioning: history stays readable by
   * version id. Unless DELETED_KEY_RETENTION_DAYS is "never", an alarm then
   * purges the key for good once the retention period has passed.
   */
  async delete(key: string): Promise<boolean> {
    return this.serialize(async () => {
      if (!this.live()) return false;
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted, storage_profile) VALUES (?, '', 0, NULL, ?, 1, ?)",
        newVersionId(), now, this.home(),
      );
      this.hot = null;
      const retention = settings(this.env).deletedRetentionMs;
      if (retention !== null) {
        // The alarm needs the key to find its blobs; ctx.id.name is not
        // reliably set when an alarm wakes the object, so keep it ourselves.
        this.ctx.storage.kv.put("key", key);
        await this.ctx.storage.setAlarm(now + retention);
      }
      this.deferred.push(
        () => this.markers.deleteMarker(key),
        () => this.prune(key, settings(this.env).maxVersions),
      );
      return true;
    });
  }

  /** Purges a key that has stayed deleted past its retention: blobs, history, everything. */
  async alarm(): Promise<void> {
    await this.serialize(async () => {
      const latest = this.latest();
      const retention = settings(this.env).deletedRetentionMs;
      // Written again since the delete, or retention turned off: keep it.
      if (!latest?.deleted || retention === null) return;
      const due = latest.updated_at + retention;
      if (Date.now() < due) {
        await this.ctx.storage.setAlarm(due);
        return;
      }
      const key = this.ctx.storage.kv.get<string>("key");
      if (key === undefined) return;

      await this.deleteVersionBlobs(
        key,
        this.sql
          .exec<{ version_id: string; storage_profile: string }>(
            "SELECT version_id, storage_profile FROM versions WHERE deleted = 0",
          )
          .toArray(),
      );
      await this.markers.deleteMarker(key); // in case the delete's own removal failed

      await this.ctx.storage.deleteAll();
      this.hasTable = false;
      this.hot = null;
    });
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
      .exec<{ seq: number; version_id: string; deleted: number; storage_profile: string }>(
        "SELECT seq, version_id, deleted, storage_profile FROM versions ORDER BY seq DESC LIMIT -1 OFFSET ?",
        maxVersions,
      )
      .toArray();
    if (old.length === 0) return;
    await this.deleteVersionBlobs(key, old.filter((r) => !r.deleted));
    this.sql.exec("DELETE FROM versions WHERE seq <= ?", old[0].seq);
  }
}
