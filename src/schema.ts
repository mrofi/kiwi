/**
 * The versions table's schema and its migrations.
 *
 * Every key has its own Durable Object, and so its own table. Each one is
 * upgraded on its own, when the object next wakes: the constructor runs any
 * pending migrations, atomically, before the object serves a request.
 *
 * A new key's table is made at the latest version in one statement
 * (CREATE_LATEST): each statement that changes a table is a row written, and
 * every new key would pay for the whole history again.
 *
 * Adding a migration: append a function to MIGRATIONS and make the same change
 * in CREATE_LATEST (a test compares the two). Never edit or reorder a migration
 * that has been deployed, because tables already upgraded by it would not run
 * it again. Keep migrations cheap: they run on a key's first request after a
 * deploy, inside that request's latency.
 */

/** The table at the latest version, columns in the order the migrations added them. */
const CREATE_LATEST = `
  CREATE TABLE versions (
    seq          INTEGER PRIMARY KEY,
    version_id   TEXT    NOT NULL,
    etag         TEXT    NOT NULL,
    size         INTEGER NOT NULL,
    content_type TEXT,
    updated_at   INTEGER NOT NULL,
    deleted      INTEGER NOT NULL DEFAULT 0,
    storage_profile TEXT NOT NULL DEFAULT 'default',
    enc          TEXT    NOT NULL DEFAULT 'plain',
    dek          BLOB,
    blob_gen     INTEGER NOT NULL DEFAULT 0
  )`;

export type Migration = (sql: SqlStorage) => void;

/** MIGRATIONS[i] upgrades a table from schema version i + 1 to i + 2. Append only. Version 1 had the columns up to enc. */
export const MIGRATIONS: readonly Migration[] = [
  // v2, envelope encryption. dek: the version's data key, wrapped by the
  // master key (NULL for plain and legacy values). blob_gen: bumped each time
  // the bytes are re-encrypted to a new object (see versionPath).
  (sql) => {
    sql.exec("ALTER TABLE versions ADD COLUMN dek BLOB");
    sql.exec("ALTER TABLE versions ADD COLUMN blob_gen INTEGER NOT NULL DEFAULT 0");
  },
];

/** Where a table's schema version is kept. A table without one is at version 1. */
const VERSION_KEY = "schema";

type Storage = Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync">;

export const latestVersion = (migrations: readonly Migration[] = MIGRATIONS) => 1 + migrations.length;

/** Creates a new key's table at the latest schema version, and records that version. */
export function createTable(storage: Storage): void {
  storage.transactionSync(() => {
    storage.sql.exec(CREATE_LATEST);
    storage.kv.put(VERSION_KEY, latestVersion());
  });
}

/**
 * Brings an existing table up to the latest schema version, all steps in one
 * transaction: if a step fails, the table stays as it was and the error
 * surfaces. Returns the version the table was at.
 */
export function migrate(storage: Storage, migrations: readonly Migration[] = MIGRATIONS): number {
  const latest = latestVersion(migrations);
  const current = storage.kv.get<number>(VERSION_KEY) ?? 1;
  if (current > latest) {
    // An older build deployed over a newer one: refuse rather than misread the table.
    throw new Error(
      `kiwi: this key's table is at schema version ${current}, newer than this build supports (${latest}); deploy a newer Kiwi`,
    );
  }
  if (current < latest) {
    storage.transactionSync(() => {
      for (let v = current; v < latest; v++) migrations[v - 1](storage.sql);
      storage.kv.put(VERSION_KEY, latest);
    });
  }
  return current;
}
