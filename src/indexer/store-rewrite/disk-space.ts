import { statfs } from "node:fs/promises";
import * as path from "node:path";

/** Free space a step has to leave beyond its own estimate: a tenth of it, and at least this. */
const DISK_MARGIN_BYTES = 256 * 1024 * 1024;

/** Free bytes for this user on the volume of a directory. */
export type ReadFreeBytes = (directory: string) => Promise<number>;

export async function readFreeBytesOf(directory: string): Promise<number> {
  const { bavail, bsize } = await statfs(directory);
  return bavail * bsize;
}

/** Says why there is not enough room for a step, or null when there is. */
export async function diskShortage(
  step: string,
  neededBytes: number,
  dbPath: string,
  readFreeBytes: ReadFreeBytes = readFreeBytesOf,
): Promise<string | null> {
  const directory = path.dirname(dbPath);
  const required = neededBytes + Math.max(DISK_MARGIN_BYTES, neededBytes / 10);
  const free = await readFreeBytes(directory);
  if (free >= required) return null;
  return `Not enough disk space to ${step}: it needs about ${formatBytes(required)} on the volume of ${directory} `
    + `for the WAL and temporary files, and ${formatBytes(free)} is free.`;
}

/** Rewritten tables go through the WAL into the database file, and their indexes are sorted in temporary files. */
export function rewriteBytes(tableBytes: number): number {
  return tableBytes * 3;
}

export function formatBytes(bytes: number): string {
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
