/**
 * What a key does, whichever table its index is in: writes one at a time,
 * versions, expiry, deletes, encryption and storage accounting.
 *
 * The index (which versions exist, where their bytes are) is behind KeyIndex:
 * - key-object.ts: a table of the key's own, in a Durable Object of its own;
 * - shared-keys.ts: one row in a table shared by the whole namespace.
 */
import { type KiwiEnv, MAX_VERSIONS_CAP, settings } from "./config";
import { decrypt, encrypt, importDek, importKey } from "./crypto";
import { dekAad, encryptionOn, type Keyring, keyring, newDek, unwrapDek, wrapDek, wrappedKeyId } from "./envelope";
import { decryptStream, encryptStream, maxPlainForCipher, streamCipherSize } from "./stream-crypto";
import { newVersionId } from "./ids";
import type { Reservation } from "./usage";
import { blobStore, DEFAULT_PROFILE, versionPath } from "./storage";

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
export type StoredAs = "plain" | "env-gcm" | "env-stream" | "gcm" | "gcm-stream";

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

export interface DeleteOptions {
  /** Delete only if the current live version has this id. */
  ifMatch?: string;
  /** The owner's version ceiling (see VersionLimit); null or absent = MAX_VERSIONS. */
  maxVersions?: number | null;
}
/** `deleted` is false when there was nothing to delete. */
export type DeleteResult =
  | { ok: true; deleted: boolean }
  | { ok: false; reason: "precondition"; current: EntryMeta | null };

/** What incr() gives back: the new number and its version, or why it wrote nothing. */
export type IncrResult =
  | { ok: true; entry: EntryMeta; value: number }
  /** The current value is not a whole number, or the sum would leave the safe integer range. */
  | { ok: false; reason: "not-a-number" | "overflow" }
  | Exclude<PutResult, { ok: true }>;

/**
 * Versions a purge removes at a time. Each is a storage call or more, and
 * Cloudflare stops a run at 50 of them on the free plan: what is removed is
 * noted after each step, so a run that is stopped leaves less for the next one.
 */
const PURGE_STEP = 10;
/** The longest value incr() will read as a number: "-9007199254740991" with room for whitespace. */
const MAX_COUNTER_BYTES = 32;

