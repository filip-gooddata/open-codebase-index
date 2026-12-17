/**
 * Synthetic benchmark: dropping a few chunks from a large vector store.
 *
 * Compares the full rebuild (reset, then one SQLite read and one add per
 * retained vector, then save) with the in-memory compaction (one native call,
 * then save), from the same published store, using the real native bindings.
 * Also compares recall@10 of both results against exact search.
 *
 * Run with: npx tsx benchmarks/vector-compaction.ts [vectors=20000] [dimensions=1024] [removed=1] [queries=50]
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { Database, VectorStore } from "../src/native/index.js";
import type { ChunkMetadata } from "../src/native/index.js";

const [vectorCount = 20000, dimensions = 1024, removedCount = 1, queryCount = 50] = process.argv
  .slice(2)
  .map((value) => Number.parseInt(value, 10));

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
}

function normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

/** Unit vectors around a few hundred centers, as embeddings of related code cluster. */
function clusteredVectors(count: number, dims: number, seed: number): Float32Array[] {
  const next = random(seed);
  const centers = Array.from({ length: Math.max(1, Math.floor(count / 100)) }, () =>
    normalize(Float32Array.from({ length: dims }, next)));
  return Array.from({ length: count }, (_, i) => {
    const center = centers[i % centers.length];
    return normalize(Float32Array.from({ length: dims }, (_, d) => center[d] + (9.6 / Math.sqrt(dims)) * next()));
  });
}

/** Queries near stored vectors. */
function queriesNear(vectors: Float32Array[], count: number, seed: number): Float32Array[] {
  const next = random(seed);
  return Array.from({ length: count }, (_, i) => {
    const base = vectors[(i * 7919) % vectors.length];
    return normalize(Float32Array.from(base, (value) => value + (6.4 / Math.sqrt(base.length)) * next()));
  });
}

function metadataFor(index: number): ChunkMetadata {
  return {
    filePath: `src/file-${index % 500}.ts`,
    startLine: index,
    endLine: index + 3,
    chunkType: "function",
    name: `fn${index}`,
    language: "typescript",
    hash: `content-${index}`,
  };
}

function elapsed(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function copyDir(from: string, to: string): void {
  fs.cpSync(from, to, { recursive: true });
}

/** The cleanup the indexer ran before compaction existed. */
function fullRebuild(store: VectorStore, database: Database, excluded: Set<string>): void {
  const retainedEntries = store.getAllMetadata().filter(({ key }) => !excluded.has(key));
  store.reset();
  for (const { key, metadata } of retainedEntries) {
    const chunk = database.getChunk(key);
    if (!chunk) continue;
    const buffer = database.getEmbedding(chunk.contentHash);
    if (!buffer) continue;
    const vector = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
    store.add(key, Array.from(vector), metadata);
  }
  store.save();
}

function recallAt10(store: VectorStore, queries: Float32Array[], vectors: Float32Array[], ids: string[], excluded: Set<string>): number {
  let total = 0;
  for (const query of queries) {
    const exact = ids
      .map((id, i) => ({ id, score: excluded.has(id) ? -Infinity : vectors[i].reduce((sum, v, d) => sum + v * query[d], 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ id }) => id);
    const expected = new Set(exact);
    const found = store.search(Array.from(query), 10).map(({ id }) => id);
    if (found.some((id) => excluded.has(id))) throw new Error("A removed id came back from search");
    total += found.filter((id) => expected.has(id)).length / 10;
  }
  return total / queries.length;
}

function main(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vector-compaction-bench-"));
  try {
    const vectors = clusteredVectors(vectorCount, dimensions, 11);
    const ids = vectors.map((_, i) => `chunk-${i}`);

    const seedDir = path.join(root, "seed");
    fs.mkdirSync(seedDir);
    const database = new Database(path.join(seedDir, "codebase.db"));
    const store = new VectorStore(path.join(seedDir, "vectors"), dimensions);
    let start = process.hrtime.bigint();
    const batch = 1000;
    for (let offset = 0; offset < vectorCount; offset += batch) {
      const slice = ids.slice(offset, offset + batch);
      database.upsertEmbeddingsBatch(slice.map((_, i) => ({
        contentHash: `content-${offset + i}`,
        embedding: Buffer.from(vectors[offset + i].buffer.slice(0)),
        chunkText: "",
        model: "synthetic",
      })));
      database.upsertChunksBatch(slice.map((chunkId, i) => ({
        chunkId,
        contentHash: `content-${offset + i}`,
        filePath: `src/file-${(offset + i) % 500}.ts`,
        startLine: offset + i,
        endLine: offset + i + 3,
        name: `fn${offset + i}`,
        language: "typescript",
      })));
      store.addBatch(slice.map((id, i) => ({ id, vector: Array.from(vectors[offset + i]), metadata: metadataFor(offset + i) })));
    }
    store.save();
    database.close();
    console.log(`seed: ${vectorCount} vectors x ${dimensions} dims in ${(elapsed(start) / 1000).toFixed(1)} s`);

    const excluded = new Set(ids.filter((_, i) => i % Math.max(1, Math.floor(vectorCount / removedCount)) === 0).slice(0, removedCount));
    const queries = queriesNear(vectors, queryCount, 97);

    const rebuildDir = path.join(root, "rebuild");
    copyDir(seedDir, rebuildDir);
    const rebuildDb = new Database(path.join(rebuildDir, "codebase.db"));
    const rebuildStore = new VectorStore(path.join(rebuildDir, "vectors"), dimensions);
    rebuildStore.loadStrict();
    start = process.hrtime.bigint();
    fullRebuild(rebuildStore, rebuildDb, excluded);
    const rebuildMs = elapsed(start);
    rebuildDb.close();

    const compactDir = path.join(root, "compact");
    copyDir(seedDir, compactDir);
    const compactStore = new VectorStore(path.join(compactDir, "vectors"), dimensions);
    compactStore.loadStrict();
    start = process.hrtime.bigint();
    const stats = compactStore.compactExcluding([...excluded]);
    const compactOnlyMs = elapsed(start);
    compactStore.save();
    const compactMs = elapsed(start);

    const reader = new VectorStore(path.join(compactDir, "vectors"), dimensions);
    reader.loadStrict();
    if (reader.count() !== vectorCount - excluded.size || stats.removed !== excluded.size) {
      throw new Error("Compaction published the wrong vectors");
    }

    const rebuildRecall = recallAt10(rebuildStore, queries, vectors, ids, excluded);
    const compactRecall = recallAt10(reader, queries, vectors, ids, excluded);
    console.log(`removed: ${excluded.size}`);
    console.log(`full rebuild (reset + per-vector SQLite reads and adds + save): ${(rebuildMs / 1000).toFixed(2)} s`);
    console.log(`compaction + save: ${(compactMs / 1000).toFixed(2)} s (compaction alone ${(compactOnlyMs / 1000).toFixed(2)} s)`);
    console.log(`speedup: ${(rebuildMs / compactMs).toFixed(1)}x`);
    console.log(`recall@10 vs exact: full rebuild ${rebuildRecall.toFixed(3)}, compaction ${compactRecall.toFixed(3)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main();
