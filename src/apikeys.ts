/**
 * API keys managed by the admin (/admin/keys, /admin/owners).
 *
 * Each key belongs to an owner. An owner gets its own namespace, "<owner>/",
 * in the bucket and in Durable Object names, its own usage counter, an
 * optional storage limit shared by all its keys, and an optional version
 * ceiling: the most versions any of its keys may keep (see maxVersionsFor).
 *
 * Keys are kept in one Durable Object, as SHA-256 hashes only: the secret is
 * shown once, when the key is made. Each isolate remembers a lookup for
 * 30 s, so a deleted key or a changed limit takes effect within 30 s, and a
 * busy key costs at most one lookup per isolate every 30 s.
 */
import { DurableObject } from "cloudflare:workers";
import type { KiwiEnv } from "./config";

export const KEY_PREFIX = "kiwi_";
export const isApiKey = (token: string) => token.startsWith(KEY_PREFIX);

/**
 * Owner names become top-level bucket folders, so "ver" and "kv" (the shared
 * namespace's folders) are taken.
 */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RESERVED = new Set(["ver", "kv"]);
export const ownerProblem = (owner: unknown): string | null =>
  typeof owner !== "string" || !OWNER.test(owner)
    ? "owner must be 1-64 letters, digits, '_' or '-', starting with a letter or digit"
    : RESERVED.has(owner)
      ? `owner "${owner}" is reserved`
      : null;

export type KeyInfo = { id: string; owner: string; name: string | null; createdAt: string };
export type OwnerInfo = { owner: string; limit: number | null; maxVersions: number | null; keys: number; createdAt: string };
/** maxVersions: the owner's version ceiling, or null for MAX_VERSIONS. */
export type Holder = { id: string; owner: string; limit: number | null; maxVersions: number | null };

const MEMORY_TTL = 30_000;
const MISS_TTL = 5_000; // short: a key made a moment ago should work almost at once
type Cached = { value: Holder | null; until: number };
const remembered = new Map<string, Cached>();

async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const registry = (env: KiwiEnv) => env.API_KEYS.getByName("registry") as DurableObjectStub<ApiKeys>;

/** The owner of an API key and its limit, or null for an unknown or deleted key. */
export async function lookupKey(env: KiwiEnv, token: string): Promise<Holder | null> {
  const hash = await sha256(token);
  const hit = remembered.get(hash);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = await registry(env).lookup(hash);
  if (remembered.size > 10_000) remembered.clear(); // bound memory; lookups are cheap to redo
  remembered.set(hash, { value, until: Date.now() + (value ? MEMORY_TTL : MISS_TTL) });
  return value;
}

/** Makes a key: 32 random bytes, base64url, after the kiwi_ prefix. Only the hash is stored. */
export async function createKey(env: KiwiEnv, owner: string, name: string | null, limit?: number | null) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = KEY_PREFIX + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const info = await registry(env).create(await sha256(secret), owner, name, limit);
  return { ...info, secret };
}

export const adminRegistry = registry;

/** For tests: forget remembered lookups. */
export function clearKeyCache(): void {
  remembered.clear();
}

