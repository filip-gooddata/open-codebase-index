import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY } from "../src/indexer/branch-prune.js";
import { applyStoreCompact } from "../src/indexer/compact.js";
import { Indexer } from "../src/indexer/index.js";
import { acquireIndexLock, IndexLockContentionError, releaseIndexLock } from "../src/indexer/index-lock.js";
import { Database } from "../src/native/index.js";

const config = parseConfig({
  embeddingProvider: "custom",
  customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
  indexing: { watchFiles: false, autoGc: false },
});

const TABLES = {
  branch_chunks: "branch, chunk_id",
  branch_symbols: "branch, symbol_id",
  branch_call_edges: "branch, edge_id",
  branch_call_edges_stale: "branch, edge_id",
  branch_call_edges_pending_gc: "branch, edge_id",
  chunks: "chunk_id",
  symbols: "id",
  call_edges: "id",
  embeddings: "content_hash",
  metadata: "key",
} as const;

describe("Indexer.compactStore", () => {
  let tempDir: string;
  let projectRoot: string;
  let indexPath: string;
  let dbPath: string;
  const openIndexers: Indexer[] = [];

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "store-compact-")));
    projectRoot = path.join(tempDir, "project");
    indexPath = path.join(projectRoot, ".opencode", "index");
    dbPath = path.join(indexPath, "codebase.db");
    fs.mkdirSync(indexPath, { recursive: true });
    seedOldStore();
  });

  afterEach(async () => {
    for (const indexer of openIndexers.splice(0)) await indexer.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function createIndexer(): Indexer {
    const indexer = new Indexer(projectRoot, config, "opencode");
    openIndexers.push(indexer);
    return indexer;
  }

  function sql(statements: string): void {
    const db = new DatabaseSync(dbPath);
    db.exec(statements);
    db.close();
  }

  /** A store with rows on two branches, in the rowid layout earlier releases created. */
  function seedOldStore(): void {
    new Database(dbPath).close();
    const rowidTable = (table: string, key: string): string => `
      DROP TABLE ${table};
      CREATE TABLE ${table} (branch TEXT NOT NULL, ${key} TEXT NOT NULL, PRIMARY KEY (branch, ${key}));`;
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const triggers = reader
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'branch_symbols' ORDER BY rowid")
      .all() as Array<{ sql: string }>;
    reader.close();
    sql(`
      ${rowidTable("branch_chunks", "chunk_id")}
      CREATE INDEX idx_branch_chunks_branch ON branch_chunks(branch);
      CREATE INDEX idx_branch_chunks_chunk_id ON branch_chunks(chunk_id);
      ${rowidTable("branch_symbols", "symbol_id")}
      CREATE INDEX idx_branch_symbols_branch ON branch_symbols(branch);
      CREATE INDEX idx_branch_symbols_symbol_id ON branch_symbols(symbol_id);
      ${triggers.map((trigger) => `${trigger.sql};`).join("\n")}
      ${rowidTable("branch_call_edges_pending_gc", "edge_id")}
      DROP INDEX idx_branch_call_edges_target;
      CREATE INDEX idx_branch_call_edges_target ON branch_call_edges(branch, to_symbol_id);
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
        INSERT INTO chunks (chunk_id, content_hash, file_path, start_line, end_line, language)
        SELECT 'c' || i, 'h' || i, 'a.ts', i, i, 'typescript' FROM n;
      INSERT INTO embeddings SELECT content_hash, x'00', 'text', 'm', 0 FROM chunks;
      INSERT INTO symbols SELECT 's' || start_line, 'a.ts', 'f' || start_line, 'function', 1, 0, 2, 0, 'typescript' FROM chunks;
      INSERT INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, line, col, is_resolved)
        SELECT 'e' || start_line, 's' || start_line, 'f1', CASE WHEN start_line % 2 THEN 's1' END, 'Call', 1, 0, start_line % 2 FROM chunks;
      INSERT INTO branch_chunks SELECT b.column1, chunk_id FROM chunks, (VALUES ('main'), ('feature')) b;
      INSERT INTO branch_symbols SELECT b.column1, id FROM symbols, (VALUES ('main'), ('feature')) b;
      INSERT INTO branch_call_edges SELECT b.column1, id, to_symbol_id, is_resolved FROM call_edges, (VALUES ('main'), ('feature')) b;
      INSERT INTO metadata VALUES ('callGraph.orphansTracked', '1');
    `);
  }

  function rows(): Record<string, unknown[]> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const result = Object.fromEntries(Object.entries(TABLES)
      .map(([table, order]) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()]));
    db.close();
    return result;
  }

  it("reports the layout on a dry run and changes nothing", async () => {
    const before = fs.readFileSync(dbPath);
    const result = await createIndexer().compactStore();

    expect(result.applied).toBe(false);
    expect(result.after).toBeNull();
    expect(result.before.databaseBytes).toBe(before.length);
    expect(result.before.tables.filter((table) => table.needsCompaction).map((table) => table.name)).toEqual([
      "branch_chunks", "branch_symbols", "branch_call_edges", "branch_call_edges_pending_gc",
    ]);
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(indexPath, "indexing.lock"))).toBe(false);
  });

  it("rewrites every table, vacuums, and keeps every row and marker", async () => {
    const before = rows();
    const result = await createIndexer().compactStore({ apply: true, vacuum: true });

    expect(result.stopped).toBeNull();
    expect(result.compacted.map(({ table, rows: count }) => [table, count])).toEqual([
      ["branch_chunks", 2000], ["branch_symbols", 2000], ["branch_call_edges", 2000], ["branch_call_edges_pending_gc", 0],
    ]);
    expect(result.after?.tables.some((table) => table.needsCompaction)).toBe(false);
    expect(result.after?.freeBytes).toBe(0);
    expect(result.after?.databaseBytes).toBeLessThan(result.before.databaseBytes);
    expect(result.walTruncated).toBe(true);
    expect(rows()).toEqual(before);
    expect(fs.readdirSync(indexPath).filter((name) => !name.startsWith("codebase.db"))).toEqual([]);

    const again = await createIndexer().compactStore({ apply: true });
    expect(again.stopped).toBeNull();
    expect(again.compacted).toEqual([]);
  });

  it("keeps the event loop running while it works", async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    try {
      await createIndexer().compactStore({ apply: true, vacuum: true });
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });

  it("refuses before it changes anything when VACUUM would not fit on the disk", async () => {
    const result = await applyStoreCompact(dbPath, { vacuum: true, readFreeBytes: async () => 1024 });
    expect(result.stopped).toMatch(/^Not enough disk space to VACUUM: it needs about 25\d\.\d MiB on the volume of /);
    expect(result.compacted).toEqual([]);
    expect(result.after?.tables).toEqual(result.before.tables);
  });

  it("stops between tables when the disk fills up, and a new run goes on from there", async () => {
    const before = rows();
    let checks = 0;
    const result = await applyStoreCompact(dbPath, {
      vacuum: false,
      readFreeBytes: async () => (checks++ === 0 ? Number.MAX_SAFE_INTEGER : 0),
    });
    expect(result.stopped).toContain("Not enough disk space to rewrite branch_symbols");
    expect(result.compacted.map(({ table }) => table)).toEqual(["branch_chunks"]);
    expect(rows()).toEqual(before);

    const resumed = await createIndexer().compactStore({ apply: true });
    expect(resumed.compacted.map(({ table }) => table)).toEqual(["branch_symbols", "branch_call_edges", "branch_call_edges_pending_gc"]);
    expect(rows()).toEqual(before);
  });

  it("does not start VACUUM while another connection holds a read snapshot", async () => {
    const before = rows();
    const reader = Database.openReadOnly(dbPath);
    reader.beginReadSnapshot();
    try {
      const result = await createIndexer().compactStore({ apply: true, vacuum: true });
      expect(result.stopped).toContain("read snapshot");
      expect(result.vacuum).toBeNull();
      expect(result.walTruncated).toBe(false);
      expect(result.compacted).toHaveLength(4);
    } finally {
      reader.close();
    }
    expect(rows()).toEqual(before);
    expect((await createIndexer().compactStore({ apply: true, vacuum: true })).walTruncated).toBe(true);
  }, 120_000);

  it("waits for no other index operation", async () => {
    const lease = acquireIndexLock(indexPath, "index");
    try {
      await expect(createIndexer().compactStore({ apply: true })).rejects.toBeInstanceOf(IndexLockContentionError);
    } finally {
      releaseIndexLock(lease);
    }
  });

  function leaveDeadLock(operation: "prune" | "index"): void {
    const { lockPath } = acquireIndexLock(indexPath, operation);
    const ownerPath = path.join(lockPath, "owner.json");
    const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: 2 ** 30 }));
  }

  it("resumes after an interrupted compact and collects the orphans an interrupted prune left", async () => {
    leaveDeadLock("prune");
    sql(`DELETE FROM branch_chunks WHERE chunk_id = 'c5'; INSERT INTO metadata VALUES ('${BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY}', '1');`);

    const result = await createIndexer().compactStore({ apply: true });

    expect(result.stopped).toBeNull();
    expect(rows().chunks).toHaveLength(999);
    expect(rows().metadata).not.toContainEqual(expect.objectContaining({ key: BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY }));
    expect(fs.readdirSync(indexPath).filter((name) => name.startsWith("indexing.lock"))).toEqual([]);
  });

  it("leaves another interrupted writer's recovery to the next index run", async () => {
    leaveDeadLock("index");
    await expect(createIndexer().compactStore({ apply: true })).rejects.toThrow("Run `ocbi index` before compacting");
    expect(fs.readdirSync(indexPath).some((name) => name.startsWith("indexing.lock.recovery."))).toBe(true);
  });
});
