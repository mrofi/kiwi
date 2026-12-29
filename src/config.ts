/** Runtime settings, parsed from wrangler vars and secrets. */
export type KiwiEnv = Omit<Env, "BUCKET" | "SHARED" | "SHARED_TABLES"> & {
  /** One shared table per namespace; only needed when SHARED_TABLES is set. */
  SHARED?: DurableObjectNamespace<import("./shared-keys").SharedKeys>;
  /** R2 binding; only needed when STORAGE_BACKEND is r2 (the default). */
  BUCKET?: R2Bucket;
  /** "r2" (default) or "s3" for any S3-compatible service. */
  STORAGE_BACKEND?: string;
  S3_ENDPOINT?: string;
  S3_BUCKET?: string;
  S3_REGION?: string;
  S3_FORCE_PATH_STYLE?: string;
  /** Secrets. */
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_SESSION_TOKEN?: string;
  /** Bearer token required on /kv routes; unset disables the check. */
  AUTH_TOKEN?: string;
  /** Optional var: bytes above which values stream (default 256 KiB, max 31 MiB). */
  STREAM_THRESHOLD?: string;
  /**
   * Optional var: bytes each stored version counts toward its owner's storage
   * on top of its value (default 0). See Settings.versionOverhead.
   */
  VERSION_OVERHEAD_BYTES?: string;
  /** "true" serves /kv without a token when AUTH_TOKEN is unset. Off by default. */
  ALLOW_ANONYMOUS?: string;
  /** Base64 32-byte key; set enables AES-256-GCM at-rest encryption. */
  ENCRYPTION_KEY?: string;
  /**
   * Optional secret: earlier master keys, base64, separated by commas or
   * spaces. Kept only while a rotation's rewrap is running, so versions
   * whose data keys they wrapped stay readable.
   */
  ENCRYPTION_KEYS_PREVIOUS?: string;
  /**
   * Optional secret: bearer token for /admin endpoints (rekey). Separate
   * from AUTH_TOKEN, so data clients can't start a re-encryption. Without
   * it, /admin is off.
   */
  ADMIN_TOKEN?: string;
  /** Optional var; see LOCATION_HINTS. Location hint of the default profile. */
  LOCATION_HINT?: string;
  /** JSON (object or string): named storage profiles; see storage/index.ts. */
  STORAGE_PROFILES?: unknown;
  /** JSON (array or string): rules that pick a new key's profile. */
  STORAGE_ROUTES?: unknown;
  /** Optional var: where keys' indexes are kept; see sharedTables. */
  SHARED_TABLES?: string;
  /** Optional var, for tests: ms a shared table holds back a storage total at most (default 5000). */
  SHARED_SETTLE_MS?: string;
};

/**
 * The most versions any key may keep, whatever MAX_VERSIONS, an owner's
 * ceiling or a key's own setting says. Looking up a version by id scans the
 * key's rows (version_id has no index: an index would add a row write to
 * every PUT), so this keeps that scan small.
 */
export const MAX_VERSIONS_CAP = 1000;

export interface Settings {
  /**
   * Versions a key keeps unless it asks for another number (Kiwi-Max-Versions),
   * and the most it may ask for when its owner has no ceiling of its own.
   */
  maxVersions: number;
  /** Largest value accepted at all (streamed or not). */
  maxValueSize: number;
  /**
   * Values larger than this stream between client, Durable Object and
   * storage instead of being buffered; the client must send Content-Length.
   * At most RPC_MAX_BUFFERED, since a buffered value crosses one RPC call.
   */
  streamThreshold: number;
  cacheMaxValueSize: number;
  /** How long a deleted key keeps its history before it is purged; null = forever. */
  deletedRetentionMs: number | null;
  /**
   * Bytes each stored version counts toward its owner's storage on top of
   * its value. A version costs a row, a blob and a listing marker whatever
   * its size, so without this an owner with a limit could keep any number of
   * empty values. Delete markers never count.
   */
  versionOverhead: number;
}

export const LOCATION_HINTS: readonly DurableObjectLocationHint[] = [
  "wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me",
];

let warnedHint: string | null = null;

export function locationHint(raw: unknown): DurableObjectLocationHint | undefined {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "") return undefined;
  if ((LOCATION_HINTS as readonly string[]).includes(v)) return v as DurableObjectLocationHint;
  if (warnedHint !== v) {
    warnedHint = v;
    console.warn(`kiwi: ignoring unknown LOCATION_HINT "${v}"; expected one of ${LOCATION_HINTS.join(", ")}`);
  }
  return undefined;
}

function int(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Where a key's index (its versions and settings) is kept:
 * - "off" (default): in a Durable Object and table of its own.
 * - "move": in one table for the whole namespace. A key still in its own
 *   object is brought over when it is next used, or by POST /admin/move.
 * - "on": the same, without looking for keys to bring over. Right for a new
 *   Kiwi, and for one whose keys have all moved.
 * - "back": in objects of their own again, bringing keys back the same way.
 */
export type SharedTables = "off" | "move" | "on" | "back";

export function sharedTables(env: Pick<KiwiEnv, "SHARED_TABLES" | "SHARED">): SharedTables {
  const v = String(env.SHARED_TABLES ?? "").trim().toLowerCase() || "off";
  // Not a warning: with the wrong table, every key would look deleted.
  if (v !== "off" && v !== "move" && v !== "on" && v !== "back") throw new Error(`unknown SHARED_TABLES "${v}": expected off, move, on or back`);
  if (v !== "off" && !env.SHARED) throw new Error(`SHARED_TABLES is "${v}", but the Durable Object binding SHARED is missing`);
  return v;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function retention(raw: unknown): number | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "never") return null;
  const days = v === "" ? NaN : Number(v);
  return Number.isFinite(days) && days >= 0 ? days * DAY_MS : 30 * DAY_MS;
}

/** The most VERSION_OVERHEAD_BYTES may be: 1 MiB. */
export const MAX_VERSION_OVERHEAD = 1024 * 1024;

/** Workers RPC caps one argument or return value at 32 MiB; keep headroom for framing. */
export const RPC_MAX_BUFFERED = 31 * 1024 * 1024;

export function settings(env: KiwiEnv): Settings {
  const streamThreshold = Math.min(int(env.STREAM_THRESHOLD, 256 * 1024), RPC_MAX_BUFFERED);
  return {
    maxVersions: Math.min(Math.max(1, int(env.MAX_VERSIONS, 10)), MAX_VERSIONS_CAP),
    maxValueSize: int(env.MAX_VALUE_SIZE, 100 * 1024 * 1024),
    streamThreshold,
    // Only buffered values are cached, so the cache limit can't exceed the threshold.
    cacheMaxValueSize: Math.min(int(env.CACHE_MAX_VALUE_SIZE, 256 * 1024), streamThreshold),
    deletedRetentionMs: retention(env.DELETED_KEY_RETENTION_DAYS),
    versionOverhead: Math.min(int(env.VERSION_OVERHEAD_BYTES, 0), MAX_VERSION_OVERHEAD),
  };
}
