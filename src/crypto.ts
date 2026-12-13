/**
 * AES-256-GCM at-rest encryption. The stored layout is nonce(12) || ciphertext||tag,
 * the same layout the Go kv-store's EncryptedS3Store writes.
 */
const NONCE_SIZE = 12;

const keyCache = new Map<string, Promise<CryptoKey>>();

/** Decodes a base64 master key, checking it is 32 bytes. */
export function decodeKey(rawBase64: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(atob(rawBase64.trim()), (c) => c.charCodeAt(0));
  if (bytes.byteLength !== 32) {
    throw new Error("encryption keys must decode to exactly 32 bytes (AES-256)");
  }
  return bytes;
}

/** Imports a base64 master key for AES-GCM; cached, since a key ring holds a few. */
export function importKey(rawBase64: string): Promise<CryptoKey> {
  let key = keyCache.get(rawBase64);
  if (!key) {
    key = crypto.subtle.importKey("raw", decodeKey(rawBase64), "AES-GCM", false, ["encrypt", "decrypt"]);
    keyCache.set(rawBase64, key);
  }
  return key;
}

/** Imports a raw 32-byte data key. Not cached: each version has its own. */
export const importDek = (dek: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", dek, "AES-GCM", false, ["encrypt", "decrypt"]);

export async function encrypt(key: CryptoKey, plaintext: ArrayBuffer): Promise<ArrayBuffer> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_SIZE));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext));
  const out = new Uint8Array(NONCE_SIZE + ct.byteLength);
  out.set(nonce, 0);
  out.set(ct, NONCE_SIZE);
  return out.buffer;
}

export async function decrypt(key: CryptoKey, stored: ArrayBuffer): Promise<ArrayBuffer> {
  if (stored.byteLength < NONCE_SIZE) throw new Error("ciphertext too short");
  const nonce = new Uint8Array(stored, 0, NONCE_SIZE);
  const ct = new Uint8Array(stored, NONCE_SIZE);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct);
}
