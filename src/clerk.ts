/**
 * Clerk API keys as bearer tokens.
 *
 * A Clerk API key (ak_…) belongs to a user (user_…) or an organization
 * (org_…): its subject. Kiwi verifies it with Clerk's Backend API and gives
 * the subject its own namespace, "<subject>/", in the bucket and in Durable
 * Object names. The subject's storage limit comes from its Clerk metadata.
 *
 * Both lookups are cached per isolate, so most requests make no call to
 * Clerk: verification for 60 s (a revoked key keeps working for at most
 * that long), limits for 5 minutes.
 */
import type { KiwiEnv } from "./config";
import { parseSize } from "./size";

const VERIFY_TTL = 60_000;
const REJECT_TTL = 10_000;
const LIMIT_TTL = 5 * 60_000;
const API_VERSION = "2026-05-12";
const SUBJECT = /^(user|org)_[A-Za-z0-9]+$/;

export const isClerkKey = (token: string) => token.startsWith("ak_");

type Cached<T> = { value: T; until: number };
const verified = new Map<string, Cached<string | null>>();
const limits = new Map<string, Cached<number | null>>();

function remember<T>(map: Map<string, Cached<T>>, key: string, value: T, ttl: number): T {
  if (map.size > 10_000) map.clear(); // bound memory; entries are cheap to refetch
  map.set(key, { value, until: Date.now() + ttl });
  return value;
}

async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function api(env: KiwiEnv, path: string, init: RequestInit = {}): Promise<Response> {
  const base = (env.CLERK_API_URL || "https://api.clerk.com").replace(/\/$/, "");
  return fetch(`${base}/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.CLERK_SECRET_KEY}`,
      "Clerk-API-Version": API_VERSION,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
}

/** Thrown when Clerk can't be reached or errors: the caller answers 503, not 401. */
export class ClerkUnavailable extends Error {}

/**
 * The subject (user_… or org_…) a Clerk API key belongs to, or null when the
 * key is invalid, revoked or expired.
 */
export async function verifyApiKey(env: KiwiEnv, token: string): Promise<string | null> {
  const id = await sha256(token); // the key itself is never kept in memory as a map key
  const hit = verified.get(id);
  if (hit && hit.until > Date.now()) return hit.value;

  let res: Response;
  try {
    res = await api(env, "/api_keys/verify", { method: "POST", body: JSON.stringify({ secret: token }) });
  } catch (err) {
    throw new ClerkUnavailable(`clerk unreachable: ${err}`);
  }
  if (res.status >= 500 || res.status === 429) {
    await res.body?.cancel();
    throw new ClerkUnavailable(`clerk verify failed: ${res.status}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    return remember(verified, id, null, REJECT_TTL);
  }
  const key = (await res.json()) as { subject?: string; revoked?: boolean; expired?: boolean };
  const subject = !key.revoked && !key.expired && key.subject && SUBJECT.test(key.subject) ? key.subject : null;
  return remember(verified, id, subject, subject ? VERIFY_TTL : REJECT_TTL);
}

/** Thrown when a subject's limit field holds something that isn't a size. */
export class BadLimit extends Error {}

/**
 * The subject's storage limit in bytes, or null for no limit. From the
 * CLERK_STORAGE_LIMIT_KEY metadata field, else CLERK_DEFAULT_STORAGE_LIMIT.
 */
export async function storageLimit(env: KiwiEnv, subject: string): Promise<number | null> {
  const fallback = () => {
    if (!env.CLERK_DEFAULT_STORAGE_LIMIT) return null;
    const n = parseSize(env.CLERK_DEFAULT_STORAGE_LIMIT);
    if (n === null) throw new BadLimit(`CLERK_DEFAULT_STORAGE_LIMIT is not a size: ${env.CLERK_DEFAULT_STORAGE_LIMIT}`);
    return n;
  };
  const field = env.CLERK_STORAGE_LIMIT_KEY;
  if (!field) return fallback();

  const hit = limits.get(subject);
  if (hit && hit.until > Date.now()) return hit.value;

  const path = subject.startsWith("org_") ? `/organizations/${subject}` : `/users/${subject}`;
  let res: Response;
  try {
    res = await api(env, path);
  } catch (err) {
    throw new ClerkUnavailable(`clerk unreachable: ${err}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new ClerkUnavailable(`clerk ${path.split("/")[1]} lookup failed: ${res.status}`);
  }
  const body = (await res.json()) as { private_metadata?: Record<string, unknown>; public_metadata?: Record<string, unknown> };
  // Never unsafe_metadata: the user can write that one from the browser.
  const raw = body.private_metadata?.[field] ?? body.public_metadata?.[field];
  let limit: number | null;
  if (raw === undefined || raw === null || raw === "") {
    limit = fallback();
  } else {
    limit = parseSize(raw);
    // Fail closed: a typo in a limit must not mean "unlimited".
    if (limit === null) throw new BadLimit(`${subject}'s ${field} is not a size: ${JSON.stringify(raw)}`);
  }
  return remember(limits, subject, limit, LIMIT_TTL);
}

/** For tests: forget cached verifications and limits. */
export function clearClerkCache(): void {
  verified.clear();
  limits.clear();
}
