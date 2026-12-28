import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { KeyObject } from "../src/key-object";
import { createTable, latestVersion, migrate, MIGRATIONS, type Migration } from "../src/schema";

let n = 0;
const fresh = () => `schema-${Date.now()}-${n++}`;
const stubFor = (key: string) => env.KEYS.getByName(key) as DurableObjectStub<KeyObject>;
const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

// The table as first released. Never changes: tables made then are still out there.
const CREATE_V1 = `CREATE TABLE versions (seq INTEGER PRIMARY KEY, version_id TEXT NOT NULL, etag TEXT NOT NULL,
  size INTEGER NOT NULL, content_type TEXT, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  storage_profile TEXT NOT NULL DEFAULT 'default', enc TEXT NOT NULL DEFAULT 'plain')`;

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
  it("records the latest version on new tables", async () => {
    expect(latestVersion()).toBe(1 + MIGRATIONS.length);
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(s.storage.kv.get("schema")).toBe(latestVersion());
    });
  });

  // Test migrations go on top of the real ones; tables start at the real latest version.
  const base = latestVersion();
  const plus = (...extra: Migration[]) => [...MIGRATIONS, ...extra];

  it("upgrades a version-1 table (no recorded version) through every migration", async () => {
    const key = fresh();
    await runInDurableObject(stubFor(key), (_i, s) => {
      // A table as first released, with a row, and no recorded version.
      s.storage.sql.exec(CREATE_V1);
      s.storage.sql.exec("INSERT INTO versions (version_id, etag, size, updated_at) VALUES ('v', 'e', 4, 1)");
      expect(migrate(s.storage)).toBe(1);
      expect(s.storage.kv.get("schema")).toBe(base);
      expect(columns(s)).toEqual(expect.arrayContaining(["dek", "blob_gen"]));
      const row = s.storage.sql.exec<{ size: number; blob_gen: number; dek: null }>("SELECT size, blob_gen, dek FROM versions").one();
      expect(row).toEqual({ size: 4, blob_gen: 0, dek: null });
      s.storage.sql.exec("DROP TABLE versions");
      s.storage.kv.delete("schema");
    });
  });

  it("upgrades an existing table step by step and keeps its data", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("kept"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(migrate(s.storage, plus(addNote, indexUpdated))).toBe(base);
      expect(s.storage.kv.get("schema")).toBe(base + 2);
      expect(columns(s)).toContain("note");
      const row = s.storage.sql.exec<{ note: string; size: number }>("SELECT note, size FROM versions").one();
      expect(row).toEqual({ note: "none", size: 4 });
      expect(migrate(s.storage, plus(addNote, indexUpdated))).toBe(base + 2); // already current: nothing runs
    });
    // The object still serves the key after the upgrade.
    expect(new TextDecoder().decode((await stubFor(key).get(key))!.value)).toBe("kept");
  });

  it("resumes from the recorded version", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      migrate(s.storage, plus(addNote));
      expect(migrate(s.storage, plus(addNote, indexUpdated))).toBe(base + 1); // addNote is not run again
      expect(s.storage.kv.get("schema")).toBe(base + 2);
    });
  });

  it("rolls a failed migration back entirely", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      expect(() => migrate(s.storage, plus(addNote, broken))).toThrow("boom");
      expect(columns(s)).not.toContain("note");
      expect(columns(s)).not.toContain("half");
      expect(s.storage.kv.get("schema")).toBe(base);
    });
  });

  it("refuses a table newer than the running build", async () => {
    const key = fresh();
    await stubFor(key).put(key, bytes("x"));
    await runInDurableObject(stubFor(key), (_i, s) => {
      migrate(s.storage, plus(addNote, indexUpdated));
      expect(() => migrate(s.storage, plus(addNote))).toThrow(
        new RegExp(`schema version ${base + 2}, newer than this build supports \\(${base + 1}\\)`),
      );
    });
  });

  it("makes a new table in one statement, the same as one upgraded through every migration", async () => {
    // Column by column, plus any indexes or triggers.
    const shape = (s: DurableObjectState) => ({
      columns: s.storage.sql.exec("SELECT * FROM pragma_table_info('versions')").toArray(),
      others: s.storage.sql.exec("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'versions' AND type <> 'table' ORDER BY name").toArray(),
    });
    const key = fresh();
    await runInDurableObject(stubFor(key), (_i, s) => {
      s.storage.sql.exec(CREATE_V1);
      migrate(s.storage);
      const upgraded = shape(s);
      s.storage.sql.exec("DROP TABLE versions");
      s.storage.kv.delete("schema");

      // Rows written: two for the table, whatever the number of migrations, and one for its version.
      let rows = 0;
      const sql = { exec: (q: string) => void (rows += s.storage.sql.exec(q).rowsWritten) } as unknown as SqlStorage;
      createTable({ sql, kv: s.storage.kv, transactionSync: (f) => s.storage.transactionSync(f) });
      expect(rows).toBe(2);
      expect(shape(s)).toEqual(upgraded);
      expect(migrate(s.storage)).toBe(latestVersion()); // nothing left to run
      s.storage.sql.exec("DROP TABLE versions");
      s.storage.kv.delete("schema");
    });
  });
});
