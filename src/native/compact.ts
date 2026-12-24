import type { StoreLayout } from "./types.js";
import { native } from "./binding.js";

// Each call opens the store itself and runs on a worker thread, because it can take minutes.

/** Reads the store's sizes and the layout of its per-branch membership tables, without changing it. */
export async function inspectStoreLayout(dbPath: string): Promise<StoreLayout> {
  return native.inspectStoreLayout(dbPath);
}

/** Rewrites one membership table in one transaction. Returns its rows, or null when there was nothing to do. */
export async function compactMembershipTable(dbPath: string, table: string): Promise<number | null> {
  const rows: number = await native.compactMembershipTable(dbPath, table);
  return rows < 0 ? null : rows;
}

/** Empties the WAL file into the database. False when another process keeps it in use. */
export async function truncateStoreWal(dbPath: string): Promise<boolean> {
  return native.truncateStoreWal(dbPath);
}

/** Rebuilds the database file without free pages. False when the WAL could not be emptied afterwards. */
export async function vacuumStore(dbPath: string): Promise<boolean> {
  return native.vacuumStore(dbPath);
}
