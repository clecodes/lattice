import type { SQLiteDatabase } from "expo-sqlite";
import {
  createCachedLocalStore,
  DEFAULT_SETTINGS,
  type CeremonyRecord,
  type Draft,
  type LocalSnapshot,
  type LocalStore,
  type ProvisionRecord,
  type SavedGroup,
  type Settings,
} from "./local_store";

// The SQLite LocalStore adapter (07 M1a.3). A database file of its own, separate from the replica store, so
// device-local facts can never be mistaken for group facts. Written against the narrow LocalSqliteDb shape:
// expo-sqlite's SQLiteDatabase satisfies it on the device (checked below by the type system), and node:sqlite
// satisfies it in Core tests. No silent fallback: if the file cannot open or a row cannot be read, open
// rejects with the reason.

export const LOCAL_DB_NAME = "treehouse_local_v1.db";
const SCHEMA_VERSION = "1";

type Bind = string | number | null;

export interface LocalSqliteConn {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: Bind[]): Promise<unknown>;
  getAllAsync<T>(source: string, ...params: Bind[]): Promise<T[]>;
}

export interface LocalSqliteDb extends LocalSqliteConn {
  withExclusiveTransactionAsync(task: (txn: LocalSqliteConn) => Promise<void>): Promise<void>;
}

