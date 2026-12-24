import { execFileSync, spawnSync } from "child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseCbiCommandArgs, runCbiCli } from "../src/adapters/cbi.js";
import { resetRepositoryRoutesForTests } from "../src/config/repository-route.js";
import { parseConfig } from "../src/config/schema.js";
import { parseWorktreeList } from "../src/git/worktree-catalogs.js";
import { batchBranchPruneCatalogs, BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY, planBranchPrune } from "../src/indexer/branch-prune.js";
import type { HostMode } from "../src/config/host.js";
import { Indexer } from "../src/indexer/index.js";
import { acquireIndexLock, IndexLockContentionError, releaseIndexLock } from "../src/indexer/index-lock.js";
import { CatalogRewrite, Database, hashContent, inspectStoreLayout } from "../src/native/index.js";
import { chooseCatalogRemoval } from "../src/indexer/store-rewrite/catalog-rewrite.js";
import { createMcpServer } from "../src/mcp-server.js";
import { stopBackgroundWorker } from "../src/utils/background-worker.js";
import { OperationCancelledError } from "../src/utils/operation-control.js";
import { restoreRowidLayout } from "./helpers/rowid-layout.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

const config = parseConfig({
  embeddingProvider: "custom",
  customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
  indexing: { watchFiles: false, autoGc: false },
});

describe("parseWorktreeList", () => {
  it("names branches verbatim, detached HEADs by seven-character SHA, and skips bare entries", () => {
    const sha1 = "0123456789abcdef0123456789abcdef01234567";
    const sha256 = "fedcba9876543210".repeat(4);
    const output = [
      "worktree /repo.git", "bare", "",
      "worktree /repo", `HEAD ${sha1}`, "branch refs/heads/main", "",
      "worktree /wt/feature", `HEAD ${sha1}`, "branch refs/heads/feature/a/b", "locked", "",
      "worktree /wt/detached", `HEAD ${sha1}`, "detached", "prunable gitdir file points to non-existent location", "",
      "worktree /wt/sha256", `HEAD ${sha256}`, "detached", "",
      "worktree /wt/odd", "HEAD zz", "",
      "",
    ].join("\0");

    expect(parseWorktreeList(output)).toEqual([
      { path: "/repo", identity: "main" },
      { path: "/wt/feature", identity: "feature/a/b" },
      { path: "/wt/detached", identity: "0123456" },
      { path: "/wt/sha256", identity: "fedcba9" },
      { path: "/wt/odd", identity: null },
    ]);
  });
});

