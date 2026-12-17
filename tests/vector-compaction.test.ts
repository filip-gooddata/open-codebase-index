import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, VectorStore } from "../src/native/index.js";
import type { ChunkMetadata } from "../src/native/index.js";

function seededVectors(count: number, dimensions: number, seed: number): number[][] {
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
  return Array.from({ length: count }, () => {
    const vector = Array.from({ length: dimensions }, next);
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
  });
}

function metadataFor(index: number): ChunkMetadata {
  return {
    filePath: `src/file-${index}.ts`,
    startLine: 1,
    endLine: 2,
    chunkType: "function",
    name: `fn${index}`,
    language: "typescript",
    hash: `hash-${index}`,
  };
}

function exactTopIds(
  query: number[],
  entries: Array<{ id: string; vector: number[] }>,
  limit: number,
): string[] {
  return entries
    .map(({ id, vector }) => ({ id, score: vector.reduce((sum, value, i) => sum + value * query[i], 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ id }) => id);
}

function recall(found: string[], expected: string[]): number {
  const expectedSet = new Set(expected);
  return found.filter((id) => expectedSet.has(id)).length / expected.length;
}

describe("vector store compaction", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vector-compaction-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("drops only the excluded ids and keeps recall at a full rebuild's level", () => {
    const dimensions = 64;
    const count = 3000;
    const vectors = seededVectors(count, dimensions, 7);
    const ids = vectors.map((_, i) => `chunk-${i}`);
    const removed = new Set(ids.filter((_, i) => i % 50 === 0));
    const retained = ids
      .map((id, i) => ({ id, vector: vectors[i], metadata: metadataFor(i) }))
      .filter(({ id }) => !removed.has(id));

    const compacted = new VectorStore(path.join(tempDir, "compacted", "vectors"), dimensions);
    compacted.addBatch(ids.map((id, i) => ({ id, vector: vectors[i], metadata: metadataFor(i) })));
    const removeSpy = vi.spyOn(compacted, "remove");
    expect(compacted.compactExcluding([...removed, "never-stored"])).toEqual({
      removed: removed.size,
      retained: retained.length,
    });
    expect(removeSpy).not.toHaveBeenCalled();

    const rebuilt = new VectorStore(path.join(tempDir, "rebuilt", "vectors"), dimensions);
    rebuilt.addBatch(retained);

    expect(compacted.count()).toBe(retained.length);
    expect(new Set(compacted.getAllKeys())).toEqual(new Set(retained.map(({ id }) => id)));
    for (const id of removed) expect(compacted.getMetadata(id)).toBeUndefined();
    expect(compacted.getMetadata("chunk-1")).toEqual(metadataFor(1));

    const queries = seededVectors(60, dimensions, 99).concat([...removed].slice(0, 20).map((id) => vectors[ids.indexOf(id)]));
    let compactedRecall = 0;
    let rebuiltRecall = 0;
    for (const query of queries) {
      const expected = exactTopIds(query, retained, 10);
      const compactedIds = compacted.search(query, 10).map(({ id }) => id);
      expect(compactedIds).toHaveLength(10);
      expect(compactedIds.some((id) => removed.has(id))).toBe(false);
      compactedRecall += recall(compactedIds, expected);
      rebuiltRecall += recall(rebuilt.search(query, 10).map(({ id }) => id), expected);

      const allowed = [...removed].slice(0, 5).concat(expected.slice(0, 3));
      const filtered = compacted.search(query, 5, allowed).map(({ id }) => id);
      expect(filtered.some((id) => removed.has(id))).toBe(false);
      expect(new Set(filtered)).toEqual(new Set(expected.slice(0, 3)));
    }
    compactedRecall /= queries.length;
    rebuiltRecall /= queries.length;
    expect(compactedRecall).toBeGreaterThanOrEqual(0.9);
    expect(compactedRecall).toBeGreaterThanOrEqual(rebuiltRecall - 0.02);

    compacted.save();
    const reader = new VectorStore(path.join(tempDir, "compacted", "vectors"), dimensions);
    reader.loadStrict();
    expect(reader.count()).toBe(retained.length);
    for (const query of queries.slice(0, 10)) {
      expect(reader.search(query, 10).map(({ id }) => id)).toEqual(compacted.search(query, 10).map(({ id }) => id));
    }
  });

  it("finds every retained vector by its own query after a large compaction and strict reload", () => {
    const dimensions = 32;
    const vectors = seededVectors(4200, dimensions, 4200);
    const location = path.join(tempDir, "vectors");
    const store = new VectorStore(location, dimensions);
    store.addBatch(vectors.map((vector, i) => ({ id: `key-${i}`, vector, metadata: metadataFor(i) })));
    expect(store.compactExcluding(["key-1"])).toEqual({ removed: 1, retained: 4199 });
    store.save();
    const reader = new VectorStore(location, dimensions);
    reader.loadStrict();
    const missed = vectors.flatMap((vector, i) =>
      i === 1 || reader.search(vector, 10).some((hit) => hit.id === `key-${i}`) ? [] : [i]);
    expect(missed).toEqual([]);
  });

  it("lets an id that was compacted away come back", () => {
    const dimensions = 16;
    const vectors = seededVectors(20, dimensions, 3);
    const store = new VectorStore(path.join(tempDir, "vectors"), dimensions);
    store.addBatch(vectors.map((vector, i) => ({ id: `chunk-${i}`, vector, metadata: metadataFor(i) })));
    store.save();

    store.compactExcluding(["chunk-4"]);
    store.save();
    const [returned] = seededVectors(1, dimensions, 1234);
    store.add("chunk-4", returned, metadataFor(400));
    store.save();

    const reader = new VectorStore(path.join(tempDir, "vectors"), dimensions);
    reader.loadStrict();
    expect(reader.count()).toBe(20);
    expect(reader.getMetadata("chunk-4")).toEqual(metadataFor(400));
    expect(reader.search(returned, 1)[0]?.id).toBe("chunk-4");
  });

  it("leaves the store and its publication unchanged when nothing excluded is stored", () => {
    const dimensions = 8;
    const store = new VectorStore(path.join(tempDir, "vectors"), dimensions);
    store.addBatch(seededVectors(5, dimensions, 5).map((vector, i) => ({ id: `chunk-${i}`, vector, metadata: metadataFor(i) })));
    store.save();
    const pointer = fs.readFileSync(path.join(tempDir, "vectors.pointer.json"), "utf-8");

    expect(store.compactExcluding(["missing"])).toEqual({ removed: 0, retained: 5 });
    expect(store.compactExcluding(["chunk-1"])).toEqual({ removed: 1, retained: 4 });
    expect(fs.readFileSync(path.join(tempDir, "vectors.pointer.json"), "utf-8")).toBe(pointer);
  });
});

