/**
 * A zero-day drill: the steps of docs/zero-day.md, run start to finish on a
 * local Kiwi with made-up owners and values. `pnpm drill` runs only this.
 *
 * The flaw is pretend. Kiwi has no such bug: `edge` below stands in for
 * something in front of it that turns out to be broken, and lets a stranger
 * act as any owner. What Kiwi does before, during and after is real.
 */
import { env, exports } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { clearKeyCache } from "../../src/apikeys";
import type { KiwiEnv } from "../../src/config";
import type { ObjectVersion } from "../../src/key-object";
import { blobStore } from "../../src/storage";
import { settle } from "../helpers";

const kenv = env as unknown as KiwiEnv;
const original = { admin: kenv.ADMIN_TOKEN, master: kenv.ENCRYPTION_KEY, previous: kenv.ENCRYPTION_KEYS_PREVIOUS };
afterAll(() => {
  kenv.ADMIN_TOKEN = original.admin;
  kenv.ENCRYPTION_KEY = original.master;
  kenv.ENCRYPTION_KEYS_PREVIOUS = original.previous;
  clearKeyCache();
});

const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const pause = () => new Promise((r) => setTimeout(r, 20));
const secrets: Record<string, string> = {};

/** What stands between the internet and Kiwi in this drill. */
const edge = { flawed: true, blocking: false };

/** A request from the internet, through the pretend flaw. */
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const victim = headers.get("X-Drill-Flaw");
  headers.delete("X-Drill-Flaw");
  if (victim && edge.blocking) return new Response("blocked", { status: 403 });
  if (victim && edge.flawed) headers.set("Authorization", `Bearer ${secrets[victim]}`);
  return exports.default.fetch(`http://kiwi${path}`, { ...init, headers });
}
const stranger = (path: string, init: RequestInit = {}) => call(path, { ...init, headers: { ...init.headers, "X-Drill-Flaw": "alice" } });
const admin = (path: string, method = "GET", body?: unknown) =>
  call(`/admin${path}`, { method, headers: as(kenv.ADMIN_TOKEN!), body: body === undefined ? undefined : JSON.stringify(body) });
const put = (token: string, key: string, body: string) => call(`/kv/${key}`, { method: "PUT", body, headers: as(token) });

type Key = { id: string; secret: string };
const newKey = async (owner: string, name: string) => {
  const res = await admin("/keys", "POST", { owner, name });
  expect(res.status).toBe(201);
  return (await res.json()) as Key;
};
const liveKeys = async (token: string) => {
  const page = (await (await call("/kv", { headers: as(token) })).json()) as { keys: Array<{ Key: string; LastModified: string }> };
  return page.keys;
};
const history = async (token: string, key: string) =>
  (await (await call(`/kv/${key}/versions`, { headers: as(token) })).json()) as ObjectVersion[];

/** The newest value a key had before `t`, or null when Kiwi no longer has one. */
const before = (versions: ObjectVersion[], t: number) =>
  versions.find((v) => !v.IsDeleteMarker && Date.parse(v.LastModified) < t) ?? null;

const log: string[] = [];
const note = (step: string, what: string) => log.push(`${step.padEnd(9)} ${what}`);

