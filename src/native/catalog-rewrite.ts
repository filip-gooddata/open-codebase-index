import type { BranchCatalogRows, CatalogRewriteEstimate } from "./types.js";
import { native } from "./binding.js";

/**
 * Removes branch catalogs by copying the ones that stay into new tables, in one
 * write transaction that stays open until `commit` or `rollback`. The steps run
 * on worker threads, one at a time. A step that fails rolls everything back, and
 * so does a handle that is garbage-collected or a process that dies.
 */
export class CatalogRewrite {
  private readonly inner: any;

  constructor(dbPath: string) {
    this.inner = new native.CatalogRewrite(dbPath);
  }

  /** Counts, on a worker thread, what a rewrite without these branches would copy. */
  static async estimate(dbPath: string, branches: readonly string[]): Promise<CatalogRewriteEstimate> {
    return native.estimateCatalogRewrite(dbPath, branches);
  }

  /** Rewrites the store without these branches and returns the rows each of them had. */
  async start(branches: readonly string[]): Promise<BranchCatalogRows[]> {
    return this.inner.start(branches);
  }

  /** Puts removed branches back, at a cost that follows their own rows. */
  async restore(branches: readonly string[]): Promise<void> {
    await this.inner.restore(branches);
  }

  /** Deletes the metadata keys, sets `pendingKey` to "1" and commits. Returns how many of the keys existed. */
  async commit(metadataKeys: readonly string[], pendingKey: string): Promise<number> {
    return this.inner.commit(metadataKeys, pendingKey);
  }

  /** Does nothing after a commit or a failed step. */
  async rollback(): Promise<void> {
    await this.inner.rollback();
  }

  /** Makes the running step fail soon, and every later one at once. */
  cancel(): void {
    this.inner.cancel();
  }
}

/** Reads the database file once in order, on a worker thread, so that later random reads find it in the OS cache. */
export async function readStoreAhead(dbPath: string): Promise<void> {
  await native.readStoreAhead(dbPath);
}
