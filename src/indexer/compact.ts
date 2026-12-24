import type { MembershipTableLayout, StoreLayout } from "../native/index.js";

import { statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import * as path from "node:path";

import { compactMembershipTable, inspectStoreLayout, truncateStoreWal, vacuumStore } from "../native/index.js";

/** Free space a step has to leave beyond its own estimate: a tenth of it, and at least this. */
const DISK_MARGIN_BYTES = 256 * 1024 * 1024;

export interface StoreSizes {
  databaseBytes: number;
  walBytes: number;
  /** Space inside the database file that only VACUUM gives back. */
  freeBytes: number;
  tables: MembershipTableLayout[];
}

export interface CompactedTable {
  table: string;
  rows: number;
  elapsedMs: number;
}

export interface StoreCompactResult {
  applied: boolean;
  indexPath: string;
  before: StoreSizes;
  /** Null on a dry run. */
  after: StoreSizes | null;
  compacted: CompactedTable[];
  /** Null when VACUUM was not requested or did not finish. */
  vacuum: { elapsedMs: number } | null;
  /** Whether the WAL file is empty after the run; null on a dry run. */
  walTruncated: boolean | null;
  /** Why the run stopped before it finished. The store is intact and a new run goes on from there. */
  stopped: string | null;
  elapsedMs: number;
}

export interface StoreCompactOptions {
  vacuum: boolean;
  signal?: AbortSignal;
  /** Free bytes for this user on the volume of a directory. */
  readFreeBytes?: (directory: string) => Promise<number>;
}

async function readFreeBytesOf(directory: string): Promise<number> {
  const { bavail, bsize } = await statfs(directory);
  return bavail * bsize;
}

function storeSizes(dbPath: string, layout: StoreLayout): StoreSizes {
  return {
    databaseBytes: statSync(dbPath).size,
    walBytes: statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0,
    freeBytes: layout.freePages * layout.pageSize,
    tables: layout.tables,
  };
}

function liveBytes(layout: StoreLayout): number {
  return (layout.pageCount - layout.freePages) * layout.pageSize;
}

/** Says why there is not enough room for a step, or null when there is. */
async function diskShortage(
  step: string,
  neededBytes: number,
  dbPath: string,
  readFreeBytes: (directory: string) => Promise<number>,
): Promise<string | null> {
  const directory = path.dirname(dbPath);
  const required = neededBytes + Math.max(DISK_MARGIN_BYTES, neededBytes / 10);
  const free = await readFreeBytes(directory);
  if (free >= required) return null;
  return `Not enough disk space to ${step}: it needs about ${formatBytes(required)} on the volume of ${directory} `
    + `for the WAL and temporary files, and ${formatBytes(free)} is free.`;
}

/** The rewritten table goes through the WAL into the database file, and its indexes are sorted in temporary files. */
function rewriteBytes(table: MembershipTableLayout): number {
  return table.estimatedBytes * 3;
}

/** VACUUM writes the live data to a temporary file and again to the WAL. Both are on the store's volume. */
function vacuumBytes(live: number): number {
  return live * 2;
}

export async function planStoreCompact(dbPath: string): Promise<StoreCompactResult> {
  const startedAt = Date.now();
  const before = storeSizes(dbPath, await inspectStoreLayout(dbPath));
  return {
    applied: false,
    indexPath: path.dirname(dbPath),
    before,
    after: null,
    compacted: [],
    vacuum: null,
    walTruncated: null,
    stopped: null,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Rewrites every membership table that is not compact yet, one transaction per
 * table, then optionally VACUUMs. The caller holds the index mutation lease.
 * Each step runs on a worker thread, so the lease's owner stays responsive.
 */
export async function applyStoreCompact(dbPath: string, options: StoreCompactOptions): Promise<StoreCompactResult> {
  const startedAt = Date.now();
  const readFreeBytes = options.readFreeBytes ?? readFreeBytesOf;
  const layout = await inspectStoreLayout(dbPath);
  const result: StoreCompactResult = {
    applied: true,
    indexPath: path.dirname(dbPath),
    before: storeSizes(dbPath, layout),
    after: null,
    compacted: [],
    vacuum: null,
    walTruncated: false,
    stopped: null,
    elapsedMs: 0,
  };

  const run = async (): Promise<string | null> => {
    const pending = layout.tables.filter((table) => table.needsCompaction);
    if (options.vacuum) {
      // Rewriting first and then finding no room for VACUUM would leave the file larger than before.
      const saved = pending.reduce((sum, table) => sum + table.bytes - table.estimatedBytes, 0);
      const shortage = await diskShortage("VACUUM", vacuumBytes(liveBytes(layout) - saved), dbPath, readFreeBytes);
      if (shortage) return shortage;
    }
    for (const table of pending) {
      if (options.signal?.aborted) return "The run was cancelled.";
      const shortage = await diskShortage(`rewrite ${table.name}`, rewriteBytes(table), dbPath, readFreeBytes);
      if (shortage) return shortage;
      const tableStartedAt = Date.now();
      const rows = await compactMembershipTable(dbPath, table.name);
      // Keeps the WAL from growing by every table in turn. A reader may prevent it; that is reported at the end.
      await truncateStoreWal(dbPath);
      if (rows !== null) result.compacted.push({ table: table.name, rows, elapsedMs: Date.now() - tableStartedAt });
    }
    if (options.vacuum) {
      if (options.signal?.aborted) return "The run was cancelled.";
      const current = await inspectStoreLayout(dbPath);
      const shortage = await diskShortage("VACUUM", vacuumBytes(liveBytes(current)), dbPath, readFreeBytes);
      if (shortage) return shortage;
      const vacuumStartedAt = Date.now();
      await vacuumStore(dbPath);
      result.vacuum = { elapsedMs: Date.now() - vacuumStartedAt };
    }
    return null;
  };

  try {
    result.stopped = await run();
  } catch (error: unknown) {
    // Every step commits whole or rolls back, so what is left is a valid store to report on.
    result.stopped = error instanceof Error ? error.message : String(error);
  }
  result.walTruncated = await truncateStoreWal(dbPath).catch(() => false);
  result.after = storeSizes(dbPath, await inspectStoreLayout(dbPath));
  result.elapsedMs = Date.now() - startedAt;
  return result;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function formatSizes(label: string, sizes: StoreSizes): string[] {
  return [
    `${label}: database ${formatBytes(sizes.databaseBytes)} (${formatBytes(sizes.freeBytes)} free inside), WAL ${formatBytes(sizes.walBytes)}`,
    ...sizes.tables.map((table) => `  ${table.name}  ${formatBytes(table.bytes)}  ${table.needsCompaction
      ? `not compact, about ${formatBytes(table.estimatedBytes)} once rewritten`
      : "compact"}`),
  ];
}

export function formatStoreCompactResult(result: StoreCompactResult): string {
  const lines = [`Index: ${result.indexPath}`, ...formatSizes(result.applied ? "Before" : "Now", result.before)];
  const pending = result.before.tables.filter((table) => table.needsCompaction);
  if (!result.applied) {
    lines.push(pending.length > 0
      ? `Would rewrite: ${pending.map((table) => table.name).join(", ")}`
      : "Every table is compact already.");
    lines.push(pending.length > 0
      ? "Dry run. Re-run with --apply to rewrite them. The database file shrinks only with --apply --vacuum."
      : "Dry run. --apply --vacuum gives the free space inside the database file back.");
  }
  for (const { table, rows, elapsedMs } of result.compacted) {
    lines.push(`Rewrote ${table}: ${rows} rows in ${elapsedMs} ms`);
  }
  if (result.applied && pending.length === 0) lines.push("Every table was compact already.");
  if (result.vacuum) lines.push(`VACUUM: ${result.vacuum.elapsedMs} ms`);
  if (result.after) lines.push(...formatSizes("After", result.after));
  if (result.walTruncated === false) {
    lines.push("The WAL file could not be emptied because another process is using the store. "
      + "Its data is safe; run `ocbi compact --apply` again later to empty it.");
  }
  if (result.stopped) lines.push(`Stopped: ${result.stopped}`, "The store is intact. A new run goes on with what is left.");
  lines.push(`Elapsed: ${result.elapsedMs} ms`);
  return lines.join("\n");
}
