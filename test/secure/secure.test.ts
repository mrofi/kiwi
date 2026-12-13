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