describe("zero-day drill", () => {
  it("contains, assesses, fixes, rotates, recovers and reopens", async () => {
    // Before: two owners with data, and a backup kept outside Kiwi.
    const alice = await newKey("alice", "app");
    const bob = await newKey("bob", "app");
    secrets.alice = alice.secret;
    secrets.bob = bob.secret;
    const backup = new Map([
      ["greeting", "hello"],
      ["prices", "tea 10, coffee 15"],
      ["notes", "water the plants"],
      ["stock", "tea 40, coffee 12"],
    ]);
    for (const [key, value] of backup) expect((await put(alice.secret, key, value)).status).toBe(200);
    expect((await put(bob.secret, "greeting", "hi from bob")).status).toBe(200);
    await settle(...[...backup.keys()].map((k) => `alice/${k}`), "bob/greeting");
    await pause();
    const start = Date.now(); // the first bad request, as the request log would show it
    await pause();
    note("before", "2 owners, 5 keys, and a backup of alice's 4 outside Kiwi");

    // Day zero: a stranger reads one key, changes one, deletes one, adds one,
    // and overwrites one until none of its history is left (MAX_VERSIONS is 3 here).
    expect(await (await stranger("/kv/greeting")).text()).toBe("hello");
    expect((await stranger("/kv/prices", { method: "PUT", body: "tea 0, coffee 0" })).status).toBe(200);
    expect((await stranger("/kv/notes", { method: "DELETE" })).status).toBe(204);
    expect((await stranger("/kv/planted", { method: "PUT", body: "not alice's" })).status).toBe(200);
    for (const n of [1, 2, 3]) expect((await stranger("/kv/stock", { method: "PUT", body: `junk ${n}` })).status).toBe(200);
    await settle("alice/prices", "alice/notes", "alice/planted", "alice/stock");
    note("day zero", "a stranger read, changed, deleted, planted and overwrote alice's keys");

    // Contain, first choice: block the bad request in front of Kiwi. Everyone else keeps working.
    edge.blocking = true;
    expect((await stranger("/kv/greeting")).status).toBe(403);
    expect((await call("/kv/greeting", { headers: as(bob.secret) })).status).toBe(200);
    note("contain", "a block rule stopped the stranger (403); bob kept working");

    // Contain, second choice, for a flaw nobody can describe yet: take both tokens away.
    edge.blocking = false;
    const sharedToken = kenv.AUTH_TOKEN;
    kenv.AUTH_TOKEN = "";
    kenv.ADMIN_TOKEN = "";
    expect((await stranger("/kv/greeting")).status).toBe(503);
    expect((await call("/kv/greeting", { headers: as(bob.secret) })).status).toBe(503);
    expect((await call("/admin/keys", { headers: as(original.admin!) })).status).toBe(503);
    expect((await call("/healthz")).status).toBe(200);
    note("contain", "with both tokens gone, all of /kv and /admin answered 503; /healthz stayed up");

    // Setting either token again lets every existing API key back in, so
    // the block has to be in place before the admin can look around.
    edge.blocking = true;
    kenv.ADMIN_TOKEN = "drill-admin-2";
    expect((await call("/kv/greeting", { headers: as(alice.secret) })).status).toBe(200);
    note("contain", "setting a new ADMIN_TOKEN reopened /kv to every existing API key");

    // Assess. An admin can't read an owner's data, so make a key for the job.
    const incident = await newKey("alice", "incident");
    const listed = await liveKeys(incident.secret);
    const written = listed.filter((k) => Date.parse(k.LastModified) >= start).map((k) => k.Key);
    expect(written.sort()).toEqual(["planted", "prices", "stock"]);
    // Listing shows live keys only. The bucket still has a ver/ folder for
    // each deleted one, until its retention ends.
    const folders = await blobStore(kenv).listPrefixes("alice/ver/", {}, 1000);
    const live = new Set(listed.map((k) => k.Key));
    const gone = folders.prefixes.map((p) => p.slice("alice/ver/".length, -1)).filter((k) => !live.has(k));
    expect(gone).toEqual(["notes"]);
    const touched = [...written, ...gone].sort();
    const evidence = new Map<string, ObjectVersion[]>();
    for (const key of touched) evidence.set(key, await history(incident.secret, key)); // saved before anything is restored
    note("assess", `written since the start: ${written.join(", ")}; missing from the listing: ${gone.join(", ")}`);
    note("assess", "Kiwi has no record of what was read: that is only in the request logs");

    // Fix: deploy the patched build, then check the hole itself, without the block.
    edge.flawed = false;
    edge.blocking = false;
    expect((await stranger("/kv/greeting")).status).toBe(401);
    note("fix", "after the patch the same request got 401 with no block in place");

    // Rotate everything the flaw could have exposed.
    const fresh = { alice: await newKey("alice", "app"), bob: await newKey("bob", "app") };
    for (const old of [alice, bob]) expect((await admin(`/keys/${old.id}`, "DELETE")).status).toBe(204);
    expect((await call("/kv/greeting", { headers: as(alice.secret) })).status).toBe(401);
    expect((await call("/kv/greeting", { headers: as(fresh.bob.secret) })).status).toBe(200);
    kenv.ENCRYPTION_KEYS_PREVIOUS = original.master;
    kenv.ENCRYPTION_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    let cursor = "";
    const rekeyed = { versions: 0, rewrapped: 0, needsReencrypt: 0, errors: 0 };
    do {
      const res = await admin(`/rekey?mode=rewrap&limit=100${cursor ? `&cursor=${cursor}` : ""}`, "POST");
      expect(res.status).toBe(200);
      const page = (await res.json()) as { versions: number; rewrapped: number; needsReencrypt: number; errors: unknown[]; cursor: string | null };
      rekeyed.versions += page.versions;
      rekeyed.rewrapped += page.rewrapped;
      rekeyed.needsReencrypt += page.needsReencrypt;
      rekeyed.errors += page.errors.length;
      cursor = page.cursor ?? "";
    } while (cursor);
    expect(rekeyed).toMatchObject({ needsReencrypt: 0, errors: 0 });
    expect(rekeyed.rewrapped).toBe(rekeyed.versions);
    kenv.ENCRYPTION_KEYS_PREVIOUS = "";
    note("rotate", `new API keys, admin token and master key; ${rekeyed.rewrapped} of ${rekeyed.versions} versions rewrapped`);

    // Recover: the last good version where Kiwi has one, the backup where it doesn't.
    const from: Record<string, string> = {};
    for (const key of touched) {
      const good = before(evidence.get(key)!, start);
      if (good) {
        const old = await call(`/kv/${key}?version=${good.VersionID}`, { headers: as(incident.secret) });
        expect(old.status).toBe(200);
        expect((await put(incident.secret, key, await old.text())).status).toBe(200);
        from[key] = "history";
      } else if (backup.has(key)) {
        expect((await put(incident.secret, key, backup.get(key)!)).status).toBe(200);
        from[key] = "backup";
      } else {
        expect((await call(`/kv/${key}`, { method: "DELETE", headers: as(incident.secret) })).status).toBe(204);
        from[key] = "deleted";
      }
    }
    expect(from).toEqual({ notes: "history", planted: "deleted", prices: "history", stock: "backup" });
    note("recover", "prices and notes came back from Kiwi's history; planted was deleted");
    note("recover", "stock had no good version left, so only the backup could restore it");

    // Reopen: everything as it was, seen with the owners' new keys.
    expect((await admin(`/keys/${incident.id}`, "DELETE")).status).toBe(204);
    kenv.AUTH_TOKEN = sharedToken;
    await settle(...touched.map((k) => `alice/${k}`));
    for (const [key, value] of backup) {
      expect(await (await call(`/kv/${key}`, { headers: as(fresh.alice.secret) })).text()).toBe(value);
    }
    expect((await liveKeys(fresh.alice.secret)).map((k) => k.Key)).toEqual([...backup.keys()].sort());
    expect(await (await call("/kv/greeting", { headers: as(fresh.bob.secret) })).text()).toBe("hi from bob");
    note("reopen", "all of alice's and bob's values match what they had before");

    console.log(`\n${log.join("\n")}\n`);
  });
});
