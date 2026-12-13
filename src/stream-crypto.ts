/**
 * Chunked AES-256-GCM for values that are streamed rather than buffered.
 *
 * The single-shot format in crypto.ts needs the whole value in memory (its
 * one tag covers every byte), so streamed values use this one, in the style
 * of Tink's streaming AEAD and age's STREAM construction:
 *
 *   header  = version(1) ‖ chunkSize(4, BE) ‖ salt(16) ‖ noncePrefix(7)   (28 bytes)
 *   chunk i = AES-GCM(objectKey, nonce = noncePrefix ‖ i(4, BE) ‖ last(1),
 *                     plaintext[i·chunkSize … +chunkSize], aad = header)
 *
 * - objectKey = HKDF-SHA256(ENCRYPTION_KEY, salt, "kiwi stream v1"): every
 *   object gets its own key, so nonces can never repeat across objects.
 * - The counter in the nonce stops chunks being reordered or dropped; the
 *   last-chunk flag stops the value being cut short at a chunk boundary.
 * - The header is the AAD of every chunk, so it cannot be altered either.
 *
 * The ciphertext length is known from the plaintext length up front
 * (streamCipherSize), which is what S3 and R2 need to accept a stream.
 */

import { decodeKey } from "./crypto";

export const STREAM_FORMAT_VERSION = 1;
export const HEADER_SIZE = 1 + 4 + 16 + 7;
export const TAG_SIZE = 16;
export const DEFAULT_CHUNK_SIZE = 64 * 1024;
const MIN_CHUNK = 1024;
const MAX_CHUNK = 16 * 1024 * 1024;
const INFO = new TextEncoder().encode("kiwi stream v1");

export const chunkCount = (size: number, chunkSize: number) => Math.max(1, Math.ceil(size / chunkSize));

/** Stored (encrypted) size of a plaintext of `size` bytes. */
export const streamCipherSize = (size: number, chunkSize = DEFAULT_CHUNK_SIZE) =>
  HEADER_SIZE + size + TAG_SIZE * chunkCount(size, chunkSize);

/** Largest plaintext whose ciphertext fits in `limit` stored bytes. */
export function maxPlainForCipher(limit: number, chunkSize = DEFAULT_CHUNK_SIZE): number {
  let n = Math.max(0, limit - HEADER_SIZE - TAG_SIZE * chunkCount(limit, chunkSize));
  while (n > 0 && streamCipherSize(n + 1, chunkSize) <= limit) n++;
  while (n > 0 && streamCipherSize(n, chunkSize) > limit) n--;
  return n;
}

/**
 * Key material for a stream: a base64 master key (legacy values, written
 * before envelope encryption) or a version's raw 32-byte data key.
 */
export type StreamKey = string | Uint8Array<ArrayBuffer>;

const hkdfCache = new Map<string, Promise<CryptoKey>>();

function baseKey(k: StreamKey): Promise<CryptoKey> {
  if (typeof k !== "string") {
    if (k.byteLength !== 32) throw new Error("stream keys must be 32 bytes");
    return crypto.subtle.importKey("raw", k, "HKDF", false, ["deriveKey"]);
  }
  let key = hkdfCache.get(k);
  if (!key) {
    key = crypto.subtle.importKey("raw", decodeKey(k), "HKDF", false, ["deriveKey"]);
    hkdfCache.set(k, key);
  }
  return key;
}

async function objectKey(k: StreamKey, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: INFO },
    await baseKey(k),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function nonce(prefix: Uint8Array, index: number, last: boolean): Uint8Array {
  const n = new Uint8Array(12);
  n.set(prefix, 0);
  new DataView(n.buffer).setUint32(7, index);
  n[11] = last ? 1 : 0;
  return n;
}

/**
 * Encrypts a plaintext stream of exactly `size` bytes. Errors if the input
 * turns out longer or shorter than `size`.
 */
