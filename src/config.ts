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
}

function int(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function settings(env: KiwiEnv): Settings {
  return {
    maxVersions: Math.max(1, int(env.MAX_VERSIONS, 10)),
    maxValueSize: int(env.MAX_VALUE_SIZE, 10 * 1024 * 1024),
    cacheMaxValueSize: int(env.CACHE_MAX_VALUE_SIZE, 256 * 1024),
  };
}
