import { type KiwiEnv, locationHint } from "../config";
import { R2BlobStore } from "./r2";
import { type S3Config, S3BlobStore } from "./s3";
import type { BlobStore } from "./types";

export type { BlobStore, Marker } from "./types";
export { joinKey, nsDir, splitKey, VERSION_PREFIX, versionPath } from "./types";

/**
 * Storage profiles: named buckets, each optionally tied to a region.
 *
 * A key gets a home profile on its first write, chosen by STORAGE_ROUTES
 * (key prefix and/or the sender's country or continent). The key's Durable
 * Object is created with that profile's location hint, and the profile name
 * is stored with every version, so the key keeps reading and writing the same
 * bucket no matter where later requests come from.
 *
 * Without STORAGE_PROFILES there is one profile, "default", built from
 * STORAGE_BACKEND and the S3_* settings.
 */
export const DEFAULT_PROFILE = "default";

export interface ProfileConfig {
  backend: "r2" | "s3";
  /** r2: name of the R2 binding. Default BUCKET. */
  binding?: string;
  /** s3: see S3Config. Credentials come from secrets S3_<NAME>_ACCESS_KEY_ID / S3_<NAME>_SECRET_ACCESS_KEY. */
  endpoint?: string;
  bucket?: string;
  region?: string;
  forcePathStyle?: boolean;
  /** Where keys homed in this profile create their Durable Object. */
  locationHint?: string;
}

export interface Route {
  profile: string;
  /** All given conditions must match; the first matching route wins. */
  keyPrefix?: string;
  country?: string[]; // ISO 3166-1 alpha-2, e.g. "ID"
  continent?: string[]; // Cloudflare continent codes: AF, AN, AS, EU, NA, OC, SA
}

/** Where a request comes from, as Cloudflare reports it in request.cf. */
export interface Origin {
  country?: string;
  continent?: string;
}

