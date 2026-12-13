/**
 * Envelope encryption.
 *
 * Every version gets its own random 32-byte data key (DEK), which encrypts
 * its bytes. The DEK is itself encrypted ("wrapped") with the master key and
 * kept in the key's Durable Object, never next to the data in the bucket:
 *
 *   wrapped = masterKeyId(8) ‖ nonce(12) ‖ AES-GCM(master, DEK, aad)   (68 bytes)
 *   aad     = "kiwi dek v1" ‖ JSON([key, versionId])
 *
 * - The bucket alone, even with the master key, decrypts nothing: the DEKs
 *   are in Cloudflare. A leak needs the master key, the bucket and the
 *   Durable Object storage.
 * - Rotating the master key re-wraps the DEKs (a few dozen bytes per
 *   version) without touching the data.
 * - The AAD ties a wrapped DEK to its key and version, so it can't be moved
 *   to another row.
 * - masterKeyId says which master key wrapped it, so several can be
 *   configured during a rotation (ENCRYPTION_KEYS_PREVIOUS).
 */
import type { KiwiEnv } from "./config";
import { decodeKey, importKey } from "./crypto";

const ID_SIZE = 8;
const NONCE_SIZE = 12;
export const WRAPPED_SIZE = ID_SIZE + NONCE_SIZE + 32 + 16;
const AAD_LABEL = "kiwi dek v1";
const ID_LABEL = new TextEncoder().encode("kiwi master key id v1");

export interface MasterKey {
  /** Hex fingerprint: the first 8 bytes of SHA-256(label ‖ key). Safe to log. */
  id: string;
  /** The base64 key as configured. */
  raw: string;
}

export interface Keyring {
  /** Wraps new data keys. */
  current: MasterKey;
  /** Every configured key, current first: these can unwrap. */
  all: MasterKey[];
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

async function fingerprint(raw: string): Promise<string> {
  const key = decodeKey(raw);
  const input = new Uint8Array(ID_LABEL.byteLength + key.byteLength);
  input.set(ID_LABEL, 0);
  input.set(key, ID_LABEL.byteLength);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)).subarray(0, ID_SIZE));
}

/** Whether encryption is on. Every decision about encrypting must use this, so they agree. */
export const encryptionOn = (env: Pick<KiwiEnv, "ENCRYPTION_KEY">) => !!env.ENCRYPTION_KEY?.trim();

let ringCache: { spec: string; ring: Promise<Keyring> } | null = null;

/** The configured master keys, or null when encryption is off. */
export function keyring(env: Pick<KiwiEnv, "ENCRYPTION_KEY" | "ENCRYPTION_KEYS_PREVIOUS">): Promise<Keyring> | null {
  if (!encryptionOn(env)) return null;
  const current = env.ENCRYPTION_KEY!.trim();
  const previous = (env.ENCRYPTION_KEYS_PREVIOUS ?? "").split(/[\s,]+/).filter(Boolean);
  const spec = [current, ...previous].join(",");
  if (ringCache?.spec !== spec) {
    const ring = (async () => {
      const all: MasterKey[] = [];
      for (const raw of [current, ...previous]) {
        const id = await fingerprint(raw);
        if (!all.some((k) => k.id === id)) all.push({ id, raw });
      }
      return { current: all[0], all };
    })();
    ringCache = { spec, ring };
    ring.catch(() => {
      if (ringCache?.ring === ring) ringCache = null;
    });
  }
  return ringCache.ring;
}

export const newDek = (): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(32));

export function dekAad(key: string, versionId: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(AAD_LABEL + JSON.stringify([key, versionId]));
}

/** Id of the master key that wrapped this DEK. */
export const wrappedKeyId = (wrapped: Uint8Array) => hex(wrapped.subarray(0, ID_SIZE));

export async function wrapDek(ring: Keyring, dek: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_SIZE));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, await importKey(ring.current.raw), dek),
  );
  const out = new Uint8Array(ID_SIZE + NONCE_SIZE + ct.byteLength);
  out.set(Uint8Array.from(ring.current.id.match(/../g)!, (h) => parseInt(h, 16)), 0);
  out.set(nonce, ID_SIZE);
  out.set(ct, ID_SIZE + NONCE_SIZE);
  return out;
}

export async function unwrapDek(ring: Keyring, wrapped: Uint8Array<ArrayBuffer>, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (wrapped.byteLength !== WRAPPED_SIZE) throw new Error("wrapped data key has the wrong length");
  const id = wrappedKeyId(wrapped);
  const master = ring.all.find((k) => k.id === id);
  if (!master) {
    throw new Error(
      `this version's data key was wrapped by master key ${id}, which is not configured: add it to ENCRYPTION_KEYS_PREVIOUS`,
    );
  }
  const nonce = wrapped.subarray(ID_SIZE, ID_SIZE + NONCE_SIZE);
  const ct = wrapped.subarray(ID_SIZE + NONCE_SIZE);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, await importKey(master.raw), ct),
  );
}