/** One version of a key, as its index keeps it. */
export type Row = {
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

/** What a write supplies; seq and blob_gen come from the index. */
export type NewRow = Omit<Row, "seq" | "blob_gen">;

/** Changes to a key's index, made together. An absent field stays as it is. */
export interface Change {
  /** A version or delete marker to add as the newest. */
  add?: NewRow;
  /** New columns for one version (rekey). */
  patch?: { seq: number } & Partial<Pick<Row, "dek" | "enc" | "blob_gen" | "etag">>;
  /** Removes the versions up to this seq. */
  dropTo?: number;
  /** With dropTo: their blobs are deleted already, so they needn't be kept in `gone`. */
  cleaned?: boolean;
  /** The key's own version setting; null clears it. */
  keep?: number | null;
  /** When the latest value expires (epoch ms); null = never. */
  expires?: number | null;
  /** When alarm() must run for this key (epoch ms); null = no need to. */
  wake?: number | null;
}

/** Where one key's versions and settings are kept. Reads never wait, so what they return is current. */
export interface KeyIndex {
  /** Newest version or delete marker. */
  latest(): Row | null;
  find(versionId: string): Row | null;
  /** Every version, newest first. */
  list(): Row[];
  readonly keep: number | null;
  readonly expires: number | null;
  /** Makes the changes and returns the added row, if any. The index has changed before the first await. */
  change(key: string, c: Change): Promise<Row | null>;
  /** Forgets the key: nothing about it stays stored. */
  clear(key: string): Promise<void>;
  /**
   * Set when every change rewrites the key's one row anyway. A write then
   * drops old versions in the same change, and their blobs are listed here
   * until they are deleted: a failed delete is retried by the next write.
   */
  readonly gone?: Row[];
  /** The blobs of `gone` are deleted. */
  forgetGone?(): void;
}

/** A namespace's storage counter: UsageObject, a batcher in front of it, or the shared table that has all its keys. */
export interface Accounts {
  reserve(bytes: number, limit: number | null): Promise<Reservation>;
  commit(bytes: number): Promise<void>;
  release(bytes: number): Promise<void>;
  credit(bytes: number): Promise<void>;
}

/** Everything a key's index holds, to move it to another one. */
export interface KeyState {
  /** Newest first. */
  rows: Row[];
  keep: number | null;
  expires: number | null;
}

type Host = { env: KiwiEnv; ctx: DurableObjectState; index: KeyIndex; accounts: (key: string) => Accounts | null };

/** Paths of a version's copies up to generation `gen` (re-encryption leaves at most one, but a failed delete can leave more). */
const allGenerations = (key: string, versionId: string, gen: number) =>
  Array.from({ length: gen + 1 }, (_, g) => versionPath(key, versionId, g));

const toMeta = (r: Row): EntryMeta => ({
  versionId: r.version_id,
  etag: r.etag,
  size: r.size,
  contentType: r.content_type,
  updatedAt: r.updated_at,
  profile: r.storage_profile,
});

/** The storage a key's versions count: value bytes plus the fixed cost of a version; delete markers count none. */
export const countedBytes = (env: KiwiEnv, rows: ReadonlyArray<Pick<Row, "deleted" | "size">>): number => {
  const overhead = settings(env).versionOverhead;
  return rows.reduce((n, r) => n + (r.deleted ? 0 : r.size + overhead), 0);
};

/** When a key's alarm() must run, from its index alone: at its expiry, or when a deleted key's retention ends. */
export function wakeFor(env: KiwiEnv, s: { latest: Row | null; expires: number | null }): number | null {
  if (!s.latest) return null;
  if (!s.latest.deleted) return s.expires;
  const retention = settings(env).deletedRetentionMs;
  return retention === null ? null : s.latest.updated_at + retention;
}

export class KeyStore {
  private hot: { versionId: string; value: ArrayBuffer } | null = null;
  /** Tail of the write queue: writes run one at a time, even across awaits on storage. */
  private writes: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private deferred: Array<() => Promise<unknown>> = [];
  private readonly env: KiwiEnv;
  private readonly index: KeyIndex;

  constructor(private readonly host: Host) {
    this.env = host.env;
    this.index = host.index;
  }

  /** No write or housekeeping is queued. */
  get idle(): boolean {
    return this.queued === 0;
  }

  /** Bytes of the value kept in memory. */
  get hotBytes(): number {
    return this.hot?.value.byteLength ?? 0;
  }

  /**
   * Runs writes one at a time. Housekeeping a write defers (listing marker,
   * pruning) runs after its caller has had the reply but before the next
   * write starts, so a slow marker update can never overwrite a newer one.
   */
  serialize<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++;
    const run = this.writes.then(fn, fn);
    this.writes = run
      .catch(() => {})
      .then(() => this.runDeferred())
      .finally(() => this.queued--);
    this.host.ctx.waitUntil(this.writes);
    return run;
  }

  private async runDeferred(): Promise<void> {
    const steps = this.deferred;
    this.deferred = [];
    if (steps.length) await this.housekeep(...steps);
  }

  /** Resolves once every queued write and its housekeeping has finished. */
  async settle(): Promise<void> {
    await this.writes;
  }

  /** The latest value, unless it is a delete marker or has expired. */
  private live(): Row | null {
    const r = this.index.latest();
    if (!r || r.deleted) return null;
    const expires = this.index.expires;
    return expires !== null && Date.now() >= expires ? null : r;
  }

  /** A version's metadata, with the key's expiry when it is the latest version. */
  private meta(r: Row): EntryMeta {
    const m = toMeta(r);
    const expires = this.index.expires;
    if (expires !== null && this.index.latest()?.seq === r.seq) m.expiresAt = expires;
    return m;
  }

  /** What a write changes about the key's expiry, and the alarm that ends it. */
  private expiryChange(expiresAt: number | "keep" | undefined): Pick<Change, "expires" | "wake"> {
    const current = this.index.expires;
    // "keep": but a value written after the old one expired starts without an expiry.
    if (expiresAt === "keep") {
      if (current === null || Date.now() < current) return {};
      expiresAt = undefined;
    }
    if (expiresAt !== undefined) return current === expiresAt ? {} : { expires: expiresAt, wake: expiresAt };
    // While an expiry is set the key is live, so the alarm can only be the expiry's own.
    return current === null ? {} : { expires: null, wake: null };
  }

  /** Listing markers live in the default profile, so one list call covers every region. */
  private get markers() {
    return blobStore(this.env, DEFAULT_PROFILE);
  }

  /** The key's home profile: set by its first write, then fixed until the key is purged. */
  private home(requested?: string): string {
    return this.index.latest()?.storage_profile ?? requested ?? DEFAULT_PROFILE;
  }

  /** Deletes the blobs of versions, each from the profile it was written to. */
  private async deleteBlobs(key: string, rows: Row[]): Promise<void> {
    const byProfile = new Map<string, string[]>();
    for (const r of rows) {
      if (r.deleted) continue;
      const list = byProfile.get(r.storage_profile) ?? [];
      list.push(...allGenerations(key, r.version_id, r.blob_gen));
      byProfile.set(r.storage_profile, list);
    }
    for (const [profile, paths] of byProfile) await blobStore(this.env, profile).deleteBlobs(paths);
  }

  /** These versions no longer count towards the namespace's storage. */
  private async credit(key: string, rows: Row[]): Promise<void> {
    const bytes = countedBytes(this.env, rows);
    if (bytes > 0) await this.host.accounts(key)?.credit(bytes);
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

  private precondition(opts: Pick<PutOptions, "ifMatch" | "ifNoneMatch">): Extract<PutResult, { reason: "precondition" }> | null {
    const current = this.live();
    if (opts.ifNoneMatch && current) return { ok: false, reason: "precondition", current: toMeta(current) };
    if (opts.ifMatch !== undefined && current?.version_id !== opts.ifMatch) {
      return { ok: false, reason: "precondition", current: current ? toMeta(current) : null };
    }
    return null;
  }

  /** Records a stored version, then does the housekeeping shared by both write paths. */
  private async commit(key: string, row: NewRow, opts: PutOptions): Promise<PutResult> {
    const change: Change = { add: row, ...this.expiryChange(opts.expiresAt) };
    if (opts.keepVersions === "default") change.keep = null;
    else if (opts.keepVersions !== undefined) change.keep = opts.keepVersions;
    const keep = this.limitOf(change.keep === undefined ? this.index.keep : change.keep, opts.maxVersions);
    const old = this.index.gone ? this.index.list().slice(keep - 1) : [];
    if (old.length > 0) change.dropTo = old[0].seq;
    const inserted = (await this.index.change(key, change))!;
    if (old.length > 0) await this.credit(key, old);
    // The write is committed once the row exists. The marker and pruning are
    // housekeeping: they run after the reply, and their failure never turns
    // a success into a 500.
    this.deferred.push(
      () => this.markers.putMarker({ key, versionId: row.version_id, size: row.size, updatedAt: row.updated_at }),
      () => (this.index.gone ? this.deleteGone(key) : this.prune(key, keep)),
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

  /**
   * Runs a write within its namespace's storage limit: reserves the bytes
   * first, then commits them if the write succeeded or releases them if not.
   */
  private async withQuota(key: string, size: number, opts: PutOptions, write: () => Promise<PutResult>): Promise<PutResult> {
    const usage = this.host.accounts(key);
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
    const row = versionId ? this.index.find(versionId) : this.live();
    if (!row || row.deleted) return null;

    if (this.hot?.versionId === row.version_id) return { ...this.meta(row), value: this.hot.value };

    const store = blobStore(this.env, row.storage_profile);
    const path = versionPath(key, row.version_id, row.blob_gen);

    const found: { value?: ArrayBuffer; stream?: ReadableStream<Uint8Array> } | null = this.streamed(row)
      ? await store.getBlobStream(path).then(async (raw) => raw && { stream: await this.plainStream(key, row, raw) })
      : await store.getBlob(path).then(async (raw) => raw && { value: await this.plainValue(key, row, raw) });

    if (!found) {
      // Re-encrypted between the index read and the fetch: the bytes moved, read again.
      const now = this.index.find(row.version_id);
      if (now && !now.deleted && now.blob_gen !== row.blob_gen) return this.get(key, versionId);
      return null; // pruned meanwhile: the caller sees "gone"
    }

    if (found.value) {
      const latest = this.index.latest();
      if (latest?.version_id === row.version_id && found.value.byteLength <= settings(this.env).cacheMaxValueSize) {
        this.hot = { versionId: row.version_id, value: found.value };
      }
    }
    return { ...this.meta(row), ...found };
  }

  /** Metadata of the live value (or of a given version), without touching storage. */
  async head(versionId?: string): Promise<EntryMeta | null> {
    const r = versionId ? this.index.find(versionId) : this.live();
    return r && !r.deleted ? this.meta(r) : null;
  }

  async versions(): Promise<ObjectVersion[]> {
    return this.index.list().map((r) => ({
      VersionID: r.version_id,
      ETag: r.etag,
      LastModified: new Date(r.updated_at).toISOString(),
      IsDeleteMarker: !!r.deleted,
      Size: r.size,
      Profile: r.storage_profile,
    }));
  }

  /** How many versions this key keeps under an owner ceiling (null or absent = MAX_VERSIONS). */
  versionLimit(maxVersions?: number | null): VersionLimit {
    const setting = this.index.keep;
    return { setting, applied: this.limitOf(setting, maxVersions) };
  }

  private limitOf(setting: number | null, ceiling?: number | null): number {
    const fallback = settings(this.env).maxVersions;
    const top = Math.min(ceiling ?? fallback, MAX_VERSIONS_CAP);
    return Math.max(1, Math.min(setting ?? fallback, top));
  }

  /**
   * Drops the versions above this key's limit under an owner ceiling, as the
   * next write would, or (dryRun) only counts them. For a lowered ceiling,
   * so an owner's keys shrink now rather than at their next write.
   */
  async trim(key: string, maxVersions: number | null, dryRun = false): Promise<TrimResult> {
    const count = (keep: number): TrimResult => {
      const old = this.index.list().slice(keep);
      return { removed: old.length, bytes: countedBytes(this.env, old) };
    };
    if (dryRun) return count(this.versionLimit(maxVersions).applied);
    return this.serialize(async () => {
      const keep = this.versionLimit(maxVersions).applied;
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
  async delete(key: string, opts: DeleteOptions = {}): Promise<DeleteResult> {
    return this.serialize(async () => {
      const refused = this.precondition({ ifMatch: opts.ifMatch });
      if (refused) return refused;
      if (!this.live()) return { ok: true, deleted: false };
      await this.markDeleted(key, Date.now());
      this.deferred.push(() => this.prune(key, this.versionLimit(opts.maxVersions).applied));
      return { ok: true, deleted: true };
    });
  }

  /**
   * Writes a delete marker, for a DELETE. Unless DELETED_KEY_RETENTION_DAYS is
   * "never", an alarm then purges the key for good once the retention period
   * has passed. Runs inside serialize().
   */
  private async markDeleted(key: string, at: number): Promise<void> {
    const change: Change = {
      add: {
        version_id: newVersionId(at), etag: "", size: 0, content_type: null, updated_at: at, deleted: 1,
        storage_profile: this.home(), enc: "plain", dek: null,
      },
    };
    this.hot = null;
    const hadExpiry = this.index.expires !== null;
    if (hadExpiry) change.expires = null;
    const retention = settings(this.env).deletedRetentionMs;
    if (retention !== null) change.wake = at + retention;
    else if (hadExpiry) change.wake = null;
    await this.index.change(key, change);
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
      const rows = this.index.list().filter((r) => !r.deleted).reverse();
      if (rows.length === 0 && !this.index.latest()) return result;
      const ring = await this.requireRing();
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
          await this.index.change(key, { patch: { seq: row.seq, dek: wrapped.buffer } });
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
    await this.index.change(key, {
      patch: { seq: row.seq, dek: wrapped.buffer, enc: asStream ? "env-stream" : "env-gcm", blob_gen: gen, etag },
    });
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
   * Purges a value that has expired, history included, as in Redis: no delete
   * marker and no 30 days of storage for a value that was meant to be
   * short-lived. Otherwise purges a key that has stayed deleted past its
   * retention: blobs, history, everything. Too early for either, it asks to
   * be woken again.
   */
  async alarm(key: string, opts: { keepMarker?: boolean } = {}): Promise<void> {
    await this.serialize(async () => {
      const latest = this.index.latest();
      const expires = this.index.expires;
      if (expires !== null && latest && !latest.deleted) {
        if (Date.now() < expires) await this.index.change(key, { wake: expires });
        else await this.purge(key);
        return;
      }
      const retention = settings(this.env).deletedRetentionMs;
      // Written again since the delete, or retention turned off: keep it.
      const keepIt = !latest?.deleted || retention === null;
      if (expires !== null) await this.index.change(key, { expires: null }); // nothing left to expire
      if (keepIt) return;
      const due = latest.updated_at + retention;
      if (Date.now() < due) await this.index.change(key, { wake: due });
      else await this.purge(key, opts.keepMarker);
    });
  }

  /**
   * Removes the key for good: every version's blobs, the oldest first, its
   * listing marker and its index. The newest version goes last: until then the
   * index still says that the key has ended, and a purge that failed goes on
   * from where it stopped. Storage is given back last in each step, so nothing
   * is given back twice.
   */
  private async purge(key: string, keepMarker = false): Promise<void> {
    await this.deleteGone(key);
    let rows = this.index.list();
    while (rows.length > PURGE_STEP) {
      const old = rows.slice(-PURGE_STEP);
      await this.deleteBlobs(key, old);
      await this.index.change(key, { dropTo: old[0].seq, cleaned: true });
      await this.credit(key, old);
      rows = this.index.list();
    }
    await this.deleteBlobs(key, rows);
    if (!keepMarker) await this.markers.deleteMarker(key); // an expiry still has one; after a DELETE, in case its removal failed
    await this.credit(key, rows);
    await this.index.clear(key);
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
    const old = this.index.list().slice(maxVersions);
    if (old.length === 0) return;
    if (this.index.gone) {
      await this.index.change(key, { dropTo: old[0].seq });
      await this.credit(key, old);
      await this.deleteGone(key);
      return;
    }
    await this.deleteBlobs(key, old);
    await this.credit(key, old);
    await this.index.change(key, { dropTo: old[0].seq });
  }

  /** Deletes the blobs of versions an index in one row has already dropped. */
  private async deleteGone(key: string): Promise<void> {
    const gone = this.index.gone ?? [];
    if (gone.length === 0) return;
    await this.deleteBlobs(key, gone);
    this.index.forgetGone?.();
  }
}
