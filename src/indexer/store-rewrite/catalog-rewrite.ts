import { statSync } from "node:fs";
import { totalmem } from "node:os";

import { CatalogRewrite, readStoreAhead } from "../../native/index.js";
import { diskShortage, rewriteBytes, type ReadFreeBytes } from "./disk-space.js";

/**
 * Share of the per-branch rows from which the tables are copied without the
 * removed catalogs. At this share, on a 7.5 GB store in the OS cache, copying
 * took half as long as deleting. A somewhat smaller share could still gain a
 * little, but would send almost the whole tables through the WAL for it.
 */
const REWRITE_SHARE = 1 / 3;

export interface CatalogRemovalMethod {
  rewrite: boolean;
  reason: string;
}

/** Decides whether to remove catalogs with this many rows by rewriting the tables or by deleting rows. */
export async function chooseCatalogRemoval(
  dbPath: string,
  branches: readonly string[],
  removedRows: number,
  readFreeBytes?: ReadFreeBytes,
): Promise<CatalogRemovalMethod> {
  const { keptRows, bytes } = await CatalogRewrite.estimate(dbPath, branches);
  const share = removedRows / Math.max(1, removedRows + keptRows);
  if (share >= REWRITE_SHARE) {
    const shortage = await diskShortage("rewrite the per-branch tables", rewriteBytes(bytes), dbPath, readFreeBytes);
    if (shortage) return { rewrite: false, reason: shortage };
  }
  return {
    rewrite: share >= REWRITE_SHARE,
    reason: `The selected catalogs hold ${Math.round(share * 100)}% of the per-branch rows.`,
  };
}

/** Reads the store into the OS cache before many random reads, unless it is too large to stay there. */
export async function warmStoreCache(dbPath: string): Promise<void> {
  if (statSync(dbPath).size <= totalmem() / 2) await readStoreAhead(dbPath);
}
