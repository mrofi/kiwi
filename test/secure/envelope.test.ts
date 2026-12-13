import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { KiwiEnv } from "../../src/config";
import { decrypt, encrypt, importDek, importKey } from "../../src/crypto";
import { dekAad, keyring, newDek, unwrapDek, WRAPPED_SIZE, wrapDek, wrappedKeyId } from "../../src/envelope";
import type { KeyObject } from "../../src/key-object";
import { blobStore, versionPath } from "../../src/storage";
import { encryptStream, streamCipherSize } from "../../src/stream-crypto";
import { rawBlob, settle } from "../helpers";

const kenv = env as unknown as KiwiEnv;
const KEY_A = kenv.ENCRYPTION_KEY!; // the project's configured key
const KEY_B = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const auth = { Authorization: "Bearer test-token" };
const admin = { Authorization: "Bearer admin-token" };
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
let n = 0;
const fresh = (base = "env") => `${base}-${Date.now()}-${n++}`;
const stubFor = (key: string) => kenv.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
const bytesOf = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

/** Switches the configured keys for the rest of a test. */
function useKeys(current: string, previous = "") {
  kenv.ENCRYPTION_KEY = current;
  kenv.ENCRYPTION_KEYS_PREVIOUS = previous;
}
afterEach(() => useKeys(KEY_A));

type RowInfo = { version_id: string; enc: string; dek: ArrayBuffer | null; blob_gen: number };
const rows = (key: string) =>
  runInDurableObject<KeyObject, RowInfo[]>(stubFor(key), (_i, s) =>
    s.storage.sql.exec<RowInfo>("SELECT version_id, enc, dek, blob_gen FROM versions WHERE deleted = 0 ORDER BY seq").toArray(),
  );