/** The key registry: one object for the whole store. */
export class ApiKeys extends DurableObject<KiwiEnv> {
  constructor(ctx: DurableObjectState, env: KiwiEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owners (
        owner TEXT PRIMARY KEY,
        storage_limit INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS keys (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        owner TEXT NOT NULL REFERENCES owners(owner),
        name TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS keys_owner ON keys(owner);
    `);
    // Added after the first release: registries made before it gain the column once.
    if (!ctx.storage.kv.get<boolean>("owners.max_versions")) {
      try {
        ctx.storage.sql.exec("ALTER TABLE owners ADD COLUMN max_versions INTEGER");
      } catch (err) {
        if (!/duplicate column/i.test(String(err))) throw err;
      }
      ctx.storage.kv.put("owners.max_versions", true);
    }
  }

  lookup(hash: string): Holder | null {
    const row = this.ctx.storage.sql
      .exec<{ id: string; owner: string; storage_limit: number | null; max_versions: number | null }>(
        "SELECT k.id, k.owner, o.storage_limit, o.max_versions FROM keys k JOIN owners o ON o.owner = k.owner WHERE k.hash = ?",
        hash,
      )
      .toArray()[0];
    return row ? { id: row.id, owner: row.owner, limit: row.storage_limit, maxVersions: row.max_versions } : null;
  }

  /** Adds a key; creates its owner if new. A given limit (null = none) replaces the owner's. */
  create(hash: string, owner: string, name: string | null, limit?: number | null): KeyInfo {
    const now = Date.now();
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO owners (owner, storage_limit, created_at) VALUES (?, NULL, ?)", owner, now);
    if (limit !== undefined) this.ctx.storage.sql.exec("UPDATE owners SET storage_limit = ? WHERE owner = ?", limit, owner);
    const id = "key_" + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.ctx.storage.sql.exec("INSERT INTO keys (id, hash, owner, name, created_at) VALUES (?, ?, ?, ?, ?)", id, hash, owner, name, now);
    return { id, owner, name, createdAt: new Date(now).toISOString() };
  }

  listKeys(owner?: string): KeyInfo[] {
    const rows = owner
      ? this.ctx.storage.sql.exec<KeyRow>("SELECT id, owner, name, created_at FROM keys WHERE owner = ? ORDER BY created_at", owner)
      : this.ctx.storage.sql.exec<KeyRow>("SELECT id, owner, name, created_at FROM keys ORDER BY owner, created_at");
    return rows.toArray().map((r) => ({ id: r.id, owner: r.owner, name: r.name, createdAt: new Date(r.created_at).toISOString() }));
  }

  /** Deletes a key; returns its owner, or null if there was no such key. */
  deleteKey(id: string): string | null {
    const row = this.ctx.storage.sql.exec<{ owner: string }>("DELETE FROM keys WHERE id = ? RETURNING owner", id).toArray()[0];
    return row?.owner ?? null;
  }

  /** Sets an owner's limit (null = none), creating the owner if new. */
  setLimit(owner: string, limit: number | null): OwnerInfo {
    this.ctx.storage.sql.exec(
      "INSERT INTO owners (owner, storage_limit, created_at) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET storage_limit = excluded.storage_limit",
      owner,
      limit,
      Date.now(),
    );
    return this.listOwners(owner)[0];
  }

  /**
   * Sets an owner's version ceiling (null = MAX_VERSIONS), creating the owner
   * if new. Keys above a lowered ceiling keep their extra versions until
   * their next write or delete, or until POST /admin/owners/{owner}/trim.
   */
  setMaxVersions(owner: string, maxVersions: number | null): OwnerInfo {
    this.ctx.storage.sql.exec(
      "INSERT INTO owners (owner, storage_limit, max_versions, created_at) VALUES (?, NULL, ?, ?) ON CONFLICT(owner) DO UPDATE SET max_versions = excluded.max_versions",
      owner,
      maxVersions,
      Date.now(),
    );
    return this.listOwners(owner)[0];
  }

  /** Removes an owner with no keys: "deleted", "missing", or "has-keys". */
  deleteOwner(owner: string): "deleted" | "missing" | "has-keys" {
    const keys = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM keys WHERE owner = ?", owner).one().n;
    if (keys > 0) return "has-keys";
    const gone = this.ctx.storage.sql.exec("DELETE FROM owners WHERE owner = ? RETURNING owner", owner).toArray().length;
    return gone ? "deleted" : "missing";
  }

  listOwners(owner?: string): OwnerInfo[] {
    const sql = `SELECT o.owner, o.storage_limit, o.max_versions, o.created_at, COUNT(k.id) AS keys
      FROM owners o LEFT JOIN keys k ON k.owner = o.owner ${owner ? "WHERE o.owner = ?" : ""}
      GROUP BY o.owner ORDER BY o.owner`;
    const rows = owner
      ? this.ctx.storage.sql.exec<OwnerRow>(sql, owner)
      : this.ctx.storage.sql.exec<OwnerRow>(sql);
    return rows.toArray().map((r) => ({
      owner: r.owner,
      limit: r.storage_limit,
      maxVersions: r.max_versions,
      keys: r.keys,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}

type KeyRow = { id: string; owner: string; name: string | null; created_at: number };
type OwnerRow = { owner: string; storage_limit: number | null; max_versions: number | null; created_at: number; keys: number };
