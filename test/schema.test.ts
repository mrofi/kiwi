import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { KeyObject } from "../src/key-object";
import { createTable, latestVersion, migrate, MIGRATIONS, type Migration } from "../src/schema";

let n = 0;
const fresh = () => `schema-${Date.now()}-${n++}`;
const stubFor = (key: string) => env.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

// Two example migrations, the kinds a real one would be.
const addNote: Migration = (sql) => sql.exec("ALTER TABLE versions ADD COLUMN note TEXT NOT NULL DEFAULT 'none'");
const indexUpdated: Migration = (sql) => sql.exec("CREATE INDEX versions_updated ON versions (updated_at)");
const broken: Migration = (sql) => {
  sql.exec("ALTER TABLE versions ADD COLUMN half TEXT");
  throw new Error("boom");
};

const columns = (s: DurableObjectState) =>
  s.storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('versions')").toArray().map((c) => c.name);

describe("schema migrations", () => {
  it("ships at version 1 with no recorded version, so tables cost no extra row", async () => {
    expect(latestVersion()).toBe(1 + MIGRATIONS.length);
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(s.storage.kv.get("schema")).toBe(MIGRATIONS.length ? latestVersion() : undefined);
    });
  });

  it("upgrades an existing table step by step and keeps its data", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("kept"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(migrate(s.storage, [addNote, indexUpdated])).toBe(1);
      expect(s.storage.kv.get("schema")).toBe(3);
      expect(columns(s)).toContain("note");
      const row = s.storage.sql.exec<{ note: string; size: number }>("SELECT note, size FROM versions").one();
      expect(row).toEqual({ note: "none", size: 4 });
      expect(migrate(s.storage, [addNote, indexUpdated])).toBe(3); // already current: nothing runs
    });
    // The object still serves the key after the upgrade.
    expect(new TextDecoder().decode((await stubFor(key).get(key))!.value)).toBe("kept");
  });

  it("resumes from the recorded version", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      migrate(s.storage, [addNote]);
      expect(migrate(s.storage, [addNote, indexUpdated])).toBe(2); // addNote is not run again
      expect(s.storage.kv.get("schema")).toBe(3);
    });
  });

  it("rolls a failed migration back entirely", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(() => migrate(s.storage, [addNote, broken])).toThrow("boom");
      expect(columns(s)).not.toContain("note");
      expect(columns(s)).not.toContain("half");
      expect(s.storage.kv.get("schema")).toBeUndefined();
    });
  });

  it("refuses a table newer than the running build", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      migrate(s.storage, [addNote, indexUpdated]);
      expect(() => migrate(s.storage, [addNote])).toThrow(/schema version 3, newer than this build supports \(2\)/);
    });
  });

  it("creates new tables directly at the latest version", async () => {
    const key = fresh();
    await runInDurableObject(stubFor(key), (_i, s) => {
      createTable(s.storage, [addNote, indexUpdated]);
      expect(columns(s)).toContain("note");
      expect(s.storage.kv.get("schema")).toBe(3);
      s.storage.sql.exec("DROP TABLE versions");
      s.storage.kv.delete("schema");
    });
  });
});
