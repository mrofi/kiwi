/** Runtime settings, parsed from wrangler vars and secrets. */
export type KiwiEnv = Omit<Env, "BUCKET"> & {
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
  /** "true" serves /kv without a token when AUTH_TOKEN is unset. Off by default. */
  ALLOW_ANONYMOUS?: string;
  /** Base64 32-byte key; set enables AES-256-GCM at-rest encryption. */
  ENCRYPTION_KEY?: string;
  /** Optional var; see LOCATION_HINTS. Location hint of the default profile. */
  LOCATION_HINT?: string;
  /** JSON (object or string): named storage profiles; see storage/index.ts. */
  STORAGE_PROFILES?: unknown;
  /** JSON (array or string): rules that pick a new key's profile. */
  STORAGE_ROUTES?: unknown;
};

export interface Settings {
  maxVersions: number;
  maxValueSize: number;
  cacheMaxValueSize: number;
  /** How long a deleted key keeps its history before it is purged; null = forever. */
  deletedRetentionMs: number | null;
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

const DAY_MS = 24 * 60 * 60 * 1000;

function retention(raw: unknown): number | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "never") return null;
  const days = v === "" ? NaN : Number(v);
  return Number.isFinite(days) && days >= 0 ? days * DAY_MS : 30 * DAY_MS;
}

export function settings(env: KiwiEnv): Settings {
  return {
    maxVersions: Math.max(1, int(env.MAX_VERSIONS, 10)),
    maxValueSize: int(env.MAX_VALUE_SIZE, 10 * 1024 * 1024),
    cacheMaxValueSize: int(env.CACHE_MAX_VALUE_SIZE, 256 * 1024),
    deletedRetentionMs: retention(env.DELETED_KEY_RETENTION_DAYS),
  };
}
