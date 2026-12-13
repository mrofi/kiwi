import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rawBlob } from "../helpers";

const auth = { Authorization: "Bearer test-token" };
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);

describe("auth", () => {
  it("rejects /kv without the bearer token, leaves health open", async () => {
    expect((await call("/kv/k")).status).toBe(401);
    expect((await call("/kv/k", { headers: { Authorization: "Bearer nope" } })).status).toBe(401);
    expect((await call("/healthz")).status).toBe(200);
  });
});

describe("encryption at rest", () => {
  it("stores ciphertext in R2 and serves plaintext", async () => {
    const key = `enc-${Date.now()}`;
    const res = await call(`/kv/${key}`, { method: "PUT", body: "plaintext value", headers: auth });
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;

    const raw = new TextDecoder().decode((await rawBlob(`ver/${key}/${vid}`))!);
    expect(raw).not.toContain("plaintext value");

    expect(await (await call(`/kv/${key}`, { headers: auth })).text()).toBe("plaintext value");
  });
});

describe("encrypted streaming", () => {
  const MiB = 1024 * 1024;
  const data = Uint8Array.from({ length: 3 * MiB + 123 }, (_, i) => (i * 7) & 0xff);

  it("stores chunked ciphertext of the predicted size and streams plaintext back", async () => {
    const { streamCipherSize } = await import("../../src/stream-crypto");
    const key = `enc-stream-${Date.now()}`;
    const res = await call(`/kv/${key}`, { method: "PUT", body: data, headers: auth });
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;

    const raw = new Uint8Array((await rawBlob(`ver/${key}/${vid}`))!);
    expect(raw.byteLength).toBe(streamCipherSize(data.byteLength));
    expect(raw.slice(28, 1028)).not.toEqual(data.slice(0, 1000));

    const got = new Uint8Array(await (await call(`/kv/${key}`, { headers: auth })).arrayBuffer());
    expect(got).toEqual(data);
  });

  it("fails the response when the stored ciphertext was tampered with", async () => {
    const { env } = await import("cloudflare:workers");
    const key = `enc-tamper-${Date.now()}`;
    const vid = (await call(`/kv/${key}`, { method: "PUT", body: data, headers: auth })).headers.get("X-Version-Id")!;
    const path = `ver/${key}/${vid}`;
    const raw = new Uint8Array((await rawBlob(path))!);
    raw[200_000] ^= 1;
    await (env as unknown as { BUCKET: R2Bucket }).BUCKET.put(path, raw);

    const res = await call(`/kv/${key}`, { headers: auth });
    await expect(res.arrayBuffer()).rejects.toThrow();
  });
});