interface Routing {
  profiles: Map<string, ProfileConfig>;
  routes: Route[];
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function json(raw: unknown, name: string): unknown {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return raw; // wrangler passes JSON vars as objects
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

function legacyDefault(env: KiwiEnv): ProfileConfig {
  const backend = str(env.STORAGE_BACKEND).toLowerCase() || "r2";
  if (backend !== "r2" && backend !== "s3") throw new Error(`unknown STORAGE_BACKEND "${backend}": expected r2 or s3`);
  const fps = str(env.S3_FORCE_PATH_STYLE).toLowerCase();
  return {
    backend,
    binding: "BUCKET",
    endpoint: str(env.S3_ENDPOINT) || undefined,
    bucket: str(env.S3_BUCKET) || undefined,
    region: str(env.S3_REGION) || undefined,
    forcePathStyle: fps === "" ? undefined : fps === "true" || fps === "1" || fps === "yes",
    locationHint: str(env.LOCATION_HINT) || undefined,
  };
}

function parseRouting(env: KiwiEnv): Routing {
  const profiles = new Map<string, ProfileConfig>();
  const rawProfiles = json(env.STORAGE_PROFILES, "STORAGE_PROFILES");
  if (rawProfiles === undefined) {
    profiles.set(DEFAULT_PROFILE, legacyDefault(env));
  } else {
    if (typeof rawProfiles !== "object" || Array.isArray(rawProfiles)) throw new Error("STORAGE_PROFILES must be an object");
    for (const [name, p] of Object.entries(rawProfiles as Record<string, ProfileConfig>)) {
      if (!/^[a-z0-9_-]{1,32}$/i.test(name)) throw new Error(`storage profile name "${name}" must be 1-32 letters, digits, - or _`);
      if (p?.backend !== "r2" && p?.backend !== "s3") throw new Error(`storage profile "${name}": backend must be r2 or s3`);
      profiles.set(name, p);
    }
    if (!profiles.has(DEFAULT_PROFILE)) throw new Error(`STORAGE_PROFILES must define a "${DEFAULT_PROFILE}" profile`);
  }

  const rawRoutes = json(env.STORAGE_ROUTES, "STORAGE_ROUTES") ?? [];
  if (!Array.isArray(rawRoutes)) throw new Error("STORAGE_ROUTES must be an array");
  const routes = (rawRoutes as Route[]).map((r, i) => {
    if (!r || !profiles.has(r.profile)) throw new Error(`STORAGE_ROUTES[${i}] names unknown profile "${r?.profile}"`);
    if (r.keyPrefix === undefined && !r.country?.length && !r.continent?.length) {
      throw new Error(`STORAGE_ROUTES[${i}] needs keyPrefix, country or continent`);
    }
    return {
      profile: r.profile,
      keyPrefix: r.keyPrefix,
      country: r.country?.map((c) => c.toUpperCase()),
      continent: r.continent?.map((c) => c.toUpperCase()),
    };
  });
  return { profiles, routes };
}

let routingCache: { sig: string; routing: Routing } | null = null;

function routing(env: KiwiEnv): Routing {
  const sig = JSON.stringify([
    env.STORAGE_PROFILES, env.STORAGE_ROUTES, env.STORAGE_BACKEND,
    env.S3_ENDPOINT, env.S3_BUCKET, env.S3_REGION, env.S3_FORCE_PATH_STYLE, env.LOCATION_HINT,
  ]);
  if (routingCache?.sig !== sig) routingCache = { sig, routing: parseRouting(env) };
  return routingCache.routing;
}

/** The profile a new key would be homed in. Existing keys keep the one stored with them. */
export function routeFor(env: KiwiEnv, key: string, origin: Origin): string {
  const country = origin.country?.toUpperCase();
  const continent = origin.continent?.toUpperCase();
  for (const r of routing(env).routes) {
    if (r.keyPrefix !== undefined && !key.startsWith(r.keyPrefix)) continue;
    if (r.country?.length && !(country && r.country.includes(country))) continue;
    if (r.continent?.length && !(continent && r.continent.includes(continent))) continue;
    return r.profile;
  }
  return DEFAULT_PROFILE;
}

export function profileLocationHint(env: KiwiEnv, profile: string): DurableObjectLocationHint | undefined {
  const p = routing(env).profiles.get(profile);
  return locationHint(p?.locationHint ?? env.LOCATION_HINT);
}

export function profileNames(env: KiwiEnv): string[] {
  return [...routing(env).profiles.keys()];
}

/** S3_<NAME>_<FIELD>, falling back to the unprefixed S3_<FIELD>. */
function secret(env: KiwiEnv, profile: string, field: string): string | undefined {
  const e = env as unknown as Record<string, unknown>;
  const scoped = `S3_${profile.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${field}`;
  return str(e[scoped]) || str(e[`S3_${field}`]) || undefined;
}

const stores = new Map<string, { sig: string; store: BlobStore }>();

/** The blob store of a profile. Listing markers always live in the default profile. */
export function blobStore(env: KiwiEnv, profile: string = DEFAULT_PROFILE): BlobStore {
  const p = routing(env).profiles.get(profile);
  if (!p) throw new Error(`storage profile "${profile}" is not configured (was it removed from STORAGE_PROFILES?)`);

  if (p.backend === "r2") {
    const name = p.binding || "BUCKET";
    const bucket = (env as unknown as Record<string, unknown>)[name] as R2Bucket | undefined;
    if (!bucket) throw new Error(`storage profile "${profile}" uses R2 binding ${name}, which is missing`);
    const sig = `r2:${name}`;
    let hit = stores.get(profile);
    if (hit?.sig !== sig) stores.set(profile, (hit = { sig, store: new R2BlobStore(bucket) }));
    return hit.store;
  }

  const region = p.region?.trim() || "us-east-1";
  const cfg: S3Config = {
    region,
    endpoint: p.endpoint?.trim().replace(/\/+$/, "") || `https://s3.${region}.amazonaws.com`,
    bucket: p.bucket?.trim() ?? "",
    accessKeyId: secret(env, profile, "ACCESS_KEY_ID") ?? "",
    secretAccessKey: secret(env, profile, "SECRET_ACCESS_KEY") ?? "",
    sessionToken: secret(env, profile, "SESSION_TOKEN"),
    forcePathStyle: p.forcePathStyle ?? !!p.endpoint?.trim(),
  };
  if (!cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey) {
    throw new Error(`storage profile "${profile}" (s3) needs a bucket and S3 access key secrets`);
  }
  const sig = JSON.stringify(cfg);
  let hit = stores.get(profile);
  if (hit?.sig !== sig) stores.set(profile, (hit = { sig, store: new S3BlobStore(cfg) }));
  return hit.store;
}
