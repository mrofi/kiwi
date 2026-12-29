import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rawBlob, settle } from "./helpers";

let n = 0;
const fresh = (base = "key") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const put = (key: string, body: BodyInit, headers?: HeadersInit) =>
  call(`/kv/${encodeURIComponent(key)}`, { method: "PUT", body, headers });

describe("health", () => {
  it("healthz and readyz are 200", async () => {
    expect((await call("/healthz")).status).toBe(200);
    expect((await call("/readyz")).status).toBe(200);
  });
});

describe("kv", () => {
  it("puts, gets and returns version headers", async () => {
    const key = fresh();
    const res = await put(key, "hello", { "Content-Type": "text/plain" });
    expect(res.status).toBe(200);
    const vid = res.headers.get("X-Version-Id")!;
    expect(vid).toMatch(/^[0-9a-f]{28}$/);

    const got = await call(`/kv/${key}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
    expect(got.headers.get("X-Version-Id")).toBe(vid);
    expect(got.headers.get("Content-Type")).toBe("text/plain");
    expect(got.headers.get("X-Updated-At")).toMatch(/^\d{4}-/);
  });

  it("404s on a missing key", async () => {
    expect((await call(`/kv/${fresh()}`)).status).toBe(404);
  });

  it("rejects bad keys", async () => {
    expect((await call("/kv/a%2Fb")).status).toBe(400);
    expect((await put("x".repeat(513), "v")).status).toBe(400);
  });

  it("keeps history readable by version id", async () => {
    const key = fresh();
    const v1 = (await put(key, "one")).headers.get("X-Version-Id")!;
    await put(key, "two");
    expect(await (await call(`/kv/${key}`)).text()).toBe("two");
    expect(await (await call(`/kv/${key}?version=${v1}`)).text()).toBe("one");

    const versions = (await (await call(`/kv/${key}/versions`)).json()) as Array<{ VersionID: string; IsDeleteMarker: boolean }>;
    expect(versions.map((v) => v.VersionID)[1]).toBe(v1);
  });

  it("delete leaves a marker and history", async () => {
    const key = fresh();
    const v1 = (await put(key, "gone soon")).headers.get("X-Version-Id")!;
    expect((await call(`/kv/${key}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/kv/${key}`)).status).toBe(404);
    expect(await (await call(`/kv/${key}?version=${v1}`)).text()).toBe("gone soon");
    const versions = (await (await call(`/kv/${key}/versions`)).json()) as Array<{ IsDeleteMarker: boolean }>;
    expect(versions[0].IsDeleteMarker).toBe(true);
  });

  it("deletes only the version If-Match names", async () => {
    const key = fresh();
    const v1 = (await put(key, "one")).headers.get("X-Version-Id")!;
    const v2 = (await put(key, "two")).headers.get("X-Version-Id")!;
    const remove = (version: string) => call(`/kv/${key}`, { method: "DELETE", headers: { "If-Match": version } });
    const late = await remove(v1);
    expect([late.status, late.headers.get("X-Version-Id")]).toEqual([412, v2]);
    expect(await (await call(`/kv/${key}`)).text()).toBe("two");
    expect((await remove(`"${v2}"`)).status).toBe(204);
    expect((await call(`/kv/${key}`)).status).toBe(404);
    // Nothing is there now, so no version matches; without If-Match a delete still answers the same twice.
    expect((await remove(v2)).status).toBe(412);
    expect((await call(`/kv/${key}`, { method: "DELETE" })).status).toBe(204);
  });

  it("of a save and a delete that both name the same version, one goes through", async () => {
    for (let i = 0; i < 10; i++) {
      const key = fresh();
      const v = (await put(key, "one")).headers.get("X-Version-Id")!;
      const [saved, gone] = await Promise.all([put(key, "two", { "If-Match": v }), call(`/kv/${key}`, { method: "DELETE", headers: { "If-Match": v } })]);
      expect([saved.status === 200, gone.status === 204].filter(Boolean)).toHaveLength(1);
      expect((await call(`/kv/${key}`)).status).toBe(saved.status === 200 ? 200 : 404);
    }
  });

  it("prunes to MAX_VERSIONS (3 in tests) and removes the R2 blobs", async () => {
    const key = fresh();
    const first = (await put(key, "0")).headers.get("X-Version-Id")!;
    for (let i = 1; i < 5; i++) await put(key, String(i));
    await settle(key);
    const versions = (await (await call(`/kv/${key}/versions`)).json()) as unknown[];
    expect(versions).toHaveLength(3);
    expect(await rawBlob(`ver/${key}/${first}`)).toBeNull();
    expect((await call(`/kv/${key}?version=${first}`)).status).toBe(404);
  });

  it("supports compare-and-swap with If-Match and create-only with If-None-Match", async () => {
    const key = fresh();
    const v1 = (await put(key, "a", { "If-None-Match": "*" })).headers.get("X-Version-Id")!;
    expect((await put(key, "again", { "If-None-Match": "*" })).status).toBe(412);

    expect((await put(key, "b", { "If-Match": `"${v1}"` })).status).toBe(200);
    const stale = await put(key, "c", { "If-Match": v1 });
    expect(stale.status).toBe(412);
    expect(await (await call(`/kv/${key}`)).text()).toBe("b");
  });

  it("serializes concurrent CAS writes: exactly one wins", async () => {
    const key = fresh();
    const v1 = (await put(key, "start")).headers.get("X-Version-Id")!;
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => put(key, `w${i}`, { "If-Match": v1 })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 412)).toHaveLength(4);
  });

  it("answers 304 to a matching If-None-Match on GET", async () => {
    const key = fresh();
    const v1 = (await put(key, "x")).headers.get("X-Version-Id")!;
    expect((await call(`/kv/${key}`, { headers: { "If-None-Match": `"${v1}"` } })).status).toBe(304);
  });

  it("413s on values over MAX_VALUE_SIZE, before reading them", async () => {
    const { default: worker } = await import("../src/index");
    const { env } = await import("cloudflare:workers");
    const small = { ...env, MAX_VALUE_SIZE: "1000" } as unknown as Parameters<typeof worker.fetch>[1];
    const res = await worker.fetch(new Request(`http://kiwi/kv/${fresh()}`, { method: "PUT", body: new Uint8Array(1001) }), small);
    expect(res.status).toBe(413);
  });

  it("serves values larger than the hot-cache limit from R2", async () => {
    const key = fresh();
    const big = new Uint8Array(300 * 1024).fill(7);
    await put(key, big);
    const got = new Uint8Array(await (await call(`/kv/${key}`)).arrayBuffer());
    expect(got.byteLength).toBe(big.byteLength);
    expect(got[got.byteLength - 1]).toBe(7);
  });

  it("round-trips and lists keys with characters that need escaping", async () => {
    const prefix = fresh("odd") + ".";
    const odd = [prefix + "a b+c", prefix + "x&y<z>'\"", prefix + "ünï(cø)dé*!", prefix + "%41~"];
    for (const k of odd) expect((await put(k, k)).status).toBe(200);
    for (const k of odd) expect(await (await call(`/kv/${encodeURIComponent(k)}`)).text()).toBe(k);
    await settle(...odd);
    const list = (await (await call(`/kv?prefix=${encodeURIComponent(prefix)}`)).json()) as { keys: Array<{ Key: string }> };
    expect(list.keys.map((k) => k.Key).sort()).toEqual([...odd].sort());
  });

  it("lists live keys by prefix with a cursor", async () => {
    const prefix = fresh("list") + ".";
    for (const k of ["a", "b", "c"]) await put(prefix + k, k);
    await call(`/kv/${prefix}b`, { method: "DELETE" });
    await settle(prefix + "a", prefix + "b", prefix + "c");

    const page1 = (await (await call(`/kv?prefix=${encodeURIComponent(prefix)}&limit=1`)).json()) as {
      keys: Array<{ Key: string; Size: number }>;
      cursor: string | null;
    };
    expect(page1.keys.map((k) => k.Key)).toEqual([prefix + "a"]);
    expect(page1.keys[0].Size).toBe(1);
    expect(page1.cursor).not.toBeNull();

    const all = (await (await call(`/kv/?prefix=${encodeURIComponent(prefix)}`)).json()) as { keys: Array<{ Key: string }> };
    expect(all.keys.map((k) => k.Key)).toEqual([prefix + "a", prefix + "c"]);
  });
});

describe("secure by default", () => {
  it("refuses /kv with 503 when neither AUTH_TOKEN nor ALLOW_ANONYMOUS is set", async () => {
    const { default: worker } = await import("../src/index");
    const { env } = await import("cloudflare:workers");
    const locked = { ...env, ALLOW_ANONYMOUS: undefined, AUTH_TOKEN: undefined } as unknown as Parameters<typeof worker.fetch>[1];
    const res = await worker.fetch(new Request("http://kiwi/kv/anything"), locked);
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/AUTH_TOKEN/);
    expect((await worker.fetch(new Request("http://kiwi/healthz"), locked)).status).toBe(200);
  });
});
