import { exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { KiwiEnv } from "../src/config";
import type { KeyObject } from "../src/key-object";
import { profileLocationHint, routeFor } from "../src/storage";
import { rawBlob, settle } from "./helpers";

let n = 0;
const fresh = (base = "rg") => `${base}-${Date.now()}-${n++}`;
type Cf = { country?: string; continent?: string };
const call = (path: string, init: RequestInit & { cf?: Cf } = {}) =>
  exports.default.fetch(new Request(`http://kiwi${path}`, init as RequestInit), init.cf ? { cf: init.cf } : undefined);
const put = (key: string, body: string, cf?: Cf) =>
  call(`/kv/${encodeURIComponent(key)}`, { method: "PUT", body, cf } as RequestInit & { cf?: Cf });

describe("routing new keys to a storage profile", () => {
  it("routes by key prefix", async () => {
    const key = "id:" + fresh();
    const res = await put(key, "halo");
    expect(res.headers.get("X-Storage-Profile")).toBe("id");
    const vid = res.headers.get("X-Version-Id")!;
    expect(await rawBlob(`ver/${key}/${vid}`, "id")).not.toBeNull();
    expect(await rawBlob(`ver/${key}/${vid}`, "default")).toBeNull();
    expect(await (await call(`/kv/${encodeURIComponent(key)}`)).text()).toBe("halo");
  });

  it("routes by the sender's country", async () => {
    const fromId = fresh();
    expect((await put(fromId, "a", { country: "ID" })).headers.get("X-Storage-Profile")).toBe("id");
    const fromUs = fresh();
    expect((await put(fromUs, "b", { country: "US" })).headers.get("X-Storage-Profile")).toBe("default");
    const unknown = fresh();
    expect((await put(unknown, "c")).headers.get("X-Storage-Profile")).toBe("default");
  });

  it("keeps a key in its home profile whoever writes it later", async () => {
    const key = fresh();
    await put(key, "v1", { country: "ID" });
    const res = await put(key, "v2", { country: "DE" });
    expect(res.headers.get("X-Storage-Profile")).toBe("id");
    const versions = (await (await call(`/kv/${key}/versions`)).json()) as Array<{ Profile: string }>;
    expect(versions.map((v) => v.Profile)).toEqual(["id", "id"]);
  });

  it("lists keys from every profile in one call", async () => {
    const prefix = fresh("mix") + ".";
    await put(prefix + "here", "1", { country: "US" });
    await put(prefix + "there", "2", { country: "ID" });
    await settle(prefix + "here", prefix + "there");
    const list = (await (await call(`/kv?prefix=${encodeURIComponent(prefix)}`)).json()) as { keys: Array<{ Key: string }> };
    expect(list.keys.map((k) => k.Key)).toEqual([prefix + "here", prefix + "there"]);
  });

  it("prunes and purges from the key's own profile", async () => {
    const key = fresh();
    const stub = env.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
    const first = (await put(key, "0", { country: "ID" })).headers.get("X-Version-Id")!;
    for (let i = 1; i < 4; i++) await put(key, String(i));
    await stub.settle();
    expect(await rawBlob(`ver/${key}/${first}`, "id")).toBeNull(); // pruned (MAX_VERSIONS=3)

    const last = (await (await call(`/kv/${key}/versions`)).json()) as Array<{ VersionID: string }>;
    await call(`/kv/${key}`, { method: "DELETE" });
    await runInDurableObject(stub, (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", 31 * 864e5);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    for (const v of last) expect(await rawBlob(`ver/${key}/${v.VersionID}`, "id")).toBeNull();

    // Purged: a new first write picks its home afresh.
    expect((await put(key, "again", { country: "US" })).headers.get("X-Storage-Profile")).toBe("default");
  });
});

describe("routing config", () => {
  const base = { STORAGE_PROFILES: { default: { backend: "r2" }, id: { backend: "s3", locationHint: "apac-se" } } };
  const envWith = (extra: object) => ({ ...base, ...extra }) as unknown as KiwiEnv;

  it("checks every condition of a route, first match wins", () => {
    const e = envWith({
      STORAGE_ROUTES: [
        { keyPrefix: "eu:", continent: ["EU"], profile: "id" },
        { continent: ["as"], profile: "id" },
      ],
    });
    expect(routeFor(e, "eu:x", { continent: "EU" })).toBe("id");
    expect(routeFor(e, "eu:x", { continent: "NA" })).toBe("default");
    expect(routeFor(e, "k", { continent: "AS" })).toBe("id");
    expect(profileLocationHint(e, "id")).toBe("apac-se");
  });

  it("accepts JSON strings as well as objects", () => {
    const e = { STORAGE_PROFILES: JSON.stringify(base.STORAGE_PROFILES), STORAGE_ROUTES: '[{"country":["ID"],"profile":"id"}]' };
    expect(routeFor(e as unknown as KiwiEnv, "k", { country: "id" })).toBe("id");
  });

  it("rejects routes to unknown profiles and a missing default", () => {
    expect(() => routeFor(envWith({ STORAGE_ROUTES: [{ country: ["ID"], profile: "nope" }] }), "k", {})).toThrow(/unknown profile/);
    const noDefault = { STORAGE_PROFILES: { id: { backend: "r2" } } } as unknown as KiwiEnv;
    expect(() => routeFor(noDefault, "k", {})).toThrow(/default/);
  });
});
