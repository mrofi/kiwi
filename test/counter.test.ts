import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { describe, expect, it } from "vitest";

const keyStub = (key: string) => (env as unknown as KiwiEnv).KEYS.getByName(key) as DurableObjectStub<KeyObject>;
const expireNow = (key: string) =>
  runInDurableObject(keyStub(key), (_i, s) => {
    s.storage.kv.put("expires", Date.now() - 1000);
  });
let n = 0;
const fresh = (base = "count") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const incr = (key: string, body?: string, headers?: HeadersInit) =>
  call(`/kv/${key}/incr`, { method: "POST", body, headers });

describe("counters", () => {
  it("starts a missing key at 0 and adds 1 by default", async () => {
    const key = fresh();
    const res = await incr(key);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("1");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("X-Version-Id")).toBeTruthy();
    expect(await (await incr(key)).text()).toBe("2");
    expect(await (await call(`/kv/${key}`)).text()).toBe("2");
  });

  it("adds any whole number, negative too", async () => {
    const key = fresh();
    expect(await (await incr(key, "10")).text()).toBe("10");
    expect(await (await incr(key, "-15")).text()).toBe("-5");
    expect(await (await incr(key, "+5")).text()).toBe("0");
  });

  it("counts on from a number written with PUT", async () => {
    const key = fresh();
    await call(`/kv/${key}`, { method: "PUT", body: " 41\n" });
    expect(await (await incr(key)).text()).toBe("42");
  });

  it("loses no count under concurrent increments", async () => {
    const key = fresh();
    const results = await Promise.all(Array.from({ length: 25 }, () => incr(key)));
    const values = await Promise.all(results.map((r) => r.text()));
    expect(values.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(await (await call(`/kv/${key}`)).text()).toBe("25");
  });

  it("keeps each step as a version", async () => {
    const key = fresh();
    await incr(key);
    await incr(key);
    const versions = (await (await call(`/kv/${key}/versions`)).json()) as unknown[];
    expect(versions).toHaveLength(2);
  });

  it("refuses a value that is not a whole number", async () => {
    const key = fresh();
    await call(`/kv/${key}`, { method: "PUT", body: "hello" });
    expect((await incr(key)).status).toBe(409);
    await call(`/kv/${key}`, { method: "PUT", body: "1.5" });
    expect((await incr(key)).status).toBe(409);
    await call(`/kv/${key}`, { method: "PUT", body: "1".repeat(40) });
    expect((await incr(key)).status).toBe(409);
    expect(await (await call(`/kv/${key}`)).text()).toBe("1".repeat(40)); // left as it was
  });

  it("refuses a sum outside the safe integer range", async () => {
    const key = fresh();
    await call(`/kv/${key}`, { method: "PUT", body: String(Number.MAX_SAFE_INTEGER) });
    expect((await incr(key)).status).toBe(409);
    expect(await (await call(`/kv/${key}`)).text()).toBe(String(Number.MAX_SAFE_INTEGER));
  });

  it("refuses a bad amount and writes nothing", async () => {
    const key = fresh();
    for (const body of ["x", "1.5", "1e3", "99999999999999999", "1 2"]) {
      expect((await incr(key, body)).status, body).toBe(400);
    }
    expect((await call(`/kv/${key}`)).status).toBe(404);
  });

  it("refuses a large body without reading it", async () => {
    const key = fresh();
    expect((await incr(key, "1".padStart(64, " "))).status).toBe(413);
    expect((await incr(key, "x".repeat(1_000_000))).status).toBe(413);
    expect((await call(`/kv/${key}`)).status).toBe(404);
  });

  it("honours If-Match", async () => {
    const key = fresh();
    const v1 = (await incr(key)).headers.get("X-Version-Id")!;
    await incr(key);
    const stale = await incr(key, "1", { "If-Match": v1 });
    expect(stale.status).toBe(412);
    expect(await (await call(`/kv/${key}`)).text()).toBe("2");
  });

  it("counts again from 0 after a delete", async () => {
    const key = fresh();
    await incr(key, "7");
    await call(`/kv/${key}`, { method: "DELETE" });
    expect(await (await incr(key)).text()).toBe("1");
  });

  it("only takes POST", async () => {
    const res = await call(`/kv/${fresh()}/incr`);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });

  it("keeps the key's expiry", async () => {
    const key = fresh();
    const at = Math.floor(Date.now() / 1000) + 600;
    await call(`/kv/${key}`, { method: "PUT", body: "5", headers: { "Kiwi-Expires-At": String(at) } });
    const res = await incr(key);
    expect(await res.text()).toBe("6");
    expect(res.headers.get("Kiwi-Expires-At")).toBe(String(at));
  });

  it("sets a window with Kiwi-Expires-In or Kiwi-Expires-At", async () => {
    const key = fresh();
    const at = Math.floor(Date.now() / 1000) + 60;
    for (let i = 1; i <= 3; i++) {
      const res = await incr(key, undefined, { "Kiwi-Expires-At": String(at) });
      expect(await res.text()).toBe(String(i));
      expect(res.headers.get("Kiwi-Expires-At")).toBe(String(at));
    }
    expect((await incr(key, undefined, { "Kiwi-Expires-In": "0" })).status).toBe(400);
  });

  it("starts again from 0 once the key has expired, without the old expiry", async () => {
    const key = fresh();
    await incr(key, "9", { "Kiwi-Expires-In": "60" });
    await expireNow(key);
    const res = await incr(key);
    expect(await res.text()).toBe("1");
    expect(res.headers.get("Kiwi-Expires-At")).toBeNull();
    expect(await (await call(`/kv/${key}`)).text()).toBe("1");
    // The pending alarm no longer removes the new count.
    await runDurableObjectAlarm(keyStub(key));
    expect(await (await call(`/kv/${key}`)).text()).toBe("1");
  });
});
