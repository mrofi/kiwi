import { type KiwiEnv, sharedTables } from "./config";
import type { KeyObject } from "./key-object";
import { sharedKeys } from "./shared-keys";

/** What a request asks of a key, whichever Durable Object has it. */
export type KeyApi = Pick<DurableObjectStub<KeyObject>, "put" | "putStream" | "incr" | "get" | "head" | "versions" | "versionLimit" | "delete" | "trim" | "rekey" | "adopt">;

/** The object that has a key: its own, or its namespace's shared table (SHARED_TABLES). */
export function keyApi(env: KiwiEnv, key: string, hint?: DurableObjectLocationHint): KeyApi {
  const mode = sharedTables(env);
  if (mode === "off" || mode === "back") {
    return env.KEYS.getByName(key, hint ? { locationHint: hint } : undefined) as DurableObjectStub<KeyObject>;
  }
  const shared = sharedKeys(env, key, hint);
  return {
    put: (k, value, opts) => shared.put(k, value, opts),
    putStream: (k, body, size, opts) => shared.putStream(k, body, size, opts),
    incr: (k, delta, opts) => shared.incr(k, delta, opts),
    get: (k, versionId) => shared.get(k, versionId),
    head: (versionId) => shared.head(key, versionId),
    versions: () => shared.versions(key),
    versionLimit: (maxVersions) => shared.versionLimit(key, maxVersions),
    delete: (k, opts) => shared.delete(k, opts),
    trim: (k, maxVersions, dryRun) => shared.trim(k, maxVersions, dryRun),
    rekey: (k, mode) => shared.rekey(k, mode),
    adopt: () => shared.adopt(key),
  } as KeyApi;
}
