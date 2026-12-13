/** Runtime settings, parsed from wrangler vars and secrets. */
export type KiwiEnv = Env & {
  /** Bearer token required on /kv routes; unset disables the check. */
  AUTH_TOKEN?: string;
  /** Base64 32-byte key; set enables AES-256-GCM at-rest encryption. */
  ENCRYPTION_KEY?: string;
};

export interface Settings {
  maxVersions: number;
  maxValueSize: number;
  cacheMaxValueSize: number;
  /** How long a deleted key keeps its history before it is purged; null = forever. */
  deletedRetentionMs: number | null;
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
