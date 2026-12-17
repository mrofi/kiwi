import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { settle } from "./helpers";

const kenv = env as unknown as KiwiEnv;
let n = 0;
const fresh = (base = "ttl") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const put = (key: string, body: BodyInit, headers?: HeadersInit) => call(`/kv/${key}`, { method: "PUT", body, headers });
const keyStub = (key: string) => kenv.KEYS.getByName(key) as DurableObjectStub<KeyObject>;

/** Moves a key's expiry into the past, as if its time had come. */
const expireNow = (key: string) =>
  runInDurableObject(keyStub(key), (_i, s) => {
    s.storage.kv.put("expires", Date.now() - 1000);
  });

const alarmAt = (key: string) => runInDurableObject(keyStub(key), (_i, s) => s.storage.getAlarm());

const listed = async (key: string) => {
  await settle(key);
  const res = await call(`/kv?prefix=${key}`);
  return ((await res.json()) as { keys: Array<{ Key: string }> }).keys.map((k) => k.Key);
};

describe("expiring keys", () => {
  it("sets an expiry with Kiwi-Expires-In and reports it", async () => {
    const key = fresh();
    const before = Math.floor(Date.now() / 1000);
    const res = await put(key, "session", { "Kiwi-Expires-In": "3600" });
    expect(res.status).toBe(200);
    const at = Number(res.headers.get("Kiwi-Expires-At"));
    expect(at).toBeGreaterThanOrEqual(before + 3600);
    expect(at).toBeLessThanOrEqual(before + 3602);

    const got = await call(`/kv/${key}`);
    expect(await got.text()).toBe("session");
    expect(got.headers.get("Kiwi-Expires-At")).toBe(String(at));
    expect((await call(`/kv/${key}`, { method: "HEAD" })).headers.get("Kiwi-Expires-At")).toBe(String(at));
    // The alarm is set for the moment the key expires.
    const alarm = (await alarmAt(key))!;
    expect(Math.abs(alarm - at * 1000)).toBeLessThan(1000);
  });

  it("takes an absolute Kiwi-Expires-At", async () => {
    const key = fresh();
    const at = Math.floor(Date.now() / 1000) + 600;
    const res = await put(key, "v", { "Kiwi-Expires-At": String(at) });
    expect(res.status).toBe(200);
    expect(res.headers.get("Kiwi-Expires-At")).toBe(String(at));
    expect(await alarmAt(key)).toBe(at * 1000);
  });

  it("refuses bad expiries and writes nothing", async () => {
    const key = fresh();
    const now = Math.floor(Date.now() / 1000);
    const cases: Record<string, string>[] = [
      { "Kiwi-Expires-In": "0" },
      { "Kiwi-Expires-In": "-5" },
      { "Kiwi-Expires-In": "1.5" },
      { "Kiwi-Expires-In": "soon" },
      { "Kiwi-Expires-In": String(10 * 365 * 86400 + 1) },
      { "Kiwi-Expires-At": String(now - 10) },
      { "Kiwi-Expires-At": "2026-12-31" },
      { "Kiwi-Expires-At": String(now + 11 * 365 * 86400) },
      { "Kiwi-Expires-In": "60", "Kiwi-Expires-At": String(now + 60) },
    ];
    for (const headers of cases) {
      expect((await put(key, "v", headers)).status, JSON.stringify(headers)).toBe(400);
    }
    expect((await call(`/kv/${key}`)).status).toBe(404);
  });

  it("reads as missing once expired, even before its alarm runs", async () => {
    const key = fresh();
    const first = (await put(key, "old", { "Kiwi-Expires-In": "60" })).headers.get("X-Version-Id")!;
    await expireNow(key);

    expect((await call(`/kv/${key}`)).status).toBe(404);
    expect((await call(`/kv/${key}`, { method: "HEAD" })).status).toBe(404);
    expect((await call(`/kv/${key}`, { headers: { "If-None-Match": `"${first}"` } })).status).toBe(404);
    // Compare-and-swap sees no current value.
    expect((await put(key, "x", { "If-Match": first })).status).toBe(412);
    // The expired version stays readable by id, like a deleted one.
    const old = await call(`/kv/${key}?version=${first}`);
    expect(await old.text()).toBe("old");
  });

  it("can be created again with If-None-Match: * once expired", async () => {
    const key = fresh();
    await put(key, "lock", { "Kiwi-Expires-In": "30", "If-None-Match": "*" });
    expect((await put(key, "again", { "If-None-Match": "*" })).status).toBe(412); // still held
    await expireNow(key);
    const res = await put(key, "again", { "If-None-Match": "*" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Kiwi-Expires-At")).toBeNull(); // the new value never expires
    expect(await (await call(`/kv/${key}`)).text()).toBe("again");
  });

  it("ends an expired value with a delete marker when its alarm runs", async () => {
    const key = fresh();
    const first = (await put(key, "gone soon", { "Kiwi-Expires-In": "60" })).headers.get("X-Version-Id")!;
    expect(await listed(key)).toEqual([key]);
    await expireNow(key);
    expect(await runDurableObjectAlarm(keyStub(key))).toBe(true);

    const versions = (await (await call(`/kv/${key}/versions`)).json()) as Array<{ VersionID: string; IsDeleteMarker: boolean }>;
    expect(versions.map((v) => v.IsDeleteMarker)).toEqual([true, false]);
    expect(versions[1].VersionID).toBe(first);
    expect(await listed(key)).toEqual([]);
    // From here on it is a deleted key: purged after the retention period.
    expect(await alarmAt(key)).toBeGreaterThan(Date.now() + 29 * 864e5);
  });

  it("an early alarm waits for the expiry", async () => {
    const key = fresh();
    await put(key, "v", { "Kiwi-Expires-In": "3600" });
    expect(await runDurableObjectAlarm(keyStub(key))).toBe(true);
    expect(await (await call(`/kv/${key}`)).text()).toBe("v");
    expect(await alarmAt(key)).toBeGreaterThan(Date.now() + 3500 * 1000);
  });

  it("a write without an expiry clears it", async () => {
    const key = fresh();
    await put(key, "temp", { "Kiwi-Expires-In": "60" });
    const res = await put(key, "kept");
    expect(res.headers.get("Kiwi-Expires-At")).toBeNull();
    expect(await alarmAt(key)).toBeNull();
    const got = await call(`/kv/${key}`);
    expect(await got.text()).toBe("kept");
    expect(got.headers.get("Kiwi-Expires-At")).toBeNull();
  });

  it("a write with a new expiry replaces the old one", async () => {
    const key = fresh();
    await put(key, "a", { "Kiwi-Expires-In": "60" });
    const at = Math.floor(Date.now() / 1000) + 7200;
    await put(key, "b", { "Kiwi-Expires-At": String(at) });
    expect(await alarmAt(key)).toBe(at * 1000);
    expect((await call(`/kv/${key}`)).headers.get("Kiwi-Expires-At")).toBe(String(at));
  });

  it("a DELETE drops the expiry and starts the usual retention", async () => {
    const key = fresh();
    await put(key, "v", { "Kiwi-Expires-In": "60" });
    expect((await call(`/kv/${key}`, { method: "DELETE" })).status).toBe(204);
    expect(await runInDurableObject(keyStub(key), (_i, s) => s.storage.kv.get("expires") ?? null)).toBeNull();
    expect(await alarmAt(key)).toBeGreaterThan(Date.now() + 29 * 864e5);
  });

  it("only the latest version carries the expiry", async () => {
    const key = fresh();
    const first = (await put(key, "a")).headers.get("X-Version-Id")!;
    await put(key, "b", { "Kiwi-Expires-In": "60" });
    expect((await call(`/kv/${key}?version=${first}`)).headers.get("Kiwi-Expires-At")).toBeNull();
  });
});