export async function encryptStream(
  rawKey: StreamKey,
  size: number,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<TransformStream<Uint8Array, Uint8Array>> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prefix = crypto.getRandomValues(new Uint8Array(7));
  const header = new Uint8Array(HEADER_SIZE);
  header[0] = STREAM_FORMAT_VERSION;
  new DataView(header.buffer).setUint32(1, chunkSize);
  header.set(salt, 5);
  header.set(prefix, 21);
  const key = await objectKey(rawKey, salt);

  const pending = new Uint8Array(chunkSize);
  let fill = 0;
  let seen = 0;
  let index = 0;
  let headerSent = false;

  const emit = async (ctrl: TransformStreamDefaultController<Uint8Array>, plain: Uint8Array, last: boolean) => {
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce(prefix, index, last), additionalData: header },
      key,
      plain,
    );
    ctrl.enqueue(new Uint8Array(ct));
    index++;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(input, ctrl) {
      if (!headerSent) {
        ctrl.enqueue(header);
        headerSent = true;
      }
      let off = 0;
      while (off < input.byteLength) {
        const take = Math.min(chunkSize - fill, input.byteLength - off);
        pending.set(input.subarray(off, off + take), fill);
        fill += take;
        off += take;
        seen += take;
        if (seen > size) throw new Error("stream is longer than its declared size");
        if (fill === chunkSize) {
          await emit(ctrl, pending.subarray(0, fill), seen === size); // awaited before refill
          fill = 0;
        }
      }
    },
    async flush(ctrl) {
      if (!headerSent) ctrl.enqueue(header);
      if (seen !== size) throw new Error("stream is shorter than its declared size");
      // A final partial chunk, or the single empty chunk of a zero-length value.
      if (fill > 0 || index === 0) await emit(ctrl, pending.subarray(0, fill), true);
    },
  });
}

/**
 * Decrypts a stream written by encryptStream for a plaintext of `size` bytes.
 *
 * `keys` may hold several candidates (legacy values were encrypted with
 * whichever master key was current then): the first chunk is tried with
 * each, and the one that authenticates decrypts the rest.
 *
 * Each byte is copied at most once: a chunk that arrives whole inside one
 * input piece is decrypted straight from it, and only a chunk split across
 * pieces is assembled, in one reused buffer.
 */
export function decryptStream(keys: StreamKey | StreamKey[], size: number): TransformStream<Uint8Array, Uint8Array> {
  const candidates = Array.isArray(keys) ? keys : [keys];
  if (candidates.length === 0) throw new Error("no decryption key");
  let header: Uint8Array<ArrayBuffer> | null = null;
  let key: CryptoKey | null = null;
  let tryKeys: CryptoKey[] = [];
  let prefix: Uint8Array;
  let chunkSize = 0;
  let total = 0;
  let index = 0;
  let pending = new Uint8Array(HEADER_SIZE); // assembles the header, then split chunks
  let fill = 0;

  /** Bytes of the next unit: the header, then each chunk with its tag. */
  const want = () =>
    !header ? HEADER_SIZE : (index === total - 1 ? size - (total - 1) * chunkSize : chunkSize) + TAG_SIZE;

  const consume = async (unit: Uint8Array, ctrl: TransformStreamDefaultController<Uint8Array>) => {
    if (!header) {
      header = unit.slice(); // `unit` may be the reused buffer
      if (header[0] !== STREAM_FORMAT_VERSION) throw new Error(`unknown stream format version ${header[0]}`);
      chunkSize = new DataView(header.buffer).getUint32(1);
      if (chunkSize < MIN_CHUNK || chunkSize > MAX_CHUNK) throw new Error("invalid stream chunk size");
      prefix = header.slice(21, 28);
      const salt = header.slice(5, 21);
      tryKeys = await Promise.all(candidates.map((k) => objectKey(k, salt)));
      if (tryKeys.length === 1) key = tryKeys[0];
      total = chunkCount(size, chunkSize);
      pending = new Uint8Array(chunkSize + TAG_SIZE);
      return;
    }
    const params = { name: "AES-GCM", iv: nonce(prefix, index, index === total - 1), additionalData: header };
    let plain: ArrayBuffer | null = null;
    if (key) {
      plain = await crypto.subtle.decrypt(params, key, unit);
    } else {
      // First chunk, several candidate keys: keep the one that authenticates.
      let lastErr: unknown;
      for (const k of tryKeys) {
        try {
          plain = await crypto.subtle.decrypt(params, k, unit);
          key = k;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!key) throw lastErr;
    }
    ctrl.enqueue(new Uint8Array(plain!));
    index++;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(input, ctrl) {
      let off = 0;
      while (off < input.byteLength) {
        if (header && index === total) throw new Error("stream has data after its final chunk");
        const need = want();
        if (fill === 0 && input.byteLength - off >= need) {
          await consume(input.subarray(off, off + need), ctrl); // whole unit in this piece: no copy
          off += need;
          continue;
        }
        const take = Math.min(need - fill, input.byteLength - off);
        pending.set(input.subarray(off, off + take), fill);
        fill += take;
        off += take;
        if (fill === need) {
          fill = 0;
          // Awaited before `pending` is written again, so it is never reused while in use.
          await consume(pending.subarray(0, need), ctrl);
        }
      }
    },
    async flush() {
      if (!header || index !== total || fill !== 0) throw new Error("stream is truncated");
    },
  });
}
