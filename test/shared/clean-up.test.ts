import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedKeys } from "../../src/shared-keys";

// The clean-up of ended keys against a small S3 that refuses calls after a
// number of them in one run, as Cloudflare does on the free plan (50).
const objects = new Map<string, Uint8Array>();
let calls = 0;
let allowed = Infinity;
/** Deletes of these paths fail. */
let broken = "";
let n = 0;

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
async function s3(req: Request): Promise<Response> {
  if (++calls > allowed) throw new Error("Too many subrequests.");
  const url = new URL(req.url);
  const path = decodeURIComponent(url.pathname.slice("/b/".length));
  if (req.method === "PUT") {
    objects.set(path, new Uint8Array(await req.arrayBuffer()));
    return new Response(null, { headers: { ETag: '"e"' } });
  }
  if (req.method === "DELETE") {
    if (broken && path.includes(broken)) return new Response(null, { status: 403 });
    objects.delete(path);
    return new Response(null, { status: 204 });
  }
  const prefix = url.searchParams.get("prefix") ?? "";
  const found = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  return new Response(`<R>${found.map((k) => `<Contents><Key>${xml(k)}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></R>`);
}

const settings = {
  ...env, STORAGE_BACKEND: "s3", STORAGE_PROFILES: undefined, S3_ENDPOINT: "https://s3.test", S3_BUCKET: "b", S3_REGION: "x",
  S3_ACCESS_KEY_ID: "a", S3_SECRET_ACCESS_KEY: "b", S3_FORCE_PATH_STYLE: "true", SHARED_SETTLE_MS: "0", MAX_VERSIONS: "100", VERSION_OVERHEAD_BYTES: "1000",
};

/** A namespace with `keys` keys of `versions` versions that expired, and what its clean-ups do. */
async function ended(mode: "on" | "move", keys: number, versions: number, fn: (t: { run: (limit?: number) => Promise<{ calls: number; next: number }>; left: () => number; stored: () => number; counted: () => Promise<number> }) => Promise<void>) {
  const ns = `clean${Date.now()}x${n++}`;
  (env as { SHARED_TABLES?: string }).SHARED_TABLES = mode;
  await runInDurableObject(env.SHARED!.getByName(ns), async (_o, state) => {
    const table = new SharedKeys(state as never, { ...settings, SHARED_TABLES: mode } as never) as any;
    const value = new TextEncoder().encode("x").buffer as ArrayBuffer;
    const far = Date.now() + 3600_000;
    await Promise.all(
      Array.from({ length: keys }, async (_, i) => {
        const key = `${ns}/k${String(i).padStart(3, "0")}`;
        for (let v = 0; v < versions; v++) await table.put(key, value, { expiresAt: far, storageLimit: null });
        await table.settle(key);
      }),
    );
    // Their time comes, k000 first.
    table.open.clear();
    for (const { id, key, data } of state.storage.sql.exec<{ id: number; key: string; data: string }>("SELECT id, key, data FROM keys").toArray()) {
      state.storage.sql.exec("UPDATE keys SET data = ?, wake = ? WHERE id = ?", JSON.stringify({ ...JSON.parse(data), e: 1 }), Number(key.slice(-3)) + 1, id);
    }
    const rows = () => state.storage.sql.exec<{ data: string }>("SELECT data FROM keys").toArray();
    try {
      await fn({
        run: async (limit = Infinity) => {
          calls = 0;
          allowed = limit;
          await table.alarm();
          allowed = Infinity;
          return { calls, next: ((await state.storage.getAlarm()) ?? Infinity) - Date.now() };
        },
        left: () => rows().length,
        stored: () => rows().reduce((sum, r) => sum + JSON.parse(r.data).v.length * 1001, 0),
        counted: async () => {
          await table.batch?.done;
          return (await table.stored(ns))?.used ?? (await env.USAGE!.getByName(ns).usage()).used;
        },
      });
    } finally {
      await state.storage.deleteAlarm();
    }
  });
}

describe("cleaning up ended keys", () => {
  beforeEach(() => {
    objects.clear();
    broken = "";
    allowed = Infinity;
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => s3(new Request(input, init)));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    (env as { SHARED_TABLES?: string }).SHARED_TABLES = "on";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const mode of ["on", "move"] as const) {
    it.each([
      [40, 1, 4],
      [12, 10, 4],
      [2, 100, 7],
    ])(`gets through %i keys of %i versions with 50 storage calls a run (${mode})`, async (keys, versions, runs) => {
      await ended(mode, keys, versions, async (t) => {
        for (let i = 0; i < runs && t.left() > 0; i++) {
          const before = t.stored();
          const { next } = await t.run(50);
          expect(t.stored()).toBeLessThan(before); // every run gets somewhere
          expect(await t.counted()).toBe(t.stored()); // and gives back exactly that much
          expect(next).toBeLessThanOrEqual(t.left() > 0 ? 10_000 : Infinity);
        }
        expect(t.left()).toBe(0);
        expect(objects.size).toBe(0);
      });
    });
  }

  it("does as much as it finds in one run where more calls are allowed", async () => {
    await ended("on", 150, 2, async (t) => {
      await t.run();
      expect(t.left()).toBe(0);
      expect(objects.size).toBe(0);
    });
  });

  it("isn't held up by keys that can't be cleaned", async () => {
    await ended("on", 30, 1, async (t) => {
      broken = "k00"; // the first ten
      for (let i = 0; i < 5; i++) expect((await t.run(50)).next).toBeLessThanOrEqual(10_000);
      expect(t.left()).toBe(10);
      // Nothing gets done any more: not so often, then.
      expect((await t.run(50)).next).toBeGreaterThan(50_000);
      broken = "";
      await t.run(50);
      expect(t.left()).toBe(0);
    });
  });
});