// expo-sqlite 58's SQLiteDatabase must fit this shape without a cast.
const fitsExpo: (db: SQLiteDatabase) => LocalSqliteDb = (db) => db;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta        (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS petname     (pubkey TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS draft       (thread TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS read_marker (thread TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (thread, id));
  CREATE TABLE IF NOT EXISTS setting     (key TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ceremony    (id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS group_config (key TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);
`;
// M2.2 added the ceremony and group_config tables. The change only adds tables, so schema_version stays "1":
// an M1 file opens unchanged and gains two empty tables.

function parseDraft(thread: string, json: string): Draft {
  const value = JSON.parse(json) as Draft;
  if (!value || typeof value.text !== "string") throw new Error(`local_store: unreadable draft for ${thread}`);
  if (value.editOf && (typeof value.editOf.root !== "string" || typeof value.editOf.latest !== "string"))
    throw new Error(`local_store: unreadable draft target for ${thread}`);
  return value;
}

const isText = (value: unknown) => typeof value === "string" && value.length > 0;

function parseCeremony(id: string, json: string): CeremonyRecord {
  const value = JSON.parse(json) as CeremonyRecord;
  if (!value || (value.side !== "joiner" && value.side !== "admin") || !isText(value.step) || !isText(value.recipient))
    throw new Error(`local_store: unreadable ceremony ${id}`);
  if (value.threads !== undefined && (!Array.isArray(value.threads) || !value.threads.every(isText)))
    throw new Error(`local_store: unreadable ceremony threads ${id}`);
  return value;
}

const routeOk = (r: SavedGroup["routes"][number] | undefined) =>
  !!r && isText(r.replica) && isText(r.url) && isText(r.expectedPeerRealm) && isText(r.expectedPeerPubkey) &&
  (r.product === "Treehouse.Space" || r.product === "Treehouse.Thread");

function parseGroup(json: string): SavedGroup {
  const value = JSON.parse(json) as SavedGroup;
  if (!value || !isText(value.localRealm) || !isText(value.space) || !Array.isArray(value.routes) || !value.routes.every(routeOk))
    throw new Error("local_store: unreadable saved group");
  return value;
}

/**
 * The demo start record (row 641), stored in group_config under key 'provision' (no schema change: a loader that
 * reads only key 'group' never sees it). Checked for shape only; what its step means is the demo saga's.
 */
function parseProvision(json: string): ProvisionRecord {
  const value = JSON.parse(json) as ProvisionRecord;
  const optionalText = (v: unknown) => v === undefined || isText(v);
  const optionalFrames = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((f) => f !== null && typeof f === "object" && !Array.isArray(f)));
  const optionalSlot = (v: unknown) => v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v > 0);
  if (
    !value ||
    !isText(value.step) ||
    !isText(value.founder) ||
    !isText(value.origin) ||
    typeof value.name !== "string" ||
    !isText(value.spaceNonce) ||
    !isText(value.threadNonce) ||
    !optionalText(value.spaceReplica) ||
    !optionalText(value.threadReplica) ||
    !optionalText(value.threadRoot) ||
    !optionalFrames(value.spaceFrames) ||
    !optionalFrames(value.threadFrames) ||
    (value.spaceRoute !== undefined && !routeOk(value.spaceRoute)) ||
    (value.threadRoute !== undefined && !routeOk(value.threadRoute)) ||
    !optionalSlot(value.spaceSlot) ||
    !optionalSlot(value.threadSlot) ||
    (value.spaceClaimSent !== undefined && typeof value.spaceClaimSent !== "boolean")
  )
    throw new Error("local_store: unreadable start record");
  return value;
}

/** Opens the LocalStore over an already-open database: creates the schema, then loads every row. */
export async function openSqliteLocalStore(db: LocalSqliteDb): Promise<LocalStore> {
  await db.execAsync(SCHEMA);
  const version = await db.getAllAsync<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
  if (version.length === 0) await db.runAsync("INSERT INTO meta (key, value) VALUES ('schema_version', ?)", SCHEMA_VERSION);
  else if (version[0]!.value !== SCHEMA_VERSION)
    throw new Error(`local_store: unsupported schema_version ${version[0]!.value}`);

  const snapshot: LocalSnapshot = { petnames: {}, drafts: {}, read: {}, settings: {}, ceremonies: {}, group: null, provision: null };
  for (const row of await db.getAllAsync<{ pubkey: string; name: string }>("SELECT pubkey, name FROM petname"))
    snapshot.petnames[row.pubkey] = row.name;
  for (const row of await db.getAllAsync<{ thread: string; json: string }>("SELECT thread, json FROM draft"))
    snapshot.drafts[row.thread] = parseDraft(row.thread, row.json);
  for (const row of await db.getAllAsync<{ thread: string; id: string }>("SELECT thread, id FROM read_marker"))
    (snapshot.read[row.thread] ??= []).push(row.id);
  for (const row of await db.getAllAsync<{ key: string; json: string }>("SELECT key, json FROM setting")) {
    if (!(row.key in DEFAULT_SETTINGS)) continue; // a setting a newer build wrote; keep it, ignore it
    const value = JSON.parse(row.json) as unknown;
    const key = row.key as keyof Settings;
    if (typeof value !== typeof DEFAULT_SETTINGS[key] || value === null || Array.isArray(value))
      throw new Error(`local_store: unreadable setting ${row.key}`);
    (snapshot.settings as Record<string, unknown>)[key] = value;
  }

  for (const row of await db.getAllAsync<{ id: string; json: string }>("SELECT id, json FROM ceremony"))
    snapshot.ceremonies![row.id] = parseCeremony(row.id, row.json);
  for (const row of await db.getAllAsync<{ key: string; json: string }>("SELECT key, json FROM group_config WHERE key = 'group'"))
    snapshot.group = parseGroup(row.json);
  for (const row of await db.getAllAsync<{ key: string; json: string }>("SELECT key, json FROM group_config WHERE key = 'provision'"))
    snapshot.provision = parseProvision(row.json);

  return createCachedLocalStore(snapshot, {
    async putPetname(pubkey, name) {
      if (name === null) await db.runAsync("DELETE FROM petname WHERE pubkey = ?", pubkey);
      else
        await db.runAsync(
          "INSERT INTO petname (pubkey, name) VALUES (?, ?) ON CONFLICT(pubkey) DO UPDATE SET name = excluded.name",
          pubkey,
          name,
        );
    },
    async putDraft(thread, draft) {
      if (draft === null) await db.runAsync("DELETE FROM draft WHERE thread = ?", thread);
      else
        await db.runAsync(
          "INSERT INTO draft (thread, json) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET json = excluded.json",
          thread,
          JSON.stringify(draft),
        );
    },
    async addRead(thread, ids) {
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const id of ids) await txn.runAsync("INSERT OR IGNORE INTO read_marker (thread, id) VALUES (?, ?)", thread, id);
      });
    },
    async putSetting(key, value) {
      await db.runAsync(
        "INSERT INTO setting (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
        key,
        JSON.stringify(value),
      );
    },
    async putCeremony(id, record) {
      if (record === null) await db.runAsync("DELETE FROM ceremony WHERE id = ?", id);
      else
        await db.runAsync(
          "INSERT INTO ceremony (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
          id,
          JSON.stringify(record),
        );
    },
    async putGroup(group) {
      if (group === null) await db.runAsync("DELETE FROM group_config WHERE key = 'group'");
      else
        await db.runAsync(
          "INSERT INTO group_config (key, json) VALUES ('group', ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
          JSON.stringify(group),
        );
    },
    async putProvision(record) {
      if (record === null) await db.runAsync("DELETE FROM group_config WHERE key = 'provision'");
      else
        await db.runAsync(
          "INSERT INTO group_config (key, json) VALUES ('provision', ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
          JSON.stringify(record),
        );
    },
  });
}

/** The device adapter: opens the local database file with expo-sqlite. Rejects if it cannot open. */
export async function openExpoLocalStore(): Promise<LocalStore> {
  const { openDatabaseAsync } = await import("expo-sqlite");
  const db = await openDatabaseAsync(LOCAL_DB_NAME);
  try {
    await db.execAsync("PRAGMA journal_mode = WAL;");
    return await openSqliteLocalStore(fitsExpo(db));
  } catch (error) {
    // Nothing owns the handle yet, and the caller forgets a failed open so Reconnect can open again: close it
    // here, or every retry holds one more native handle. A failed close never replaces the setup error. (The
    // replica adapter's closeOnSetupFailure does the same; src/local imports nothing outside itself.)
    await db.closeAsync().catch(() => undefined);
    throw error;
  }
}