describe("Indexer.pruneBranchCatalogs", () => {
  let tempDir: string;
  let repo: string;
  let indexPath: string;
  let dbPath: string;
  let detachedKey: string;
  const openIndexers: Indexer[] = [];

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "branch-prune-")));
    repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["branch", "feature"]);
    git(repo, ["worktree", "add", path.join(tempDir, "wt-feature"), "feature"]);
    git(repo, ["worktree", "add", "--detach", path.join(tempDir, "wt-detached"), "HEAD"]);
    detachedKey = git(repo, ["rev-parse", "HEAD"]).slice(0, 7);

    indexPath = path.join(repo, ".opencode", "index");
    fs.mkdirSync(indexPath, { recursive: true });
    dbPath = path.join(indexPath, "codebase.db");
    new Database(dbPath).close();
  });

  afterEach(async () => {
    resetRepositoryRoutesForTests();
    for (const indexer of openIndexers.splice(0)) await indexer.close();
    vi.restoreAllMocks();
    // Git and indexer teardown can still be flushing into the repo, so removal can lose the race with ENOTEMPTY.
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function createIndexer(): Indexer {
    const indexer = new Indexer(repo, config, "opencode");
    openIndexers.push(indexer);
    return indexer;
  }

  function sql(statements: string): void {
    const db = new DatabaseSync(dbPath);
    db.exec(statements);
    db.close();
  }

  function count(query: string): number {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(query).get() as { n: number };
    db.close();
    return row.n;
  }

  function seedCatalog(branch: string, shared = true): void {
    const own = `${branch}-only`;
    sql(`
      INSERT OR IGNORE INTO embeddings (content_hash, embedding, chunk_text, model, created_at)
        VALUES ('h-shared', x'00', 'shared', 'm', 0), ('h-${own}', x'00', '${own}', 'm', 0);
      INSERT OR IGNORE INTO chunks (chunk_id, content_hash, file_path, start_line, end_line, language)
        VALUES ('c-shared', 'h-shared', 'a.ts', 1, 1, 'typescript'), ('c-${own}', 'h-${own}', 'a.ts', 2, 2, 'typescript');
      INSERT OR IGNORE INTO symbols (id, file_path, name, kind, start_line, start_col, end_line, end_col, language)
        VALUES ('s-shared', 'a.ts', 'shared', 'function', 1, 0, 1, 1, 'typescript'),
               ('s-${own}', 'a.ts', '${own}', 'function', 2, 0, 2, 1, 'typescript');
      INSERT OR IGNORE INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, line, col, is_resolved)
        VALUES ('e-${own}', 's-${own}', 'shared', 's-shared', 'Call', 2, 0, 1);
      INSERT INTO branch_chunks (branch, chunk_id) VALUES ('${branch}', 'c-${own}');
      INSERT INTO branch_symbols (branch, symbol_id) VALUES ('${branch}', 's-${own}');
      INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES ('${branch}', 'e-${own}', 's-shared', 1);
      INSERT INTO metadata (key, value) VALUES ('index.branchCommit.${hashContent(branch).slice(0, 24)}', 'abc');
      INSERT INTO metadata (key, value) VALUES ('index.symbolExtractorVersion.${hashContent(branch).slice(0, 24)}', '1');
    `);
    if (shared) {
      sql(`
        INSERT INTO branch_chunks (branch, chunk_id) VALUES ('${branch}', 'c-shared');
        INSERT INTO branch_symbols (branch, symbol_id) VALUES ('${branch}', 's-shared');
      `);
    }
    const namespace = hashContent(branch).slice(0, 16);
    fs.writeFileSync(path.join(indexPath, `file-hashes.${namespace}.json`), "{}");
    fs.writeFileSync(path.join(indexPath, `file-dependencies.${namespace}.json`), "{}");
    fs.writeFileSync(path.join(indexPath, `failed-batches.${namespace}.json`), "");
  }

  function seedStore(): void {
    for (const branch of ["main", "feature", detachedKey, "gone", "pr/42"]) seedCatalog(branch);
  }

  function catalogRows(branch: string): number {
    return count(`SELECT
      (SELECT COUNT(*) FROM branch_chunks WHERE branch = '${branch}')
      + (SELECT COUNT(*) FROM branch_symbols WHERE branch = '${branch}')
      + (SELECT COUNT(*) FROM branch_call_edges WHERE branch = '${branch}') AS n`);
  }

  function sidecarCount(branch: string): number {
    const namespace = hashContent(branch).slice(0, 16);
    return fs.readdirSync(indexPath).filter((name) => name.includes(`.${namespace}.`)).length;
  }

  it("lists stale catalogs with per-table rows on a dry run and changes nothing", async () => {
    seedStore();
    const result = await createIndexer().pruneBranchCatalogs();

    expect(result.applied).toBe(false);
    expect(result.catalogCount).toBe(5);
    expect(result.liveCatalogCount).toBe(3);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "pr/42"]);
    expect(result.catalogs[0].rows).toEqual({ branchChunks: 2, branchSymbols: 2, branchCallEdges: 1, branchCallEdgesStale: 0 });
    expect(result.catalogs[0].sidecars).toHaveLength(3);
    expect(result.removed).toBeNull();
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(3);
    expect(fs.existsSync(path.join(indexPath, "indexing.lock"))).toBe(false);
  });

  it("removes stale catalogs, their metadata and sidecars, then collects orphans", async () => {
    seedStore();
    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.applied).toBe(true);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "pr/42"]);
    expect(result.removed).toEqual({
      branchChunks: 4, branchSymbols: 4, branchCallEdges: 2, branchCallEdgesStale: 0, metadata: 4, sidecars: 6,
    });
    expect(result.gc).toEqual({ symbols: 2, callEdges: 0, chunks: 2, embeddings: 2 });
    for (const branch of ["gone", "pr/42"]) {
      expect(catalogRows(branch)).toBe(0);
      expect(sidecarCount(branch)).toBe(0);
    }
    for (const branch of ["main", "feature", detachedKey]) {
      expect(catalogRows(branch)).toBe(5);
      expect(sidecarCount(branch)).toBe(3);
    }
    expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'index.branchCommit.%'")).toBe(3);
    expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id = 'c-shared'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id = 'c-gone-only'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM call_edges WHERE id = 'e-main-only'")).toBe(1);
    expect(fs.existsSync(path.join(indexPath, "indexing.lock"))).toBe(false);

    const again = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(again.catalogs).toEqual([]);
  });

  it("refuses explicit keys of checked-out worktrees, including a detached HEAD, and applies none of the request", async () => {
    seedStore();
    const result = await createIndexer().pruneBranchCatalogs({ keys: ["feature", detachedKey, "gone"], apply: true });

    expect(result.applied).toBe(false);
    expect(result.refused).toEqual([
      { key: "feature", reason: "catalog of a checked-out worktree" },
      { key: detachedKey, reason: "catalog of a checked-out worktree" },
    ]);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone"]);
    expect(result.removed).toBeNull();
    expect(catalogRows("feature")).toBe(5);
    expect(catalogRows(detachedKey)).toBe(5);
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(3);
  });

  it("prunes explicitly named catalogs only", async () => {
    seedStore();
    const result = await createIndexer().pruneBranchCatalogs({ keys: ["gone", "never-indexed"], apply: true });

    expect(result.applied).toBe(true);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "never-indexed"]);
    expect(catalogRows("gone")).toBe(0);
    expect(catalogRows("pr/42")).toBe(5);
  });

  it("lists and prunes a catalog left only in the call-edge overlay", async () => {
    seedStore();
    sql("INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES ('edges-only', 'e-main-only', NULL, 0);");

    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["edges-only", "gone", "pr/42"]);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges WHERE branch = 'edges-only'")).toBe(0);
  });

  function seedOverlayOnlyCatalogInMarker3Store(branch: string): void {
    seedStore();
    seedCatalog(branch, false);
    // A gd.3 store: no GC queue or delete triggers, so dropping membership queues nothing,
    // and the next writable open sweeps the overlay row no member of the branch holds.
    sql(`
      DROP TRIGGER branch_call_edges_edge_deleted;
      DROP TRIGGER branch_call_edges_member_deleted;
      DROP TABLE branch_call_edges_pending_gc;
      UPDATE metadata SET value = '3' WHERE key = 'branch_call_edges_version';
      DELETE FROM branch_chunks WHERE branch = '${branch}';
      DELETE FROM branch_symbols WHERE branch = '${branch}';
    `);
  }

  function overlayVersion(): string {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT value FROM metadata WHERE key = 'branch_call_edges_version'").get() as { value: string };
    db.close();
    return row.value;
  }

  it("prunes an overlay-only catalog of a store the prune's own open upgrades", async () => {
    seedOverlayOnlyCatalogInMarker3Store("edges-only");

    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.applied).toBe(true);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["edges-only", "gone", "pr/42"]);
    expect(overlayVersion()).toBe("4");
    expect(catalogRows("edges-only")).toBe(0);
    expect(sidecarCount("edges-only")).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key LIKE '%.${hashContent("edges-only").slice(0, 24)}'`)).toBe(0);
  });

  it("leaves an older store untouched when it refuses a request", async () => {
    seedOverlayOnlyCatalogInMarker3Store("edges-only");

    const result = await createIndexer().pruneBranchCatalogs({ keys: ["edges-only", "feature"], apply: true });

    expect(result.applied).toBe(false);
    expect(result.refused).toEqual([{ key: "feature", reason: "catalog of a checked-out worktree" }]);
    expect(overlayVersion()).toBe("3");
    expect(catalogRows("edges-only")).toBe(1);
    expect(sidecarCount("edges-only")).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key LIKE '%.${hashContent("edges-only").slice(0, 24)}'`)).toBe(2);
  });

  it("keeps a catalog whose worktree is checked out while the prune plans", async () => {
    seedStore();
    git(repo, ["branch", "gone"]);
    const original = Database.prototype.countBranchCatalogRows;
    vi.spyOn(Database.prototype, "countBranchCatalogRows").mockImplementation(function (this: Database, ...args) {
      git(repo, ["worktree", "add", path.join(tempDir, "wt-gone"), "gone"]);
      return original.apply(this, args);
    });

    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.applied).toBe(true);
    expect(result.refused).toEqual([{ key: "gone", reason: "checked out while pruning" }]);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["pr/42"]);
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key = 'index.branchCommit.${hashContent("gone").slice(0, 24)}'`)).toBe(1);
    expect(catalogRows("pr/42")).toBe(0);
  });

  it("refuses explicit keys outside this project in a global index", () => {
    seedStore();
    const database = Database.openReadOnly(dbPath);
    try {
      const plan = planBranchPrune({
        database,
        indexPath,
        liveKeys: new Set(),
        keys: ["gone", "pr/42"],
        candidateKeyFilter: (key) => key === "pr/42",
      });
      expect(plan.refused).toEqual([{ key: "gone", reason: "catalog of another project in this global index" }]);
      // Prepared global catalogs namespace their sidecars too; unsuffixed shared files never match.
      expect(plan.catalogs.map((catalog) => catalog.key)).toEqual(["pr/42"]);
      expect(plan.catalogs[0].sidecars).toHaveLength(3);
    } finally {
      database.close();
    }
  });

  it("prunes a detached-HEAD catalog once its worktree is gone", async () => {
    seedStore();
    git(repo, ["worktree", "remove", path.join(tempDir, "wt-detached")]);
    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.catalogs.map((catalog) => catalog.key).sort()).toEqual([detachedKey, "gone", "pr/42"].sort());
    expect(catalogRows(detachedKey)).toBe(0);
    expect(catalogRows("feature")).toBe(5);
  });

  it("handles a store written before the branch call-edge overlay", async () => {
    seedStore();
    sql("DROP TRIGGER IF EXISTS branch_call_edges_legacy_write; DROP TABLE branch_call_edges_stale; DROP TABLE branch_call_edges; DELETE FROM metadata WHERE key = 'branch_call_edges_version';");

    const dryRun = await createIndexer().pruneBranchCatalogs();
    expect(dryRun.catalogs.map((catalog) => catalog.rows)).toEqual([
      { branchChunks: 2, branchSymbols: 2, branchCallEdges: 0, branchCallEdgesStale: 0 },
      { branchChunks: 2, branchSymbols: 2, branchCallEdges: 0, branchCallEdgesStale: 0 },
    ]);

    const applied = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(applied.removed).toMatchObject({ branchChunks: 4, branchSymbols: 4 });
    expect(count("SELECT COUNT(*) AS n FROM branch_chunks WHERE branch IN ('gone', 'pr/42')")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM branch_chunks WHERE branch = 'main'")).toBe(2);
  });

  it("removes stale-edge rows a 0.34.0-era writer left for a pruned catalog only", async () => {
    seedStore();
    sql("INSERT INTO branch_symbols (branch, symbol_id) VALUES ('gone', 's-main-only');");
    // A 0.34.0 writer has no branch and rewrites the shared row in place.
    sql(`INSERT OR REPLACE INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, line, col, is_resolved)
      VALUES ('e-main-only', 's-main-only', 'shared', NULL, 'Call', 2, 0, 0);`);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges_stale WHERE branch = 'gone'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges_stale WHERE branch = 'main'")).toBe(1);

    const result = await createIndexer().pruneBranchCatalogs({ keys: ["gone"], apply: true });

    expect(result.catalogs[0].rows).toEqual({ branchChunks: 2, branchSymbols: 3, branchCallEdges: 2, branchCallEdgesStale: 1 });
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges_stale WHERE branch = 'gone'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges_stale WHERE branch = 'main'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges WHERE branch = 'main'")).toBe(1);
  });

  it("fails without changes while another writer holds the index lock", async () => {
    seedStore();
    const lease = acquireIndexLock(indexPath, "index");
    try {
      await expect(createIndexer().pruneBranchCatalogs({ apply: true })).rejects.toBeInstanceOf(IndexLockContentionError);
    } finally {
      releaseIndexLock(lease);
    }
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(3);
  });

  it("holds the index lock while it deletes", async () => {
    seedStore();
    const owners: unknown[] = [];
    const original = Database.prototype.deleteBranchCatalogs;
    vi.spyOn(Database.prototype, "deleteBranchCatalogs").mockImplementation(function (this: Database, ...args) {
      owners.push(JSON.parse(fs.readFileSync(path.join(indexPath, "indexing.lock", "owner.json"), "utf8")));
      return original.apply(this, args);
    });

    await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(owners).toEqual([expect.objectContaining({ operation: "prune", pid: process.pid })]);
    expect(fs.existsSync(path.join(indexPath, "indexing.lock"))).toBe(false);
  });

  function deleteSpyAddingWorktree(branch: string): void {
    git(repo, ["branch", branch]);
    const original = Database.prototype.deleteBranchCatalogs;
    let added = false;
    vi.spyOn(Database.prototype, "deleteBranchCatalogs").mockImplementation(function (this: Database, ...args) {
      const pruned = original.apply(this, args);
      if (!added) {
        added = true;
        git(repo, ["worktree", "add", path.join(tempDir, `wt-${branch}`), branch]);
      }
      return pruned;
    });
  }

  it("rolls back and keeps a catalog checked out after the deletes, before the commit", async () => {
    seedStore();
    deleteSpyAddingWorktree("gone");

    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.applied).toBe(true);
    expect(result.refused).toEqual([{ key: "gone", reason: "checked out while pruning" }]);
    expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["pr/42"]);
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(3);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key = 'index.branchCommit.${hashContent("gone").slice(0, 24)}'`)).toBe(1);
    expect(catalogRows("pr/42")).toBe(0);
  });

  it("applies none of an explicit request when one key is checked out before the commit", async () => {
    seedStore();
    deleteSpyAddingWorktree("gone");

    const result = await createIndexer().pruneBranchCatalogs({ keys: ["gone", "pr/42"], apply: true });

    expect(result.applied).toBe(false);
    expect(result.refused).toEqual([{ key: "gone", reason: "checked out while pruning" }]);
    expect(result.removed).toBeNull();
    expect(catalogRows("gone")).toBe(5);
    expect(catalogRows("pr/42")).toBe(5);
    expect(sidecarCount("pr/42")).toBe(3);
  });

  it("keeps an older store's overlay-only catalog when a late checkout refuses the request", async () => {
    seedOverlayOnlyCatalogInMarker3Store("edges-only");
    deleteSpyAddingWorktree("gone");

    const result = await createIndexer().pruneBranchCatalogs({ keys: ["edges-only", "gone"], apply: true });

    expect(result.applied).toBe(false);
    expect(result.refused).toEqual([{ key: "gone", reason: "checked out while pruning" }]);
    expect(catalogRows("edges-only")).toBe(1);
    vi.restoreAllMocks();
    const retry = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(retry.catalogs.map((catalog) => catalog.key)).toEqual(["edges-only", "pr/42"]);
    expect(catalogRows("edges-only")).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key LIKE '%.${hashContent("edges-only").slice(0, 24)}'`)).toBe(0);
  });

  it("keeps an older store's overlay-only catalog for a retry when the run stops before its commit", async () => {
    seedOverlayOnlyCatalogInMarker3Store("edges-only");
    const commit = vi.spyOn(Database.prototype, "commitWriteTransaction").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });

    await expect(createIndexer().pruneBranchCatalogs({ keys: ["edges-only"], apply: true })).rejects.toThrow("interrupted");
    expect(catalogRows("edges-only")).toBe(1);
    commit.mockRestore();

    const retry = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(retry.catalogs.map((catalog) => catalog.key)).toEqual(["edges-only", "gone", "pr/42"]);
    expect(catalogRows("edges-only")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM branch_call_edges_pending_gc")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key = 'branch_call_edges_sweep_pending'")).toBe(0);
  });

  it("leaves the catalog for a retry when the run stops after removing sidecars", async () => {
    seedStore();
    const commit = vi.spyOn(Database.prototype, "commitWriteTransaction").mockImplementationOnce(() => {
      throw new Error("interrupted");
    });

    await expect(createIndexer().pruneBranchCatalogs({ keys: ["gone"], apply: true })).rejects.toThrow("interrupted");
    expect(catalogRows("gone")).toBe(5);
    expect(sidecarCount("gone")).toBe(0);
    commit.mockRestore();

    const retry = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(retry.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "pr/42"]);
    expect(catalogRows("gone")).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key = 'index.branchCommit.${hashContent("gone").slice(0, 24)}'`)).toBe(0);
  });

  it("reads worktrees of the project's repository even when GIT_DIR names another", async () => {
    seedStore();
    const other = path.join(tempDir, "other");
    fs.mkdirSync(other);
    git(other, ["init", "-b", "main"]);
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      const result = await createIndexer().pruneBranchCatalogs();
      expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "pr/42"]);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });

  it("refuses to apply while an interrupted writer's recovery is pending, and keeps its marker", async () => {
    seedStore();
    const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexPath, "indexing.lock");
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: child.pid,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "index",
      token: "11111111-1111-4111-8111-111111111111",
    }));

    await expect(createIndexer().pruneBranchCatalogs({ apply: true })).rejects.toThrow(/recovery pending/);
    expect(catalogRows("gone")).toBe(5);
    expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock.recovery."))).toBe(true);
  });

  it("resumes after a prune that died between its commit and the orphan collection", async () => {
    seedStore();
    sql("DELETE FROM branch_chunks WHERE branch = 'gone'; DELETE FROM branch_symbols WHERE branch = 'gone'; DELETE FROM branch_call_edges WHERE branch = 'gone';");
    const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexPath, "indexing.lock");
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: child.pid,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "prune",
      token: "22222222-2222-4222-8222-222222222222",
    }));

    const result = await createIndexer().pruneBranchCatalogs({ apply: true });

    expect(result.applied).toBe(true);
    expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id = 'c-gone-only'")).toBe(0);
    expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock"))).toBe(false);
  });

  function leaveDeadPruneOwner(token: string): void {
    const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const lockPath = path.join(indexPath, "indexing.lock");
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({
      pid: child.pid,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
      operation: "prune",
      token,
    }));
  }

  it("finishes an interrupted prune's orphan collection before refusing a request", async () => {
    seedStore();
    sql(`DELETE FROM branch_chunks WHERE branch = 'gone'; DELETE FROM branch_symbols WHERE branch = 'gone'; DELETE FROM branch_call_edges WHERE branch = 'gone';
      INSERT INTO metadata (key, value) VALUES ('${BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY}', '1');`);
    leaveDeadPruneOwner("33333333-3333-4333-8333-333333333333");

    const refused = await createIndexer().pruneBranchCatalogs({ keys: ["main"], apply: true });

    expect(refused.applied).toBe(false);
    expect(refused.refused).toEqual([{ key: "main", reason: "catalog of a checked-out worktree" }]);
    expect(refused.gc).toMatchObject({ chunks: 1, symbols: 1 });
    expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id = 'c-gone-only'")).toBe(0);
    expect(catalogRows("main")).toBe(5);
    expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock"))).toBe(false);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key = '${BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY}'`)).toBe(0);
  });

  it("keeps an older store's overlay-only catalog when a request after a prune that died before its commit is refused", async () => {
    seedOverlayOnlyCatalogInMarker3Store("edges-only");
    // The overlay edge's caller stays indexed elsewhere, so only the install's sweep can remove the row.
    sql("INSERT INTO branch_symbols (branch, symbol_id) VALUES ('pr/42', 's-edges-only-only');");
    // The dead prune's writable open installed the queue and left its sweep pending.
    new Database(dbPath).close();
    expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key = 'branch_call_edges_sweep_pending'")).toBe(1);
    leaveDeadPruneOwner("44444444-4444-4444-8444-444444444444");

    const refused = await createIndexer().pruneBranchCatalogs({ keys: ["edges-only", "main"], apply: true });

    expect(refused.applied).toBe(false);
    expect(refused.refused).toEqual([{ key: "main", reason: "catalog of a checked-out worktree" }]);
    expect(refused.gc).toBeNull();
    expect(catalogRows("edges-only")).toBe(1);

    const retry = await createIndexer().pruneBranchCatalogs({ apply: true });
    expect(retry.catalogs.map((catalog) => catalog.key)).toEqual(["edges-only", "gone", "pr/42"]);
    expect(catalogRows("edges-only")).toBe(0);
    expect(sidecarCount("edges-only")).toBe(0);
    expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key LIKE '%.${hashContent("edges-only").slice(0, 24)}'`)).toBe(0);
  });

  describe("with idleDays", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    /** Linked worktrees read the main checkout's config, so this sets what a session in any of them does. */
    function configureSessions(indexing: { autoIndex: boolean; watchFiles: boolean }): void {
      fs.writeFileSync(path.join(repo, ".opencode", "codebase-index.json"), JSON.stringify({ indexing }));
    }

    beforeEach(() => configureSessions({ autoIndex: true, watchFiles: false }));

    function gitDirOf(checkout: string): string {
      return git(checkout, ["rev-parse", "--absolute-git-dir"]);
    }

    function gitFiles(checkout: string): string[] {
      return ["HEAD", "index", "logs/HEAD"].map((name) => path.join(gitDirOf(checkout), name));
    }

    function sidecars(branch: string): string[] {
      const namespace = hashContent(branch).slice(0, 16);
      return fs.readdirSync(indexPath).filter((name) => name.includes(`.${namespace}.`)).map((name) => path.join(indexPath, name));
    }

    function age(files: string[], days: number): void {
      const time = new Date(Date.now() - days * DAY_MS);
      for (const file of files) fs.utimesSync(file, time, time);
    }

    /** Adds an indexed worktree for a new branch, untouched for the given number of days. */
    function addWorktree(branch: string, days: number): string {
      const checkout = path.join(tempDir, `wt-${branch}`);
      git(repo, ["worktree", "add", "-b", branch, checkout]);
      seedCatalog(branch);
      age([...gitFiles(checkout), ...sidecars(branch)], days);
      return checkout;
    }

    function ageEverything(days: number): void {
      for (const checkout of [repo, path.join(tempDir, "wt-feature"), path.join(tempDir, "wt-detached")]) age(gitFiles(checkout), days);
      for (const branch of ["main", "feature", detachedKey]) age(sidecars(branch), days);
    }

    const keys = (catalogs: readonly { key: string }[]) => catalogs.map(({ key }) => key);

    it("selects idle worktrees next to stale catalogs and reports both sides", async () => {
      seedStore();
      const idlePath = addWorktree("idle", 40);
      addWorktree("recent", 5);

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30 });

      expect(result.applied).toBe(false);
      expect(keys(result.catalogs)).toEqual(["gone", "idle", "pr/42"]);
      expect(result.catalogs[0].idle).toBeUndefined();
      expect(result.catalogs[1].idle).toMatchObject({ idleDays: 40, worktrees: [idlePath] });
      expect(result.idle?.days).toBe(30);
      expect(result.idle?.protected).toEqual([
        expect.objectContaining({ key: detachedKey, reason: "active worktree", idleDays: 0 }),
        expect.objectContaining({ key: "feature", reason: "active worktree", idleDays: 0 }),
        { key: "main", reason: "primary checkout", lastActivity: null, idleDays: null },
        expect.objectContaining({ key: "recent", reason: "active worktree", idleDays: 5 }),
      ].sort((a, b) => a.key < b.key ? -1 : 1));
      expect(catalogRows("idle")).toBe(5);
      expect((await createIndexer().pruneBranchCatalogs()).idle).toBeUndefined();
      expect(keys((await createIndexer().pruneBranchCatalogs()).catalogs)).toEqual(["gone", "pr/42"]);
    });

    it.each(["HEAD", "index", "logs/HEAD", "sidecar", "session"])("takes a recent %s as activity", async (evidence) => {
      seedStore();
      const checkout = addWorktree("idle", 40);
      const now = new Date();
      if (evidence === "sidecar") fs.utimesSync(sidecars("idle")[0], now, now);
      else if (evidence === "session") {
        const key = `${fs.realpathSync.native(indexPath)}::${fs.realpathSync.native(checkout)}`;
        fs.mkdirSync(path.join(indexPath, `background-worker.${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lease`));
      } else fs.utimesSync(path.join(gitDirOf(checkout), evidence), now, now);

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30 });

      expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
      expect(result.idle?.protected).toContainEqual(expect.objectContaining({ key: "idle", reason: "active worktree", idleDays: 0 }));
    });

    function openSession(checkout: string, host: HostMode, indexing: { autoIndex: boolean; watchFiles: boolean }) {
      return createMcpServer(checkout, parseConfig({
        embeddingProvider: "custom",
        customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
        indexing: { ...indexing, autoIndexOnStartup: false, autoGc: false },
      }), host);
    }

    const hasLease = () => fs.readdirSync(indexPath).some((name) => name.endsWith(".lease"));

    async function expectIdleKept(reason: unknown = "active worktree"): Promise<void> {
      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });
      expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
      expect(result.idle?.protected).toContainEqual(expect.objectContaining({ key: "idle", reason }));
      expect(catalogRows("idle")).toBe(5);
    }

    // The prune reads autoIndex: true from disk; a session of another host, or one
    // started with --config, can run with other settings and then takes no lease.
    it.each([
      { host: "opencode", autoIndex: false },
      { host: "opencode", autoIndex: true },
      { host: "codex", autoIndex: false },
    ] as const)("keeps the catalog under an open $host session with autoIndex $autoIndex", async ({ host, autoIndex }) => {
      seedStore();
      const checkout = addWorktree("idle", 40);
      const server = openSession(checkout, host, { autoIndex, watchFiles: false });
      try {
        if (autoIndex) await vi.waitFor(() => expect(hasLease()).toBe(true));
        else expect(hasLease()).toBe(false);
        await expectIdleKept();
      } finally {
        await server.close();
        await stopBackgroundWorker(checkout, host);
      }
    });

    it("keeps the catalog of a session whose sleeping engine gave up its lease, until that is long ago", async () => {
      seedStore();
      const checkout = addWorktree("idle", 40);
      const server = openSession(checkout, "opencode", { autoIndex: true, watchFiles: false });
      await vi.waitFor(() => expect(hasLease()).toBe(true));
      await server.close();
      await stopBackgroundWorker(checkout, "opencode", true);
      expect(hasLease()).toBe(false);
      await expectIdleKept();

      const notes = path.join(indexPath, "session-activity");
      age(fs.readdirSync(notes).map((name) => path.join(notes, name)), 35);
      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30 });
      expect(result.catalogs.find(({ key }) => key === "idle")?.idle).toMatchObject({ idleDays: 35 });
    });

    it("keeps the catalog without a session note when a host that uses the store takes no lease", async () => {
      seedStore();
      addWorktree("idle", 40);
      configureSessions({ autoIndex: false, watchFiles: false });
      await expectIdleKept(expect.stringContaining("activity unknown, treated as active: an open session"));
    });

    it("checks the settings of every host that uses the store", async () => {
      seedStore();
      addWorktree("idle", 40);
      fs.writeFileSync(path.join(repo, ".opencode", "codebase-index.json"), "{}");
      const home = path.join(tempDir, "home");
      for (const [file, watchFiles] of [[".config/opencode/codebase-index.json", true], [".config/codebase-index/config.json", false]] as const) {
        fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
        fs.writeFileSync(path.join(home, file), JSON.stringify({ indexing: { autoIndex: false, watchFiles } }));
      }
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
      try {
        await expectIdleKept(expect.stringContaining("activity unknown, treated as active: an open session"));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("treats a worktree as active when any evidence is missing", async () => {
      seedStore();
      const noLog = addWorktree("no-log", 40);
      fs.rmSync(path.join(gitDirOf(noLog), "logs", "HEAD"));
      addWorktree("no-sidecar", 40);
      for (const file of sidecars("no-sidecar")) fs.rmSync(file);
      fs.rmSync(addWorktree("missing", 40), { recursive: true });

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30 });

      expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
      const reasons = Object.fromEntries(result.idle!.protected.map(({ key, reason }) => [key, reason]));
      expect(reasons).toMatchObject({
        "no-log": "activity unknown, treated as active: no logs/HEAD in the git directory",
        "no-sidecar": "activity unknown, treated as active: no record of its last index run",
        missing: "worktree directory is missing but still registered with Git",
      });
    });

    it("keeps a catalog while one of the worktrees that share it is active", async () => {
      seedStore();
      const second = path.join(tempDir, "wt-detached-2");
      git(repo, ["worktree", "add", "--detach", second, "HEAD"]);
      ageEverything(40);

      age(gitFiles(second), 2);
      expect(keys((await createIndexer().pruneBranchCatalogs({ idleDays: 30 })).catalogs)).not.toContain(detachedKey);
      age(gitFiles(second), 35);
      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30 });
      expect(result.catalogs.find(({ key }) => key === detachedKey)?.idle).toMatchObject({ idleDays: 35 });
    });

    function configurePrimary(primaryPath: string): void {
      const directory = path.join(repo, ".git", "codebase-index");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "config.json"), JSON.stringify({
        storage: { indexPath }, checkouts: { primary: { path: primaryPath } },
      }));
    }

    it("never selects the primary, base, current or default catalog, however old", async () => {
      seedStore();
      const primary = addWorktree("primary", 400);
      const current = addWorktree("current", 400);
      seedCatalog("default");
      seedCatalog("trunk-of-remote");
      git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk-of-remote"]);
      ageEverything(400);
      configurePrimary(primary);
      const indexer = new Indexer(current, config, "opencode");
      openIndexers.push(indexer);

      const result = await indexer.pruneBranchCatalogs({ idleDays: 30, apply: true });

      expect(result.indexPath).toBe(indexPath);
      expect(Object.fromEntries(result.idle!.protected.map(({ key, reason }) => [key, reason]))).toEqual({
        main: "base branch",
        "trunk-of-remote": "base branch",
        primary: "primary checkout",
        current: "current checkout",
        default: "shared default catalog",
      });
      for (const { key } of result.idle!.protected) expect(catalogRows(key), key).toBe(5);
      expect(keys(result.catalogs)).toEqual([detachedKey, "feature", "gone", "pr/42"].sort());
    });

    it("refuses when the configured primary or a remote's default branch cannot be resolved", async () => {
      seedStore();
      ageEverything(400);
      configurePrimary(path.join(tempDir, "nowhere"));
      await expect(createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true })).rejects.toThrow(/Cannot resolve the primary checkout/);
      fs.rmSync(path.join(repo, ".git", "codebase-index"), { recursive: true });
      resetRepositoryRoutesForTests();

      fs.mkdirSync(path.join(repo, ".git", "refs", "remotes", "origin"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".git", "refs", "remotes", "origin", "HEAD"), "broken\n");
      await expect(createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true })).rejects.toThrow(/Cannot resolve the base branch/);
      expect(catalogRows("gone")).toBe(5);
      expect(catalogRows("feature")).toBe(5);
    });

    /** Makes every catalog count as a full batch, in a store where others hold most of the rows. */
    function oneCatalogPerBatch(): void {
      countCatalogsAsLarge();
      vi.spyOn(CatalogRewrite, "estimate").mockResolvedValue({ keptRows: 100_000_000, bytes: 0 });
    }

    function countCatalogsAsLarge(): void {
      const original = Database.prototype.countBranchCatalogRows;
      vi.spyOn(Database.prototype, "countBranchCatalogRows").mockImplementation(function (this: Database, ...args) {
        return original.apply(this, args).map((rows) => ({ ...rows, branchChunks: 1_000_000 }));
      });
    }

    it("deletes in batches and collects orphans once", async () => {
      seedStore();
      addWorktree("idle", 40);
      oneCatalogPerBatch();
      const deletes = vi.spyOn(Database.prototype, "deleteBranchCatalogs");
      const collections = vi.spyOn(Database.prototype, "gcOrphanChunks");

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });

      expect(deletes.mock.calls.map(([branches]) => branches)).toEqual([["gone"], ["idle"], ["pr/42"]]);
      expect(collections).toHaveBeenCalledTimes(1);
      expect(result.removed).toMatchObject({ branchChunks: 6, branchSymbols: 6, sidecars: 9 });
      expect(result.gc).toMatchObject({ chunks: 3, symbols: 3 });
      expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'prune.%'")).toBe(0);
      expect(fs.existsSync(path.join(tempDir, "wt-idle", "a.ts"))).toBe(true);
    });

    it("keeps a worktree that becomes active after the deletes, before the commit", async () => {
      seedStore();
      const checkout = addWorktree("idle", 40);
      const original = Database.prototype.deleteBranchCatalogs;
      vi.spyOn(Database.prototype, "deleteBranchCatalogs").mockImplementation(function (this: Database, ...args) {
        const now = new Date();
        fs.utimesSync(path.join(gitDirOf(checkout), "HEAD"), now, now);
        return original.apply(this, args);
      });

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });

      expect(result.refused).toEqual([{ key: "idle", reason: "became active or protected while pruning" }]);
      expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
      expect(catalogRows("idle")).toBe(5);
      expect(sidecarCount("idle")).toBe(3);
    });

    it("keeps a stale branch that is checked out after an earlier batch committed", async () => {
      seedStore();
      addWorktree("idle", 40);
      oneCatalogPerBatch();
      git(repo, ["branch", "pr/42"]);
      const original = Database.prototype.commitWriteTransaction;
      vi.spyOn(Database.prototype, "commitWriteTransaction").mockImplementationOnce(function (this: Database) {
        original.apply(this);
        git(repo, ["worktree", "add", path.join(tempDir, "wt-pr"), "pr/42"]);
      });

      const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });

      expect(keys(result.catalogs)).toEqual(["gone", "idle"]);
      expect(keys(result.refused)).toEqual(["pr/42"]);
      expect(catalogRows("pr/42")).toBe(5);
    });

    it("finishes on the next run when a batch dies after removing sidecars", async () => {
      seedStore();
      addWorktree("idle", 40);
      oneCatalogPerBatch();
      const original = Database.prototype.commitWriteTransaction;
      let commits = 0;
      vi.spyOn(Database.prototype, "commitWriteTransaction").mockImplementation(function (this: Database) {
        commits += 1;
        if (commits === 2) throw new Error("interrupted.");
        original.apply(this);
      });

      await expect(createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true }))
        .rejects.toThrow("interrupted. 1 catalog had already been removed; run the prune again to finish.");
      expect(catalogRows("gone")).toBe(0);
      expect(catalogRows("idle")).toBe(5);
      expect(sidecarCount("idle")).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id = 'c-gone-only'")).toBe(1);
      vi.restoreAllMocks();
      leaveDeadPruneOwner("55555555-5555-4555-8555-555555555555");

      const retry = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });
      expect(keys(retry.catalogs)).toEqual(["idle", "pr/42"]);
      expect(retry.catalogs[0].idle?.idleDays).toBe(40);
      expect(count("SELECT COUNT(*) AS n FROM chunks WHERE chunk_id IN ('c-gone-only', 'c-idle-only', 'c-pr/42-only')")).toBe(0);
      expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'prune.%'")).toBe(0);
      expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock"))).toBe(false);
    });

    describe("when the selected catalogs hold a large share of the rows", () => {
      /** Every logical row, and the sidecars. */
      function storeContents(): Record<string, unknown> {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
        const contents: Record<string, unknown> = Object.fromEntries(tables.map(({ name }) =>
          [name, db.prepare(`SELECT * FROM ${name}`).all().map((row) => JSON.stringify(row, (_key, value: unknown) =>
            value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value)).sort()]));
        db.close();
        contents.sidecars = fs.readdirSync(indexPath).filter((name) => name.endsWith(".json")).sort();
        return contents;
      }

      function makeActive(checkout: string): void {
        const now = new Date();
        fs.utimesSync(path.join(gitDirOf(checkout), "HEAD"), now, now);
      }

      function afterRewriteStarts(callback: () => void): void {
        const original = CatalogRewrite.prototype.start;
        vi.spyOn(CatalogRewrite.prototype, "start").mockImplementation(async function (this: CatalogRewrite, ...args) {
          const rows = await original.apply(this, args);
          callback();
          return rows;
        });
      }

      it.each(["rowid", "compact"])("rewrites a store in the %s layout to what batched deletes leave", async (layout) => {
        seedStore();
        addWorktree("idle", 40);
        sql(`INSERT INTO branch_call_edges_stale SELECT branch, edge_id FROM branch_call_edges;
          INSERT INTO branch_call_edges_pending_gc SELECT branch, edge_id FROM branch_call_edges WHERE branch IN ('main', 'gone');
          INSERT INTO branch_call_edges (branch, edge_id, to_symbol_id, is_resolved) VALUES ('edges-only', 'e-main-only', NULL, 0);
          INSERT INTO metadata (key, value) VALUES ('callGraph.orphansTracked', '1');`);
        if (layout === "rowid") restoreRowidLayout(dbPath);
        const seeded = path.join(tempDir, "seeded");
        fs.cpSync(indexPath, seeded, { recursive: true, preserveTimestamps: true });

        const deletes = vi.spyOn(Database.prototype, "deleteBranchCatalogs");
        countCatalogsAsLarge();
        const rewritten = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });
        const rewrittenContents = storeContents();
        expect(deletes).not.toHaveBeenCalled();
        expect(rewritten.idle?.method).toMatchObject({ rewrite: true });
        expect((await inspectStoreLayout(dbPath)).tables.filter((table) => table.needsCompaction)).toEqual([]);

        fs.rmSync(indexPath, { recursive: true });
        fs.cpSync(seeded, indexPath, { recursive: true, preserveTimestamps: true });
        vi.restoreAllMocks();
        oneCatalogPerBatch();
        const batched = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });
        expect(batched.idle?.method).toMatchObject({ rewrite: false });

        expect(rewrittenContents).toEqual(storeContents());
        const { catalogs, removed, gc, refused } = batched;
        expect(rewritten).toMatchObject({ catalogs, removed, gc, refused });
        expect(keys(catalogs)).toEqual(["edges-only", "gone", "idle", "pr/42"]);
        expect(removed).toMatchObject({ branchChunks: 6, branchCallEdges: 4, branchCallEdgesStale: 3, metadata: 6, sidecars: 9 });
      });

      it("puts back worktrees that become active before the commit, however often", async () => {
        seedStore();
        const first = addWorktree("idle", 40);
        const second = addWorktree("idle-2", 40);
        countCatalogsAsLarge();
        afterRewriteStarts(() => makeActive(first));
        const restore = CatalogRewrite.prototype.restore;
        const restores = vi.spyOn(CatalogRewrite.prototype, "restore").mockImplementation(async function (this: CatalogRewrite, ...args) {
          makeActive(second);
          return restore.apply(this, args);
        });

        const result = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });

        expect(restores.mock.calls).toEqual([[["idle"]], [["idle-2"]]]);
        expect(result.refused).toEqual(["idle", "idle-2"].map((key) => ({ key, reason: "became active or protected while pruning" })));
        expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
        for (const key of ["idle", "idle-2"]) {
          expect(catalogRows(key)).toBe(5);
          expect(sidecarCount(key)).toBe(3);
          expect(count(`SELECT COUNT(*) AS n FROM metadata WHERE key LIKE '%.${hashContent(key).slice(0, 24)}'`)).toBe(2);
        }
        expect(catalogRows("gone")).toBe(0);
        expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'prune.%'")).toBe(0);
      });

      it("finishes on the next run when it dies after removing sidecars", async () => {
        seedStore();
        addWorktree("idle", 40);
        countCatalogsAsLarge();
        vi.spyOn(CatalogRewrite.prototype, "commit").mockRejectedValueOnce(new Error("interrupted"));

        await expect(createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true })).rejects.toThrow("interrupted");
        for (const key of ["gone", "idle", "pr/42"]) {
          expect(catalogRows(key)).toBe(5);
          expect(sidecarCount(key)).toBe(0);
        }
        leaveDeadPruneOwner("66666666-6666-4666-8666-666666666666");

        const retry = await createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true });
        expect(keys(retry.catalogs)).toEqual(["gone", "idle", "pr/42"]);
        expect(retry.gc).toMatchObject({ chunks: 3, symbols: 3 });
        expect(count("SELECT COUNT(*) AS n FROM metadata WHERE key LIKE 'prune.%'")).toBe(0);
      });

      it("changes nothing when it is cancelled", async () => {
        seedStore();
        addWorktree("idle", 40);
        countCatalogsAsLarge();
        const controller = new AbortController();
        const cancel = vi.spyOn(CatalogRewrite.prototype, "cancel");
        afterRewriteStarts(() => controller.abort());

        await expect(createIndexer().pruneBranchCatalogs({ idleDays: 30, apply: true, signal: controller.signal }))
          .rejects.toThrow(OperationCancelledError);

        expect(cancel).toHaveBeenCalledTimes(1);
        for (const key of ["gone", "idle", "pr/42"]) {
          expect(catalogRows(key)).toBe(5);
          expect(sidecarCount(key)).toBe(3);
        }
        sql("BEGIN IMMEDIATE; ROLLBACK;");
      });

      it("still deletes rows without --idle-days", async () => {
        seedStore();
        countCatalogsAsLarge();
        const start = vi.spyOn(CatalogRewrite.prototype, "start");
        const result = await createIndexer().pruneBranchCatalogs({ apply: true });
        expect(keys(result.catalogs)).toEqual(["gone", "pr/42"]);
        expect(start).not.toHaveBeenCalled();
      });

      it("chooses a rewrite from a third of the rows, if the disk has room for it", async () => {
        const branches = ["gone"];
        vi.spyOn(CatalogRewrite, "estimate").mockResolvedValue({ keptRows: 200, bytes: 1024 ** 3 });
        const plenty = async () => 1024 ** 4;
        expect(await chooseCatalogRemoval(dbPath, branches, 100, plenty))
          .toEqual({ rewrite: true, reason: "The selected catalogs hold 33% of the per-branch rows." });
        expect(await chooseCatalogRemoval(dbPath, branches, 99, plenty)).toMatchObject({ rewrite: false });
        expect(await chooseCatalogRemoval(dbPath, branches, 100, async () => 3 * 1024 ** 3)).toEqual({
          rewrite: false,
          reason: expect.stringMatching(/^Not enough disk space to rewrite the per-branch tables: it needs about 3\.3 GiB/),
        });
      });
    });

    it("shows idle and protected catalogs through the CLI", async () => {
      seedStore();
      addWorktree("idle", 40);
      const stdout: string[] = [];
      const io = { printStdout: (text: string) => stdout.push(text), printStderr: () => {} };

      expect(await runCbiCli(["node", "cbi", "prune", "--idle-days", "--project", repo], tempDir, io)).toBe(0);
      expect(stdout[0]).toMatch(/Idle threshold: 30 days\. Protected 3 catalogs:/);
      expect(stdout[0]).toMatch(/ {2}main {2}primary checkout/);
      expect(stdout[0]).toMatch(/ {2}idle {2}branch_chunks=.* last_activity=\S+ idle_days=40/);
      expect(await runCbiCli(["node", "cbi", "prune", "--idle-days=50", "--json", "--project", repo], tempDir, io)).toBe(0);
      expect(JSON.parse(stdout[1])).toMatchObject({ applied: false, idle: { days: 50 } });
      expect(keys(JSON.parse(stdout[1]).catalogs)).toEqual(["gone", "pr/42"]);
    });
  });

  it("keeps the default catalog of a subdirectory project through the CLI", async () => {
    seedStore();
    const subdir = path.join(repo, "sub");
    const subIndexPath = path.join(subdir, ".opencode", "index");
    fs.mkdirSync(subIndexPath, { recursive: true });
    const subDbPath = path.join(subIndexPath, "codebase.db");
    new Database(subDbPath).close();
    const db = new DatabaseSync(subDbPath);
    for (const branch of ["default", "gone"]) {
      db.prepare("INSERT INTO branch_chunks (branch, chunk_id) VALUES (?, 'c')").run(branch);
    }
    db.close();
    const stdout: string[] = [];

    const code = await runCbiCli(["node", "cbi", "prune", "--apply", "--json", "--project", subdir], tempDir, {
      printStdout: (text) => stdout.push(text), printStderr: () => {},
    });

    expect(code).toBe(0);
    expect(JSON.parse(stdout[0]).catalogs.map((catalog: { key: string }) => catalog.key)).toEqual(["gone"]);
    const after = new DatabaseSync(subDbPath, { readOnly: true });
    expect(after.prepare("SELECT branch FROM branch_chunks").all()).toEqual([{ branch: "default" }]);
    after.close();
  });

  it("keeps the default catalog a project root without its own .git indexes into", async () => {
    seedStore();
    seedCatalog("default");

    const fromRoot = await createIndexer().pruneBranchCatalogs();
    expect(fromRoot.catalogs.map((catalog) => catalog.key)).toEqual(["gone", "pr/42"]);

    const refused = await createIndexer().pruneBranchCatalogs({ keys: ["default"], apply: true });
    expect(refused.applied).toBe(false);
    expect(refused.refused).toEqual([{ key: "default", reason: "catalog of a checked-out worktree" }]);
    expect(catalogRows("default")).toBe(5);
  });

  it("runs through the cbi prune command with host-aware paths", async () => {
    seedStore();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = { printStdout: (text: string) => stdout.push(text), printStderr: (text: string) => stderr.push(text) };

    expect(await runCbiCli(["node", "cbi", "prune", "--project", repo, "--json"], tempDir, io)).toBe(0);
    expect(JSON.parse(stdout.pop() ?? "{}")).toMatchObject({ applied: false, catalogCount: 5 });

    expect(await runCbiCli(["node", "cbi", "prune", "feature", "--project", repo], tempDir, io)).toBe(1);
    expect(stdout.pop()).toContain("Refused feature: catalog of a checked-out worktree");

    expect(await runCbiCli(["node", "cbi", "prune", "--apply", "--project", repo], tempDir, io)).toBe(0);
    expect(stdout.pop()).toMatch(/Removed 2 catalogs:[\s\S]*Rows removed: branch_chunks=4 branch_symbols=4/);
    expect(catalogRows("gone")).toBe(0);
    expect(stderr).toEqual([]);
  });
});

describe("cbi prune arguments", () => {
  it("passes explicit keys and --apply to the prune operation", async () => {
    const runPrune = vi.fn(async () => ({
      applied: true, indexPath: "/i", catalogCount: 1, liveCatalogCount: 0, catalogs: [], refused: [],
      removed: null, gc: null, elapsedMs: 1,
    }));
    const code = await runCbiCli(["node", "cbi", "prune", "a", "b", "--apply", "--host", "claude", "--project", "/p"], "/", {
      runPrune, printStdout: () => {}, printStderr: () => {},
    });

    expect(code).toBe(0);
    expect(runPrune).toHaveBeenCalledWith("/p", "claude", { keys: ["a", "b"], apply: true });
  });

  it.each([
    [["--idle-days"], 30],
    [["--idle-days", "--apply"], 30],
    [["--idle-days", "45"], 45],
    [["--idle-days=7"], 7],
  ])("parses %j", (args, idleDays) => {
    expect(parseCbiCommandArgs("prune", args, "/")).toMatchObject({ idleDays, positionals: [] });
  });

  it.each([
    ["--idle-days", "0"], ["--idle-days=1.5"], ["--idle-days", "-3"], ["--idle-days", "old-branch"], ["--idle-days="],
    ["old-branch", "--idle-days"], ["--idle-days", "30", "old-branch"],
  ])("rejects %j %j %j", (...args) => {
    expect(() => parseCbiCommandArgs("prune", args.filter((arg) => arg !== undefined), "/")).toThrow(/--idle-days/);
  });

  it("splits catalogs into batches by row count, keeping an oversized one alone", () => {
    const catalog = (key: string, branchChunks: number) =>
      ({ key, rows: { branchChunks, branchSymbols: 0, branchCallEdges: 0, branchCallEdgesStale: 0 }, sidecars: [] });
    const batches = batchBranchPruneCatalogs([catalog("a", 4), catalog("b", 6), catalog("c", 1), catalog("d", 50), catalog("e", 1)], 10);
    expect(batches.map((batch) => batch.map(({ key }) => key))).toEqual([["a", "b"], ["c"], ["d"], ["e"]]);
  });

  it("rejects --apply on other commands", async () => {
    const stderr: string[] = [];
    const code = await runCbiCli(["node", "cbi", "status", "--apply"], "/", { printStdout: () => {}, printStderr: (text) => stderr.push(text) });
    expect(code).toBe(1);
    expect(stderr[0]).toBe("Unknown option: --apply");
  });
});

describe("Indexer.pruneBranchCatalogs in a SHA-256 repository", () => {
  let tempDir: string;

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("keeps the catalog a detached SHA-256 worktree indexes into", async () => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "branch-prune-sha256-")));
    const repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "--object-format=sha256", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["worktree", "add", "--detach", path.join(tempDir, "wt-detached"), "HEAD"]);
    const shortSha = git(repo, ["rev-parse", "HEAD"]).slice(0, 7);
    const indexPath = path.join(repo, ".opencode", "index");
    fs.mkdirSync(indexPath, { recursive: true });
    const dbPath = path.join(indexPath, "codebase.db");
    new Database(dbPath).close();
    const db = new DatabaseSync(dbPath);
    for (const branch of ["main", "default", shortSha, "gone"]) {
      db.prepare("INSERT INTO branch_chunks (branch, chunk_id) VALUES (?, 'c')").run(branch);
    }
    db.close();

    const indexer = new Indexer(repo, config, "opencode");
    try {
      const result = await indexer.pruneBranchCatalogs();
      expect(result.catalogs.map((catalog) => catalog.key)).toEqual(["gone"]);
    } finally {
      await indexer.close();
    }
  });
});
