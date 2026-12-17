import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearKeyCache } from "../../src/apikeys";
import type { KiwiEnv } from "../../src/config";
import type { KeyObject } from "../../src/key-object";
import { settle } from "../helpers";

// This project runs with VERSION_OVERHEAD_BYTES = 100 and MAX_VERSIONS = 3.
const OVERHEAD = 100;
const kenv = env as unknown as KiwiEnv;
let n = 0;
const fresh = (base = "oh") => `${base}-${Date.now()}-${n++}`;
const call = (path: string, init?: RequestInit) => exports.default.fetch(`http://kiwi${path}`, init);
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const put = (token: string, key: string, body: BodyInit) => call(`/kv/${key}`, { method: "PUT", body, headers: as(token) });
const admin = (path: string, method = "GET", body?: unknown) =>
  call(`/admin${path}`, { method, headers: as("admin"), body: body === undefined ? undefined : JSON.stringify(body) });
const keyStub = (full: string) => kenv.KEYS.getByName(full) as DurableObjectStub<KeyObject>;

beforeEach(() => clearKeyCache());

async function owner(limit?: unknown) {
  const name = fresh("owner");
  const res = await admin("/keys", "POST", limit === undefined ? { owner: name } : { owner: name, limit });
  expect(res.status).toBe(201);
  return { owner: name, token: ((await res.json()) as { secret: string }).secret };
}
const used = async (token: string) => ((await (await call("/usage", { headers: as(token) })).json()) as { used: number }).used;

describe("VERSION_OVERHEAD_BYTES", () => {
  it("counts a fixed cost per version, so empty values can't fill a limit for free", async () => {
    const alice = await owner(350);
    for (let i = 0; i < 3; i++) expect((await put(alice.token, fresh(), "")).status).toBe(200);
    expect(await used(alice.token)).toBe(3 * OVERHEAD);
    const res = await put(alice.token, fresh(), "x".repeat(10));
    expect(res.status).toBe(507);
    expect(res.headers.get("X-Storage-Used")).toBe(String(3 * OVERHEAD));
  });

  it("counts counter steps and value bytes on top", async () => {
    const alice = await owner();
    const counter = fresh();
    await call(`/kv/${counter}/incr`, { method: "POST", headers: as(alice.token) }); // "1"
    await put(alice.token, fresh(), "y".repeat(50));
    expect(await used(alice.token)).toBe(OVERHEAD + 1 + OVERHEAD + 50);
  });

  it("gives the cost back when versions are pruned or a deleted key is purged", async () => {
    const alice = await owner();
    const key = fresh();
    for (const size of [10, 20, 30]) await put(alice.token, key, "v".repeat(size));
    expect(await used(alice.token)).toBe(60 + 3 * OVERHEAD);
    await put(alice.token, key, "v".repeat(40)); // MAX_VERSIONS is 3: the 10-byte one goes
    await settle(`${alice.owner}/${key}`);
    expect(await used(alice.token)).toBe(90 + 3 * OVERHEAD);

    // A delete marker counts nothing, and the purge gives everything back.
    await call(`/kv/${key}`, { method: "DELETE", headers: as(alice.token) });
    await settle(`${alice.owner}/${key}`);
    const full = `${alice.owner}/${key}`;
    await runInDurableObject(keyStub(full), (_i, s) => {
      s.storage.sql.exec("UPDATE versions SET updated_at = updated_at - ? WHERE deleted = 1", 31 * 864e5);
    });
    expect(await runDurableObjectAlarm(keyStub(full))).toBe(true);
    expect(await used(alice.token)).toBe(0);
  });
});
