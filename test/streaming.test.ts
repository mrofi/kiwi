import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rawBlob } from "./helpers";

const MiB = 1024 * 1024;
let n = 0;
const fresh = () => `stream-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const pattern = (size: number, seed = 1) => {
  const a = new Uint8Array(size);
  for (let i = 0; i < size; i++) a[i] = (i * 131 + seed) & 0xff;
  return a;
};
const equal = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

describe("streaming large values (STREAM_THRESHOLD = 256 KiB)", () => {
  it("streams a 3 MiB value in and out, with Content-Length", async () => {
    const key = fresh();
    const data = pattern(3 * MiB);
    const res = await call(`/kv/${key}`, { method: "PUT", body: data, headers: { "Content-Type": "application/octet-stream" } });
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;
    expect((await rawBlob(`ver/${key}/${vid}`))!.byteLength).toBe(data.byteLength);

    const got = await call(`/kv/${key}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Length")).toBe(String(data.byteLength));
    expect(got.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(equal(new Uint8Array(await got.arrayBuffer()), data)).toBe(true);
  });

  it("goes past the 32 MiB RPC cap that limits buffered values", async () => {
    const key = fresh();
    const data = pattern(40 * MiB, 3);
    expect((await call(`/kv/${key}`, { method: "PUT", body: data })).status).toBe(200);
    const got = new Uint8Array(await (await call(`/kv/${key}`)).arrayBuffer());
    expect(equal(got, data)).toBe(true);
  }, 60_000);

  it("asks for Content-Length (411) when a large body is sent without one", async () => {
    const data = pattern(2 * MiB);
    const body = new ReadableStream({
      start(c) {
        c.enqueue(data);
        c.close();
      },
    });
    const res = await call(`/kv/${fresh()}`, { method: "PUT", body });
    expect(res.status).toBe(411);
  });

  it("small bodies without Content-Length still work (buffered)", async () => {
    const key = fresh();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunked but small"));
        c.close();
      },
    });
    expect((await call(`/kv/${key}`, { method: "PUT", body })).status).toBe(200);
    expect(await (await call(`/kv/${key}`)).text()).toBe("chunked but small");
  });

  it("honours If-Match on streamed writes", async () => {
    const key = fresh();
    const v1 = (await call(`/kv/${key}`, { method: "PUT", body: "small" })).headers.get("X-Version-Id")!;
    await call(`/kv/${key}`, { method: "PUT", body: "newer" });
    const stale = await call(`/kv/${key}`, { method: "PUT", body: pattern(2 * MiB), headers: { "If-Match": v1 } });
    expect(stale.status).toBe(412);
    expect(await (await call(`/kv/${key}`)).text()).toBe("newer");
  });

  it("a streamed write replaces a cached small value", async () => {
    const key = fresh();
    await call(`/kv/${key}`, { method: "PUT", body: "tiny" });
    expect(await (await call(`/kv/${key}`)).text()).toBe("tiny"); // now in the memory cache
    const big = pattern(2 * MiB, 9);
    await call(`/kv/${key}`, { method: "PUT", body: big });
    expect(equal(new Uint8Array(await (await call(`/kv/${key}`)).arrayBuffer()), big)).toBe(true);
  });

  it("streams old versions and answers HEAD and 304 without a body", async () => {
    const key = fresh();
    const big = pattern(2 * MiB, 5);
    const v1 = (await call(`/kv/${key}`, { method: "PUT", body: big })).headers.get("X-Version-Id")!;
    await call(`/kv/${key}`, { method: "PUT", body: "later" });

    const old = await call(`/kv/${key}?version=${v1}`);
    expect(equal(new Uint8Array(await old.arrayBuffer()), big)).toBe(true);

    const head = await call(`/kv/${key}?version=${v1}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("X-Version-Id")).toBe(v1);

    const cond = await call(`/kv/${key}?version=${v1}`, { headers: { "If-None-Match": `"${v1}"` } });
    expect(cond.status).toBe(304);
  });
});

describe("backend upload limit", () => {
  it("answers 413 with the real limit before reading the body", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    const { env } = await import("cloudflare:workers");
    const { blobStore } = await import("../src/storage");
    const key = fresh();
    const stub = (env as any).KEYS.getByName(key);
    // Give this backend a 1.5 MiB ceiling for the duration of the test.
    await runInDurableObject(stub, () => {
      (blobStore(env as any) as { maxPutSize?: number }).maxPutSize = 1.5 * MiB;
    });
    try {
      const res = await call(`/kv/${key}`, { method: "PUT", body: pattern(2 * MiB) });
      expect(res.status).toBe(413);
      expect(await res.text()).toMatch(/storage limit of \d+ bytes/);
      expect((await call(`/kv/${key}`)).status).toBe(404);
    } finally {
      await runInDurableObject(stub, () => {
        const s = blobStore(env as any) as { maxPutSize?: number; constructor: { name: string } };
        if (s.constructor.name === "S3BlobStore") s.maxPutSize = 100 * MiB;
        else delete s.maxPutSize;
      });
    }
  });
});