describe("indexer vector cleanup on small removals", () => {
  const dimensions = 8;
  let tempDir: string;
  let indexers: Indexer[] = [];
  let databases: Database[] = [];

  function installEmbeddingMock(): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      const data = texts.map((text) => {
        let seed = 7;
        for (const ch of text) seed = (seed * 131 + ch.charCodeAt(0)) % 1_000_003;
        return { embedding: Array.from({ length: dimensions }, (_, i) => Math.sin(seed * (i + 1)) + 0.01 * i) };
      });
      return new Response(JSON.stringify({ data, usage: { total_tokens: Math.max(1, texts.length) } }), {
        status: 200,
      });
    });
  }

  beforeEach(() => {
    installEmbeddingMock();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vector-cleanup-indexer-"));
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(indexers.map((indexer) => indexer.close()));
    databases.forEach((database) => database.close());
    indexers = [];
    databases = [];
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createIndexer(): Indexer {
    const config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: `mock-${dimensions}d`, dimensions },
      debug: { enabled: false },
      indexing: { watchFiles: false, retries: 0, retryDelayMs: 1, autoGc: false },
    });
    const indexer = new Indexer(tempDir, config, "opencode");
    indexers.push(indexer);
    return indexer;
  }

  function writeFiles(fileCount: number): void {
    for (let i = 0; i < fileCount; i += 1) {
      fs.writeFileSync(
        path.join(tempDir, "src", `module${i}.ts`),
        [
          `export function keep${i}(value: number) {`,
          `  return value * ${i + 2} + ${i};`,
          "}",
          "",
        ].join("\n"),
        "utf-8",
      );
    }
    fs.writeFileSync(
      path.join(tempDir, "src", "target.ts"),
      [
        "export function stays() {",
        "  return 'stays';",
        "}",
        "",
        "export function goesAway() {",
        "  return 'goes away';",
        "}",
      ].join("\n"),
      "utf-8",
    );
  }

  function dropOneChunk(): void {
    fs.writeFileSync(
      path.join(tempDir, "src", "target.ts"),
      ["export function stays() {", "  return 'stays';", "}"].join("\n"),
      "utf-8",
    );
  }

  function openStore(): VectorStore {
    const store = new VectorStore(path.join(tempDir, ".opencode", "index", "vectors"), dimensions);
    store.loadStrict();
    return store;
  }

  async function countCallsForOneChunkRemoval(fileCount: number): Promise<{
    adds: number;
    embeddingReads: number;
    chunkReads: number;
    saves: number;
    compactions: number;
    retainedVectors: number;
  }> {
    writeFiles(fileCount);
    const indexer = createIndexer();
    await indexer.index();
    dropOneChunk();

    const add = vi.spyOn(VectorStore.prototype, "add");
    const addBatch = vi.spyOn(VectorStore.prototype, "addBatch");
    const save = vi.spyOn(VectorStore.prototype, "save");
    const compact = vi.spyOn(VectorStore.prototype, "compactExcluding");
    const remove = vi.spyOn(VectorStore.prototype, "remove");
    const getEmbedding = vi.spyOn(Database.prototype, "getEmbedding");
    const getChunk = vi.spyOn(Database.prototype, "getChunk");
    const stats = await indexer.index();
    expect(stats.removedChunks).toBeGreaterThan(0);
    expect(remove).not.toHaveBeenCalled();
    const counts = {
      adds: add.mock.calls.length + addBatch.mock.calls.reduce((sum, [items]) => sum + items.length, 0),
      embeddingReads: getEmbedding.mock.calls.length,
      chunkReads: getChunk.mock.calls.length,
      saves: save.mock.calls.length,
      compactions: compact.mock.calls.length,
      retainedVectors: openStore().count(),
    };
    vi.restoreAllMocks();
    installEmbeddingMock();
    return counts;
  }

  it("does not touch every retained vector when one chunk stops being referenced", async () => {
    const small = await countCallsForOneChunkRemoval(4);
    await Promise.all(indexers.map((indexer) => indexer.close()));
    indexers = [];
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(tempDir, "src"), { recursive: true });
    installEmbeddingMock();
    const large = await countCallsForOneChunkRemoval(40);

    expect(large.retainedVectors).toBeGreaterThan(small.retainedVectors + 30);
    expect({ adds: large.adds, embeddingReads: large.embeddingReads, chunkReads: large.chunkReads }).toEqual({
      adds: small.adds,
      embeddingReads: small.embeddingReads,
      chunkReads: small.chunkReads,
    });
    expect(large.adds).toBeLessThan(5);
    expect(large.saves).toBe(1);
    expect(large.compactions).toBe(1);
  });

  it("keeps the published store in step with SQLite after a compacted removal and a returning chunk", async () => {
    writeFiles(6);
    const indexer = createIndexer();
    await indexer.index();
    const before = new Set(openStore().getAllKeys());

    dropOneChunk();
    await indexer.index();
    const afterRemoval = openStore();
    const database = new Database(path.join(tempDir, ".opencode", "index", "codebase.db"));
    databases.push(database);
    const removedKeys = [...before].filter((key) => !database.getChunk(key));
    expect(removedKeys.length).toBeGreaterThan(0);
    for (const key of removedKeys) expect(afterRemoval.getMetadata(key)).toBeUndefined();
    for (const key of afterRemoval.getAllKeys()) expect(database.getChunk(key)).not.toBeNull();
    expect(afterRemoval.count()).toBe(database.getStats().chunkCount);

    writeFiles(6);
    await indexer.index();
    const restored = openStore();
    expect(new Set(restored.getAllKeys())).toEqual(before);
    const results = await indexer.search("goes away", 5);
    expect(results.some((result) => result.name === "goesAway")).toBe(true);
  });

  it.each(["edit", "revert", "retry"])("reconciles an uncommitted vector publication on %s", async (action) => {
    writeFiles(4);
    const indexer = createIndexer();
    await indexer.index();
    const before = new Set(openStore().getAllKeys());
    const target = path.join(tempDir, "src", "target.ts");
    const original = fs.readFileSync(target, "utf8");
    fs.writeFileSync(target, original.replace("goesAway", "interimVersion"));
    const save = VectorStore.prototype.save;
    const failure = vi.spyOn(VectorStore.prototype, "save").mockImplementationOnce(function (this: VectorStore) {
      save.call(this);
      throw new Error("interrupted after vector publication");
    });
    await expect(indexer.index()).rejects.toThrow("interrupted after vector publication");
    failure.mockRestore();
    await indexer.close();
    const interim = openStore().getAllKeys().filter((id) => !before.has(id));
    expect(interim.length).toBeGreaterThan(0);
    if (action !== "retry") {
      fs.writeFileSync(target, action === "edit" ? original.replace("goesAway", "finalVersion") : original);
    }

    const resumed = createIndexer();
    await resumed.index();
    const after = openStore();
    const database = new Database(path.join(tempDir, ".opencode", "index", "codebase.db"));
    databases.push(database);
    const keys = new Set(after.getAllKeys());
    expect(keys).toEqual(new Set(database.getBranchChunkIds("default")));
    for (const id of interim) expect(keys.has(id)).toBe(action === "retry");
    if (action === "revert") expect(keys).toEqual(before);
    const results = await resumed.search("interimVersion", 10);
    expect(results.some((result) => result.name === "interimVersion")).toBe(action === "retry");
  });

  it("drops vectors left by a catalog prune on an otherwise unchanged refresh", async () => {
    writeFiles(4);
    const indexer = createIndexer();
    await indexer.index();
    await indexer.close();
    const before = openStore();
    const retained = new Set(before.getAllKeys());
    before.add("pruned", seededVectors(1, dimensions, 55)[0], metadataFor(77));
    before.save();

    const resumed = createIndexer();
    const save = vi.spyOn(VectorStore.prototype, "save");
    const stats = await resumed.index();
    expect(stats.indexedChunks).toBe(0);
    expect(new Set(openStore().getAllKeys())).toEqual(retained);
    expect(save).toHaveBeenCalledTimes(1);
    await resumed.index();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("falls back to the full rebuild when the compaction fails", async () => {
    writeFiles(6);
    const indexer = createIndexer();
    await indexer.index();
    const before = openStore().getAllKeys();

    dropOneChunk();
    vi.spyOn(VectorStore.prototype, "compactExcluding").mockImplementation(() => {
      throw new Error("simulated compaction failure");
    });
    const add = vi.spyOn(VectorStore.prototype, "add");
    const save = vi.spyOn(VectorStore.prototype, "save");
    await indexer.index();
    expect(add.mock.calls.length).toBeGreaterThan(5);
    expect(save).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    installEmbeddingMock();

    const after = openStore();
    const database = new Database(path.join(tempDir, ".opencode", "index", "codebase.db"));
    databases.push(database);
    expect(after.count()).toBe(database.getStats().chunkCount);
    expect(before.some((key) => !after.getMetadata(key))).toBe(true);
    for (const key of after.getAllKeys()) expect(database.getChunk(key)).not.toBeNull();
  });

  it("keeps the full SQLite rebuild on the health check", async () => {
    writeFiles(6);
    const indexer = createIndexer();
    await indexer.index();
    fs.rmSync(path.join(tempDir, "src", "target.ts"));

    const compact = vi.spyOn(VectorStore.prototype, "compactExcluding");
    const result = await indexer.healthCheck();
    expect(result.removed).toBeGreaterThan(0);
    expect(compact).not.toHaveBeenCalled();
  });
});