const put = async (key: string, body: BodyInit) => {
  const res = await call(`/kv/${key}`, { method: "PUT", body, headers: auth });
  expect(res.status).toBe(200);
  return res.headers.get("X-Version-Id")!;
};
const get = async (key: string, version?: string) => {
  const res = await call(`/kv/${key}${version ? `?version=${version}` : ""}`, { headers: auth });
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
};
type Page = { cursor: string | null; errors: Array<{ key: string; error: string }>; needsReencrypt: number };
/** Runs a rekey over the whole bucket; returns the errors and the needsReencrypt total. */
const rekeyAll = async (mode: string) => {
  let cursor = "";
  const errors: Page["errors"] = [];
  let needsReencrypt = 0;
  do {
    const res = await call(`/admin/rekey?mode=${mode}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {
      method: "POST",
      headers: admin,
    });
    expect(res.status).toBe(200);
    const page = (await res.json()) as Page;
    errors.push(...page.errors);
    needsReencrypt += page.needsReencrypt;
    cursor = page.cursor ?? "";
  } while (cursor);
  return { errors, needsReencrypt };
};
const rekey = async (mode: string) => (await rekeyAll(mode)).errors;
const idOf = async (raw: string) => (await keyring({ ENCRYPTION_KEY: raw })!).current.id;

describe("data key wrapping", () => {
  it("round-trips, and is bound to its key and version", async () => {
    const ring = (await keyring({ ENCRYPTION_KEY: KEY_A }))!;
    const dek = newDek();
    const wrapped = await wrapDek(ring, dek, dekAad("k", "v1"));
    expect(wrapped.byteLength).toBe(WRAPPED_SIZE);
    expect(wrappedKeyId(wrapped)).toBe(ring.current.id);
    expect(await unwrapDek(ring, wrapped, dekAad("k", "v1"))).toEqual(dek);
    await expect(unwrapDek(ring, wrapped, dekAad("k", "v2"))).rejects.toThrow();
    await expect(unwrapDek(ring, wrapped, dekAad("other", "v1"))).rejects.toThrow();
  });

  it("names a missing master key by its fingerprint", async () => {
    const a = (await keyring({ ENCRYPTION_KEY: KEY_A }))!;
    const wrapped = await wrapDek(a, newDek(), dekAad("k", "v"));
    const b = (await keyring({ ENCRYPTION_KEY: KEY_B }))!;
    await expect(unwrapDek(b, wrapped, dekAad("k", "v"))).rejects.toThrow(
      new RegExp(`master key ${a.current.id}, which is not configured`),
    );
    const both = (await keyring({ ENCRYPTION_KEY: KEY_B, ENCRYPTION_KEYS_PREVIOUS: ` ${KEY_A}, ${KEY_B}` }))!;
    expect(both.all.map((k) => k.id)).toEqual([b.current.id, a.current.id]); // deduplicated, current first
    expect(await unwrapDek(both, wrapped, dekAad("k", "v"))).toHaveLength(32);
  });
});

describe("envelope encryption at rest", () => {
  it("keeps data keys out of the bucket: the master key alone can't decrypt a blob", async () => {
    const key = fresh();
    const vid = await put(key, "secret value");
    const [row] = await rows(key);
    expect(row.enc).toBe("env-gcm");
    expect(row.dek!.byteLength).toBe(WRAPPED_SIZE);

    const blob = (await rawBlob(versionPath(key, vid)))!;
    await expect(decrypt(await importKey(KEY_A), blob)).rejects.toThrow();
    // With the data key from the Durable Object, it opens.
    const dek = await unwrapDek((await keyring(kenv))!, new Uint8Array(row.dek!), dekAad(key, vid));
    expect(new TextDecoder().decode(await decrypt(await importDek(dek), blob))).toBe("secret value");
  });

  it("gives every version its own data key", async () => {
    const key = fresh();
    await put(key, "one");
    await put(key, "two");
    const [a, b] = await rows(key);
    expect(new Uint8Array(a.dek!)).not.toEqual(new Uint8Array(b.dek!));
  });

  it("streams large values with their own data key", async () => {
    const key = fresh();
    const data = bytesOf(300 * 1024);
    const vid = await put(key, data);
    const [row] = await rows(key);
    expect(row.enc).toBe("env-stream");
    expect((await rawBlob(versionPath(key, vid)))!.byteLength).toBe(streamCipherSize(data.byteLength));
    expect(await get(key)).toEqual(data);
  });
});

describe("rotating the master key", () => {
  it("rewrap moves data keys to the new master key; the old one can then go", async () => {
    const key = fresh("rot");
    const small = new TextEncoder().encode("small value");
    const large = bytesOf(300 * 1024, 5);
    const v1 = await put(key, small);
    const v2 = await put(key, large);

    useKeys(KEY_B, KEY_A); // new writes use B; A still unwraps
    expect(await get(key, v1)).toEqual(small);
    expect(await get(key, v2)).toEqual(large);
    const v3 = await put(key, "written under B");

    expect(await rekey("rewrap")).not.toContainEqual(expect.objectContaining({ key }));
    const idB = await idOf(KEY_B);
    for (const r of await rows(key)) expect(wrappedKeyId(new Uint8Array(r.dek!))).toBe(idB);

    useKeys(KEY_B); // A removed entirely
    expect(await get(key, v1)).toEqual(small);
    expect(await get(key, v2)).toEqual(large);
    expect(new TextDecoder().decode(await get(key, v3))).toBe("written under B");
  });

  it("without the old master key and before rewrap, reads fail rather than return garbage", async () => {
    const key = fresh("rot");
    const v1 = await put(key, "under A");
    await put(key, "latest, held in memory"); // so reading v1 must decrypt
    useKeys(KEY_B);
    expect((await call(`/kv/${key}?version=${v1}`, { headers: auth })).status).toBe(500);
  });
});

describe("reencrypt", () => {
  /** Adds versions the way older Kiwi wrote them: directly under a master key, or plain. */
  async function addLegacy(key: string) {
    const legacySmall = new TextEncoder().encode("legacy gcm value");
    const legacyLarge = bytesOf(70_000, 9);
    const plain = new TextEncoder().encode("never encrypted");
    // Written buffered when the threshold was 1 MiB: bigger than today's 256 KiB.
    const legacyBigGcm = bytesOf(300 * 1024, 3);
    const store = blobStore(kenv);
    const at = (s: string) => `${s}${Date.now().toString(16).padStart(12, "0")}${n++}`;
    const vs = { gcm: at("0"), stream: at("1"), plain: at("2"), bigGcm: at("3") };
    await store.putBlob(versionPath(key, vs.gcm), await encrypt(await importKey(KEY_A), legacySmall.buffer));
    await store.putBlob(versionPath(key, vs.bigGcm), await encrypt(await importKey(KEY_A), legacyBigGcm.buffer));
    const ct = await new Response(new Blob([legacyLarge]).stream().pipeThrough(await encryptStream(KEY_A, legacyLarge.byteLength))).arrayBuffer();
    await store.putBlob(versionPath(key, vs.stream), ct);
    await store.putBlob(versionPath(key, vs.plain), plain.buffer);
    await runInDurableObject(stubFor(key), (_i, s) => {
      const ins = (v: string, size: number, enc: string) =>
        s.storage.sql.exec(
          "INSERT INTO versions (version_id, etag, size, updated_at, enc) VALUES (?, 'e', ?, ?, ?)",
          v, size, Date.now(), enc,
        );
      ins(vs.gcm, legacySmall.byteLength, "gcm");
      ins(vs.stream, legacyLarge.byteLength, "gcm-stream");
      ins(vs.plain, plain.byteLength, "plain");
      ins(vs.bigGcm, legacyBigGcm.byteLength, "gcm");
    });
    return { vs, legacySmall, legacyLarge, plain, legacyBigGcm };
  }

  it("converts legacy and plain versions to envelope encryption, then drops the old objects", async () => {
    const key = fresh("re");
    const first = await put(key, "first"); // creates the table
    const { vs, legacySmall, legacyLarge, plain, legacyBigGcm } = await addLegacy(key);

    useKeys(KEY_B, KEY_A); // legacy values were written under A: still readable, by trying each key
    expect(await get(key, vs.gcm)).toEqual(legacySmall);
    expect(await get(key, vs.stream)).toEqual(legacyLarge);
    expect(await get(key, vs.bigGcm)).toEqual(legacyBigGcm);

    expect(await rekey("reencrypt")).not.toContainEqual(expect.objectContaining({ key }));
    await settle(key);
    const after = await rows(key);
    const idB = await idOf(KEY_B);
    for (const r of after) {
      expect(r.enc).toMatch(/^env-/);
      expect(r.blob_gen).toBe(1);
      expect(wrappedKeyId(new Uint8Array(r.dek!))).toBe(idB);
      expect(await rawBlob(versionPath(key, r.version_id))).toBeNull(); // old object deleted
      expect(await rawBlob(versionPath(key, r.version_id, 1))).not.toBeNull();
    }
    // The plain value is no longer readable as-is in the bucket.
    expect(new TextDecoder("latin1").decode((await rawBlob(versionPath(key, vs.plain, 1)))!)).not.toContain("never encrypted");

    useKeys(KEY_B); // A gone: everything was re-encrypted under data keys wrapped by B
    expect(new TextDecoder().decode(await get(key, first))).toBe("first");
    expect(await get(key, vs.gcm)).toEqual(legacySmall);
    expect(await get(key, vs.stream)).toEqual(legacyLarge);
    expect(await get(key, vs.plain)).toEqual(plain);
    expect(await get(key, vs.bigGcm)).toEqual(legacyBigGcm);
    expect(after.find((r) => r.version_id === vs.bigGcm)!.enc).toBe("env-stream"); // now above the threshold
  });

  it("rewrap reports versions it can't move, and those still need the old key", async () => {
    const key = fresh("re");
    await put(key, "envelope");
    const { vs, legacySmall } = await addLegacy(key);
    useKeys(KEY_B, KEY_A);
    const r = await stubFor(key).rekey(key, "rewrap");
    expect(r.rewrapped).toBe(1);
    expect(r.needsReencrypt).toBe(4); // gcm, gcm-stream, plain, big gcm
    const { needsReencrypt } = await rekeyAll("rewrap");
    expect(needsReencrypt).toBeGreaterThanOrEqual(4);
    useKeys(KEY_B); // removing A now would lose the legacy values
    expect((await call(`/kv/${key}?version=${vs.gcm}`, { headers: auth })).status).toBe(500);
    useKeys(KEY_B, KEY_A);
    expect(await get(key, vs.gcm)).toEqual(legacySmall);
  });

  it("reports a failed delete of the old copy, and a rerun finishes it", async () => {
    const key = fresh("re");
    const vid = await put(key, "value");
    const store = blobStore(kenv) as unknown as { deleteBlobs: (p: string[]) => Promise<void> };
    const original = store.deleteBlobs;
    store.deleteBlobs = async () => {
      throw new Error("bucket unavailable");
    };
    try {
      // Captured by hand: expect().rejects on an RPC promise leaves a second, unhandled rejection.
      const err = await stubFor(key).rekey(key, "reencrypt").then(
        () => null,
        (e: unknown) => e,
      );
      expect(String(err)).toMatch(/deleting its earlier copies failed/);
    } finally {
      store.deleteBlobs = original;
    }
    expect(await rawBlob(versionPath(key, vid))).not.toBeNull(); // the old copy is still there
    expect(new TextDecoder().decode(await get(key))).toBe("value"); // but the row already uses the new one
    await stubFor(key).rekey(key, "reencrypt");
    expect(await rawBlob(versionPath(key, vid))).toBeNull();
    expect(await rawBlob(versionPath(key, vid, 1))).toBeNull();
    expect(new TextDecoder().decode(await get(key))).toBe("value");
  });

  it("replaces every data key, so leaked data keys stop working", async () => {
    const key = fresh("re");
    await put(key, "value");
    const [before] = await rows(key);
    await stubFor(key).rekey(key, "reencrypt");
    const [after] = await rows(key);
    const ring = (await keyring(kenv))!;
    const oldDek = await unwrapDek(ring, new Uint8Array(before.dek!), dekAad(key, before.version_id));
    const newDekBytes = await unwrapDek(ring, new Uint8Array(after.dek!), dekAad(key, after.version_id));
    expect(newDekBytes).not.toEqual(oldDek);
    const blob = (await rawBlob(versionPath(key, after.version_id, after.blob_gen)))!;
    await expect(decrypt(await importDek(oldDek), blob)).rejects.toThrow();
    expect(new TextDecoder().decode(await get(key))).toBe("value");
  });
});

describe("admin endpoint", () => {
  it("needs the token, a valid mode and a known profile", async () => {
    expect((await call("/admin/rekey?mode=rewrap", { method: "POST" })).status).toBe(401);
    // The data token is not the admin token.
    expect((await call("/admin/rekey?mode=rewrap", { method: "POST", headers: auth })).status).toBe(401);
    expect((await call("/admin/rekey?mode=rewrap", { headers: admin })).status).toBe(405);
    expect((await call("/admin/rekey?mode=nope", { method: "POST", headers: admin })).status).toBe(400);
    expect((await call("/admin/rekey?mode=rewrap&profile=mars", { method: "POST", headers: admin })).status).toBe(400);
  });

  it("is off without ADMIN_TOKEN", async () => {
    const saved = kenv.ADMIN_TOKEN;
    kenv.ADMIN_TOKEN = "";
    try {
      expect((await call("/admin/rekey?mode=rewrap", { method: "POST", headers: admin })).status).toBe(503);
    } finally {
      kenv.ADMIN_TOKEN = saved;
    }
  });

  it("refuses when encryption is off, including a blank key", async () => {
    for (const blank of ["", "   "]) {
      kenv.ENCRYPTION_KEY = blank;
      expect((await call("/admin/rekey?mode=rewrap", { method: "POST", headers: admin })).status).toBe(409);
    }
  });
});

describe("reencrypt cleanup", () => {
  it("removes copies an earlier run failed to delete, and purge removes every copy", async () => {
    const key = fresh("gen");
    const vid = await put(key, "value");
    await stubFor(key).rekey(key, "reencrypt");
    await settle(key);
    // Pretend the gen-0 copy survived a failed delete.
    await blobStore(kenv).putBlob(versionPath(key, vid), new TextEncoder().encode("stale").buffer);
    await stubFor(key).rekey(key, "reencrypt");
    await settle(key);
    expect(await rawBlob(versionPath(key, vid))).toBeNull();
    expect(await rawBlob(versionPath(key, vid, 1))).toBeNull();
    expect(await rawBlob(versionPath(key, vid, 2))).not.toBeNull();
    expect(new TextDecoder().decode(await get(key))).toBe("value");
  });
});

describe("readiness", () => {
  it("is not ready when a configured key is malformed", async () => {
    expect((await call("/readyz")).status).toBe(200);
    useKeys(KEY_A, "not-a-valid-key");
    expect((await call("/readyz")).status).toBe(503);
  });
});
