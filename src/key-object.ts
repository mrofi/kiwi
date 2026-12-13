import { DurableObject } from "cloudflare:workers";
import { type KiwiEnv, settings } from "./config";
import { decrypt, encrypt, importKey } from "./crypto";
import { newVersionId } from "./ids";

/** R2 object holding one version's bytes. Keys never contain '/', so this is unambiguous. */
export const versionObjectKey = (key: string, versionId: string) => `ver/${key}/${versionId}`;
/** Empty R2 marker that exists only while the key is live; listing walks these. */
export const markerKey = (key: string) => `kv/${key}`;
export const MARKER_PREFIX = "kv/";

export interface EntryMeta {
  versionId: string;
  etag: string;
  size: number;
  contentType: string | null;
  updatedAt: number; // epoch ms
}

export interface Entry extends EntryMeta {
  value: ArrayBuffer;
}

/** Field names match the Go kv-store's JSON, so clients can switch backends. */
export interface ObjectVersion {
  VersionID: string;
  ETag: string;
  LastModified: string;
  IsDeleteMarker: boolean;
  Size: number;
}

export interface PutOptions {
  /** Write only if the current live version has this id (compare-and-swap). */
  ifMatch?: string;
  /** Write only if the key has no live value (create-only). */
  ifNoneMatch?: boolean;
  contentType?: string | null;
}

export type PutResult = { ok: true; entry: EntryMeta } | { ok: false; reason: "precondition"; current: EntryMeta | null };

type Row = {
  version_id: string;
  etag: string;
  size: number;
  content_type: string | null;
  updated_at: number;
  deleted: number;
};

const toMeta = (r: Row): EntryMeta => ({
  versionId: r.version_id,
  etag: r.etag,
  size: r.size,
  contentType: r.content_type,
  updatedAt: r.updated_at,
});

/**
 * One instance per key. SQLite holds the version index (the source of truth
 * for "what is current"), R2 holds the bytes, and memory holds the latest
 * value. Every request for the key lands here, so the cache can never be
 * stale and writes are strictly ordered: no peer pushes, no TTL window.
 */
export class KeyObject extends DurableObject<KiwiEnv> {
  private sql: SqlStorage;
  private hot: { versionId: string; value: ArrayBuffer } | null = null;
  /** Tail of the write queue: writes run one at a time, even across awaits on R2. */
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
        deleted      INTEGER NOT NULL DEFAULT 0
      )`);
    this.hasTable = true;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn, fn);
    this.writes = run.catch(() => {});
    return run;
  }

  private latest(): Row | null {
    if (!this.hasTable) return null;
    return this.sql.exec<Row>("SELECT * FROM versions ORDER BY seq DESC LIMIT 1").toArray()[0] ?? null;
  }

  private live(): Row | null {
    const r = this.latest();
    return r && !r.deleted ? r : null;
  }

  private async cipherKey(): Promise<CryptoKey | null> {
    return this.env.ENCRYPTION_KEY ? importKey(this.env.ENCRYPTION_KEY) : null;
  }

  async put(key: string, value: ArrayBuffer, opts: PutOptions = {}): Promise<PutResult> {
    return this.serialize(async () => {
      const current = this.live();
      if (opts.ifNoneMatch && current) return { ok: false, reason: "precondition", current: toMeta(current) };
      if (opts.ifMatch !== undefined && current?.version_id !== opts.ifMatch) {
        return { ok: false, reason: "precondition", current: current ? toMeta(current) : null };
      }

      const cfg = settings(this.env);
      const versionId = newVersionId();
      const ck = await this.cipherKey();
      const stored = ck ? await encrypt(ck, value) : value;
      const obj = await this.env.BUCKET.put(versionObjectKey(key, versionId), stored, {
        httpMetadata: opts.contentType ? { contentType: opts.contentType } : undefined,
      });

      this.ensureTable();
      const row: Row = {
        version_id: versionId,
        etag: obj.etag,
        size: value.byteLength,
        content_type: opts.contentType ?? null,
        updated_at: Date.now(),
        deleted: 0,
      };
      this.sql.exec(
        "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
        row.version_id, row.etag, row.size, row.content_type, row.updated_at,
      );
      this.hot = value.byteLength <= cfg.cacheMaxValueSize ? { versionId, value } : null;

      // The write is committed once the row exists; the marker and pruning
      // are housekeeping, so their failure must not turn a success into a 500.
      await this.housekeep(
        () =>
          this.env.BUCKET.put(markerKey(key), new Uint8Array(0), {
            customMetadata: { versionId, size: String(row.size), updatedAt: String(row.updated_at) },
          }),
        () => this.prune(key, cfg.maxVersions),
      );
      return { ok: true, entry: toMeta(row) };
    });
  }

  /** Latest live value, or the given version; null when absent or a delete marker. */
  async get(key: string, versionId?: string): Promise<Entry | null> {
    const row = versionId
      ? !this.hasTable
        ? null
        : (this.sql.exec<Row>("SELECT * FROM versions WHERE version_id = ?", versionId).toArray()[0] ?? null)
      : this.live();
    if (!row || row.deleted) return null;

    if (this.hot?.versionId === row.version_id) return { ...toMeta(row), value: this.hot.value };

    const obj = await this.env.BUCKET.get(versionObjectKey(key, row.version_id));
    if (!obj) {
      // Pruned between the index read and the fetch; the caller sees "gone".
      return null;
    }
    let value = await obj.arrayBuffer();
    const ck = await this.cipherKey();
    if (ck) value = await decrypt(ck, value);

    const latest = this.latest();
    if (latest?.version_id === row.version_id && value.byteLength <= settings(this.env).cacheMaxValueSize) {
      this.hot = { versionId: row.version_id, value };
    }
    return { ...toMeta(row), value };
  }

  /** Metadata of the live value, without its bytes. */
  async head(): Promise<EntryMeta | null> {
    const r = this.live();
    return r ? toMeta(r) : null;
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
        "INSERT INTO versions (version_id, etag, size, content_type, updated_at, deleted) VALUES (?, '', 0, NULL, ?, 1)",
        newVersionId(), now,
      );
      this.hot = null;
      const retention = settings(this.env).deletedRetentionMs;
      if (retention !== null) {
        // The alarm needs the key to find its R2 blobs; ctx.id.name is not
        // reliably set when an alarm wakes the object, so keep it ourselves.
        this.ctx.storage.kv.put("key", key);
        await this.ctx.storage.setAlarm(now + retention);
      }
      await this.housekeep(
        () => this.env.BUCKET.delete(markerKey(key)),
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

      const blobs = this.sql
        .exec<{ version_id: string }>("SELECT version_id FROM versions WHERE deleted = 0")
        .toArray()
        .map((r) => versionObjectKey(key, r.version_id));
      for (let i = 0; i < blobs.length; i += 1000) await this.env.BUCKET.delete(blobs.slice(i, i + 1000));
      await this.env.BUCKET.delete(markerKey(key)); // in case the delete's own removal failed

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
      .exec<{ seq: number; version_id: string; deleted: number }>(
        "SELECT seq, version_id, deleted FROM versions ORDER BY seq DESC LIMIT -1 OFFSET ?",
        maxVersions,
      )
      .toArray();
    if (old.length === 0) return;
    const blobs = old.filter((r) => !r.deleted).map((r) => versionObjectKey(key, r.version_id));
    for (let i = 0; i < blobs.length; i += 1000) await this.env.BUCKET.delete(blobs.slice(i, i + 1000));
    this.sql.exec("DELETE FROM versions WHERE seq <= ?", old[0].seq);
  }
}
