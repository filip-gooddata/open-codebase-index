import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY } from "../src/indexer/branch-prune.js";
import { CALL_GRAPH_ORPHANS_TRACKED_KEY, Indexer } from "../src/indexer/index.js";
import { Database } from "../src/native/index.js";

const config = parseConfig({
  indexing: { mode: "structural", autoIndex: false, watchFiles: false, autoGc: false, requireProjectMarker: false },
});

describe("refresh orphan collection", () => {
  let tempDir: string;
  let dbPath: string;
  const indexers: Indexer[] = [];

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "refresh-orphan-gc-")));
    dbPath = path.join(tempDir, ".opencode", "index", "structural", "codebase.db");
    write("shared.ts", "export function sharedHelper(): number {\n  return 1;\n}\n\nexport function sharedCaller(): number {\n  return sharedHelper();\n}\n");
    write("own.ts", "import { sharedHelper } from \"./shared.js\";\n\nexport function ownCaller(): number {\n  return sharedHelper() + ownHelper();\n}\n\nfunction ownHelper(): number {\n  return 2;\n}\n");
    write("gone.ts", "import { ownCaller } from \"./own.js\";\n\nexport function goneCaller(): number {\n  return ownCaller();\n}\n");
  });

  afterEach(async () => {
    for (const indexer of indexers.splice(0)) await indexer.close();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function write(relativePath: string, content: string): void {
    fs.writeFileSync(path.join(tempDir, relativePath), content);
  }

  function createIndexer(): Indexer {
    const indexer = new Indexer(tempDir, config, "opencode");
    indexers.push(indexer);
    return indexer;
  }

  async function closeAll(): Promise<void> {
    for (const indexer of indexers.splice(0)) await indexer.close();
  }

  function sql(statements: string): void {
    const db = new DatabaseSync(dbPath);
    db.exec(statements);
    db.close();
  }

  function query<T>(statement: string): T[] {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(statement).all() as T[];
    db.close();
    return rows;
  }

  function metadata(key: string): string | undefined {
    return query<{ value: string }>(`SELECT value FROM metadata WHERE key = '${key}'`)[0]?.value;
  }

  function symbolIds(file: string): string[] {
    return query<{ id: string }>(`SELECT id FROM symbols WHERE file_path LIKE '%${file}' ORDER BY id`).map((row) => row.id);
  }

  function edgesFrom(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const list = ids.map((id) => `'${id}'`).join(", ");
    return query<{ n: number }>(`SELECT COUNT(*) AS n FROM call_edges WHERE from_symbol_id IN (${list})`)[0].n;
  }

  /** Another catalog holding shared.ts's symbols, as a second branch would. */
  function holdInOtherBranch(file: string): void {
    sql(`
      INSERT INTO branch_symbols (branch, symbol_id)
      SELECT 'other', id FROM symbols WHERE file_path LIKE '%${file}';
    `);
  }

  function spyGc() {
    return {
      symbols: vi.spyOn(Database.prototype, "gcOrphanSymbols"),
      callEdges: vi.spyOn(Database.prototype, "gcOrphanCallEdges"),
      among: vi.spyOn(Database.prototype, "gcOrphanSymbolsAmong"),
    };
  }

  /** What the global GCs would still delete. */
  function leftForGlobalGc(): number {
    const database = new Database(dbPath);
    try {
      return database.gcOrphanSymbols() + database.gcOrphanCallEdges();
    } finally {
      database.close();
    }
  }

  it("collects only the symbols a refresh removed once a global pass has run", async () => {
    await createIndexer().index();
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBe("1");
    await closeAll();
    holdInOtherBranch("shared.ts");
    const sharedIds = symbolIds("shared.ts");
    const ownIds = symbolIds("own.ts");
    const goneIds = symbolIds("gone.ts");
    expect(sharedIds.length).toBeGreaterThan(0);
    expect(edgesFrom(ownIds)).toBeGreaterThan(0);
    expect(edgesFrom(goneIds)).toBeGreaterThan(0);

    const gc = spyGc();
    const indexer = createIndexer();
    await indexer.index();
    expect(gc.symbols).not.toHaveBeenCalled();
    expect(gc.callEdges).not.toHaveBeenCalled();
    expect(gc.among).toHaveBeenCalledWith([]);

    gc.among.mockClear();
    fs.rmSync(path.join(tempDir, "shared.ts"));
    fs.rmSync(path.join(tempDir, "gone.ts"));
    write("own.ts", "export function ownCaller(): number {\n  return ownHelper() * 3;\n}\n\nfunction ownHelper(): number {\n  return 2;\n}\n");
    await indexer.index();
    expect(gc.symbols).not.toHaveBeenCalled();
    expect(gc.callEdges).not.toHaveBeenCalled();
    expect(gc.among).toHaveBeenCalledTimes(1);
    const collected = [...gc.among.mock.calls[0][0]].sort();
    // shared.ts's symbols leave this branch but the other one keeps them.
    expect(collected).toEqual(expect.arrayContaining(goneIds));
    expect(collected.some((id) => sharedIds.includes(id))).toBe(false);
    await closeAll();

    expect(symbolIds("gone.ts")).toEqual([]);
    expect(edgesFrom(goneIds)).toBe(0);
    expect(symbolIds("shared.ts")).toEqual(sharedIds);
    const removedOwnIds = ownIds.filter((id) => !symbolIds("own.ts").includes(id));
    expect(removedOwnIds.length).toBeGreaterThan(0);
    expect(edgesFrom(removedOwnIds)).toBe(0);
    expect(leftForGlobalGc()).toBe(0);
  });

  it("does not return a deleted definition after a cancelled health check and refresh", async () => {
    await createIndexer().index();
    await closeAll();
    const goneIds = symbolIds("gone.ts");
    expect(goneIds.length).toBeGreaterThan(0);
    fs.rmSync(path.join(tempDir, "gone.ts"));
    const controller = new AbortController();
    const remove = Database.prototype.deleteBranchSymbolsForBranch;
    const deletion = vi.spyOn(Database.prototype, "deleteBranchSymbolsForBranch")
      .mockImplementation(function (this: Database, ...args: Parameters<typeof remove>) {
        const result = remove.apply(this, args);
        controller.abort();
        return result;
      });
    await expect(createIndexer().healthCheck({ signal: controller.signal })).rejects.toThrow(/cancel|abort/i);
    deletion.mockRestore();
    await closeAll();
    expect(symbolIds("gone.ts")).toEqual(goneIds);

    const gc = spyGc();
    const reader = createIndexer();
    await reader.index();
    const matches = await reader.search("goneCaller", 10, { definitionIntent: true });
    expect(matches.map((hit) => path.basename(hit.filePath))).not.toContain("gone.ts");
    expect(symbolIds("gone.ts")).toEqual([]);
    expect(edgesFrom(goneIds)).toBe(0);
    expect(gc.symbols).toHaveBeenCalledTimes(1);
    expect(gc.callEdges).toHaveBeenCalledTimes(1);
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBe("1");
    await reader.index();
    expect(gc.among).toHaveBeenCalledTimes(1);
  });

  it("tracks membership loss even for a writer unaware of incremental GC", async () => {
    await createIndexer().index();
    await closeAll();
    // A previous release has the current overlay schema but no tracking trigger.
    sql(`DROP TRIGGER branch_symbols_invalidate_orphan_tracking;
         DELETE FROM metadata WHERE key = '${CALL_GRAPH_ORPHANS_TRACKED_KEY}';`);
    const before = symbolIds("gone.ts");
    const version = (): number => query<{ schema_version: number }>("PRAGMA schema_version")[0].schema_version;
    const legacy = version();
    await createIndexer().index();
    await closeAll();
    expect(symbolIds("gone.ts")).toEqual(before);
    const updated = version();
    expect(updated).toBeGreaterThan(legacy);
    new Database(dbPath).close();
    expect(version()).toBe(updated);
    const deletion = "DELETE FROM branch_symbols WHERE symbol_id IN (SELECT id FROM symbols WHERE file_path LIKE '%gone.ts')";
    sql(`BEGIN; ${deletion}; ROLLBACK;`);
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBe("1");
    sql(deletion);
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBeUndefined();
    fs.rmSync(path.join(tempDir, "gone.ts"));
    const gc = spyGc();
    await createIndexer().index();
    expect(gc.symbols).toHaveBeenCalledTimes(1);
    expect(symbolIds("gone.ts")).toEqual([]);
  });

  it("resumes bounded collection immediately after a completed health check", async () => {
    const indexer = createIndexer();
    await indexer.index();
    fs.rmSync(path.join(tempDir, "gone.ts"));
    await indexer.healthCheck();
    expect(symbolIds("gone.ts")).toEqual([]);
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBe("1");
    const gc = spyGc();
    await indexer.index();
    expect(gc.among).toHaveBeenCalledTimes(1);
    expect(gc.symbols).not.toHaveBeenCalled();
  });

  it("runs the global passes when orphans are not known to be tracked", async () => {
    await createIndexer().index();
    await closeAll();
    // An orphan no writer named, from a crash or an older release.
    sql(`
      INSERT INTO symbols (id, file_path, name, kind, start_line, start_col, end_line, end_col, language)
        VALUES ('unnamed', 'lost.ts', 'lost', 'function', 1, 0, 2, 1, 'typescript');
      INSERT INTO call_edges (id, from_symbol_id, target_name, to_symbol_id, call_type, line, col, is_resolved)
        VALUES ('unnamed-edge', 'unnamed', 'sharedHelper', NULL, 'Call', 1, 0, 0);
      DELETE FROM metadata WHERE key = '${CALL_GRAPH_ORPHANS_TRACKED_KEY}';
    `);

    const gc = spyGc();
    await createIndexer().index();
    await closeAll();
    expect(gc.symbols).toHaveBeenCalledTimes(1);
    expect(gc.callEdges).toHaveBeenCalledTimes(1);
    expect(gc.among).not.toHaveBeenCalled();
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBe("1");
    expect(symbolIds("lost.ts")).toEqual([]);
    expect(query<{ n: number }>("SELECT COUNT(*) AS n FROM call_edges WHERE id = 'unnamed-edge'")[0].n).toBe(0);

    // A prune that committed its deletes but not its GC leaves orphans too.
    sql(`INSERT INTO metadata (key, value) VALUES ('${BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY}', '1');`);
    gc.symbols.mockClear();
    gc.callEdges.mockClear();
    await createIndexer().index();
    await closeAll();
    expect(gc.symbols).toHaveBeenCalledTimes(1);
    expect(gc.callEdges).toHaveBeenCalledTimes(1);
    expect(gc.among).not.toHaveBeenCalled();
    // The prune's own resume still collects its chunks and embeddings.
    expect(metadata(BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY)).toBe("1");
  });

  it("keeps the marker out of a refresh that rolls back", async () => {
    await createIndexer().index();
    await closeAll();
    sql(`DELETE FROM metadata WHERE key = '${CALL_GRAPH_ORPHANS_TRACKED_KEY}';`);
    write("own.ts", "export function ownCaller(): number {\n  return 5;\n}\n");
    vi.spyOn(Database.prototype, "gcOrphanEmbeddings").mockImplementation(() => {
      throw new Error("embedding GC failed");
    });

    await expect(createIndexer().index()).rejects.toThrow("embedding GC failed");
    await closeAll();
    expect(metadata(CALL_GRAPH_ORPHANS_TRACKED_KEY)).toBeUndefined();
  });
});
