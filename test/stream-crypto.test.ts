import { describe, expect, it } from "vitest";
import {
  decryptStream,
  encryptStream,
  HEADER_SIZE,
  streamCipherSize,
  TAG_SIZE,
} from "../src/stream-crypto";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const OTHER_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const CHUNK = 1024; // small chunks so tests cover many of them

/** Feeds `data` in pieces of `piece` bytes, so chunk boundaries never line up with input boundaries. */
function source(data: Uint8Array, piece = 333): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream({
    pull(c) {
      if (off >= data.byteLength) return c.close();
      c.enqueue(data.slice(off, off + piece));
      off += piece;
    },
  });
}

async function collect(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const p of s) parts.push(p);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

const plaintext = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);

async function seal(data: Uint8Array, size = data.byteLength) {
  return collect(source(data).pipeThrough(await encryptStream(KEY, size, CHUNK)));
}
const open = (ct: Uint8Array, size: number, key = KEY) => collect(source(ct, 500).pipeThrough(decryptStream(key, size)));

describe("stream encryption", () => {
  for (const n of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 5 * CHUNK + 17]) {
    it(`round-trips ${n} bytes with the predicted size`, async () => {
      const data = plaintext(n);
      const ct = await seal(data);
      expect(ct.byteLength).toBe(streamCipherSize(n, CHUNK));
      expect(await open(ct, n)).toEqual(data);
    });
  }

  it("never contains the plaintext", async () => {
    const data = new TextEncoder().encode("a very recognisable secret ".repeat(200));
    const ct = new TextDecoder("latin1").decode(await seal(data));
    expect(ct).not.toContain("recognisable");
  });

  it("errors when the input is longer or shorter than declared", async () => {
    await expect(seal(plaintext(100), 99)).rejects.toThrow(/longer/);
    await expect(seal(plaintext(100), 101)).rejects.toThrow(/shorter/);
  });
});

describe("stream decryption rejects tampering", () => {
  const n = 4 * CHUNK + 100; // 5 chunks
  const chunkLen = CHUNK + TAG_SIZE;
  const chunkAt = (i: number) => HEADER_SIZE + i * chunkLen;

  it("wrong key", async () => {
    await expect(open(await seal(plaintext(n)), n, OTHER_KEY)).rejects.toThrow();
  });

  it("a flipped ciphertext bit", async () => {
    const ct = await seal(plaintext(n));
    ct[chunkAt(2) + 10] ^= 1;
    await expect(open(ct, n)).rejects.toThrow();
  });

  it("a modified header", async () => {
    const ct = await seal(plaintext(n));
    ct[25] ^= 1; // inside the nonce prefix
    await expect(open(ct, n)).rejects.toThrow();
  });

  it("two chunks swapped", async () => {
    const ct = await seal(plaintext(n));
    const a = ct.slice(chunkAt(1), chunkAt(2));
    const b = ct.slice(chunkAt(2), chunkAt(3));
    ct.set(b, chunkAt(1));
    ct.set(a, chunkAt(2));
    await expect(open(ct, n)).rejects.toThrow();
  });

  it("a chunk dropped (size still claimed in full)", async () => {
    const ct = await seal(plaintext(n));
    const dropped = new Uint8Array([...ct.slice(0, chunkAt(1)), ...ct.slice(chunkAt(2))]);
    await expect(open(dropped, n)).rejects.toThrow();
  });

  it("truncation at a chunk boundary, even with a matching smaller size", async () => {
    const ct = await seal(plaintext(n));
    const cut = ct.slice(0, chunkAt(3)); // 3 full chunks, none marked last
    await expect(open(cut, n)).rejects.toThrow();
    await expect(open(cut, 3 * CHUNK)).rejects.toThrow();
  });

  it("extra bytes after the final chunk", async () => {
    const ct = await seal(plaintext(n));
    await expect(open(new Uint8Array([...ct, 1, 2, 3]), n)).rejects.toThrow();
  });
});

describe("maxPlainForCipher", () => {
  it("returns the largest plaintext whose ciphertext fits", async () => {
    const { maxPlainForCipher } = await import("../src/stream-crypto");
    for (const limit of [100 * 1024 * 1024, 5_000_000, 65_536 + 44, 1000]) {
      const n = maxPlainForCipher(limit);
      expect(streamCipherSize(n)).toBeLessThanOrEqual(limit);
      expect(streamCipherSize(n + 1)).toBeGreaterThan(limit);
    }
    expect(maxPlainForCipher(100 * 1024 * 1024)).toBe(104_831_972);
  });
});

describe("stream decryption with any input piece size", () => {
  const n = 4 * CHUNK + 100;
  const unit = CHUNK + TAG_SIZE;
  // Single bytes, exact header and chunk sizes, one over, several chunks, and the whole object at once.
  const pieces = [1, 7, HEADER_SIZE, HEADER_SIZE + 1, unit, unit + 1, 3 * unit + 5, 1 << 20];
  const openIn = (ct: Uint8Array, piece: number, size = n) => collect(source(ct, piece).pipeThrough(decryptStream(KEY, size)));

  for (const piece of pieces) {
    it(`pieces of ${piece} bytes: round-trips, and rejects tampering, truncation and extra data`, async () => {
      const data = plaintext(n);
      const ct = await seal(data);
      expect(await openIn(ct, piece)).toEqual(data);

      const flipped = ct.slice();
      flipped[HEADER_SIZE + 2 * unit + 3] ^= 1;
      await expect(openIn(flipped, piece)).rejects.toThrow();
      await expect(openIn(ct.slice(0, ct.byteLength - 1), piece)).rejects.toThrow(/truncated/);
      await expect(openIn(ct.slice(0, HEADER_SIZE + 2 * unit), piece)).rejects.toThrow(/truncated/);
      await expect(openIn(new Uint8Array([...ct, 0]), piece)).rejects.toThrow(/after its final chunk/);
    });
  }

  it("an empty value, in one piece", async () => {
    const ct = await seal(new Uint8Array(0));
    expect((await openIn(ct, 1 << 20, 0)).byteLength).toBe(0);
  });
});
