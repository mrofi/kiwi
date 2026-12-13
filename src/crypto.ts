/**
 * AES-256-GCM at-rest encryption. The stored layout is nonce(12) || ciphertext||tag,
 * the same layout the Go kv-store's EncryptedS3Store writes.
 */
const NONCE_SIZE = 12;

let cached: { raw: string; key: Promise<CryptoKey> } | null = null;

export function importKey(rawBase64: string): Promise<CryptoKey> {
  if (cached?.raw === rawBase64) return cached.key;
  const bytes = Uint8Array.from(atob(rawBase64.trim()), (c) => c.charCodeAt(0));
  if (bytes.byteLength !== 32) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes (AES-256)");
  }
  const key = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  cached = { raw: rawBase64, key };
  return key;
}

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
