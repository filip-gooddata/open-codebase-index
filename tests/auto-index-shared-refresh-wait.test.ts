import type { IndexFreshnessResult, Indexer } from "../src/indexer/index.js";

import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../src/config/schema.js";

const workerMocks = vi.hoisted(() => ({
  isBackgroundWorkerLeader: vi.fn(() => false),
  isBackgroundWorkerManaged: vi.fn(() => true),
  requestBackgroundWorker: vi.fn(),
  requestBackgroundWorkerRefresh: vi.fn(),
  stopBackgroundWorker: vi.fn(async () => undefined),
  updateBackgroundWorkerConfig: vi.fn(),
}));

// Another session leads the shared worker: this one only waits for its publication.
vi.mock("../src/utils/background-worker.js", () => workerMocks);

const {
  configureAutoIndex,
  resetAutoIndexCoordinatorsForTests,
  waitForAutoIndexForRetrieval,
} = await import("../src/utils/auto-index.js");

class SharedStoreReader {
  signature = "generation-1";
  freshness: IndexFreshnessResult = { readable: true, current: false, reason: "files-changed" };
  getPublicationSignature = vi.fn(() => this.signature);
  getIndexFreshness = vi.fn(async () => ({ ...this.freshness }));
  getStatus = vi.fn(async () => ({ indexed: true }));
  index = vi.fn(async () => {
    throw new Error("a waiting session must not index");
  });
  forceIndex = vi.fn(async () => {
    throw new Error("a waiting session must not index");
  });

  publish(freshness: IndexFreshnessResult = { readable: true, current: true, reason: "current" }): void {
    this.signature = `${this.signature}+`;
    this.freshness = freshness;
  }
}

describe("retrieval waiting on another session's refresh", () => {
  let projectRoot: string;

  beforeEach(() => {
    vi.useFakeTimers();
    projectRoot = mkdtempSync(path.join(os.tmpdir(), "auto-index-shared-wait-"));
  });

  afterEach(async () => {
    await resetAutoIndexCoordinatorsForTests();
    vi.useRealTimers();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function configure(reader: SharedStoreReader, autoIndexWaitMs = 360_000): void {
    const config = parseConfig({
      indexing: { autoIndex: true, autoIndexWaitMs, watchFiles: false, requireProjectMarker: false },
    });
    configureAutoIndex(projectRoot, "codex", config, () => reader as unknown as Indexer);
  }

  it("scans the source a few times, not every 250ms, across a six-second writer pause", async () => {
    const reader = new SharedStoreReader();
    configure(reader);
    const startedAt = Date.now();
    let settledAt: number | undefined;

    const retrieval = waitForAutoIndexForRetrieval(projectRoot, "codex").then((result) => {
      settledAt = Date.now();
      return result;
    });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(settledAt).toBeUndefined();
    expect(workerMocks.requestBackgroundWorkerRefresh).toHaveBeenCalled();

    reader.publish();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(retrieval).resolves.toEqual({ ready: true });
    expect((settledAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThan(6_750);
    // Before, every 250ms poll ran a full scan: 26 for this pause, plus one before and one after.
    expect(reader.getIndexFreshness.mock.calls.length).toBeLessThanOrEqual(4);
    expect(reader.index).not.toHaveBeenCalled();
  });

  it("gives an accurate final answer from a fresh check when the wait runs out", async () => {
    const reader = new SharedStoreReader();
    configure(reader, 5_000);

    const retrieval = waitForAutoIndexForRetrieval(projectRoot, "codex");
    await vi.advanceTimersByTimeAsync(4_900);
    // The source is current again just before the deadline, with no new publication.
    reader.freshness = { readable: true, current: true, reason: "current" };
    await vi.advanceTimersByTimeAsync(500);

    await expect(retrieval).resolves.toEqual({ ready: true });
  });

  it("reports a broken vector index that appears during the wait without waiting it out", async () => {
    const reader = new SharedStoreReader();
    configure(reader);

    const retrieval = waitForAutoIndexForRetrieval(projectRoot, "codex");
    await vi.advanceTimersByTimeAsync(3_000);
    reader.publish({
      readable: false,
      current: false,
      reason: "unreadable",
      integrity: {
        storePath: "/store/index",
        artifact: "vectors",
        reason: "trailer-missing",
        artifactPath: "/store/index/vectors",
        identity: "legacy:1:2:3:4",
        detail: "no trailer",
        repairCommand: "ocbi repair",
      },
      message: "The vector index is broken.",
    } as IndexFreshnessResult);
    await vi.advanceTimersByTimeAsync(750);

    await expect(retrieval).resolves.toMatchObject({
      ready: false,
      text: "The vector index is broken.",
      integrity: { artifact: "vectors" },
    });
  });

  describe("with a catalog that can answer meanwhile", () => {
    class FallbackCapableReader extends SharedStoreReader {
      branchSignature = "own-1";
      close = vi.fn();
      reader = { catalog: { source: "own", branch: "feature", commit: "a".repeat(40) }, indexer: {}, droppedFiles: () => [], close: this.close };
      supportsRetrievalFallback = vi.fn(() => true);
      getBranchPublicationSignature = vi.fn(() => this.branchSignature);
      openFallbackReader = vi.fn(async (): Promise<unknown> => this.reader);
    }

    function retrieve(reader: FallbackCapableReader, signal?: AbortSignal) {
      configure(reader);
      return waitForAutoIndexForRetrieval(projectRoot, "codex", { signal }, { allowFallback: true });
    }

    it("answers after 15 seconds with a single source scan, whatever other branches publish", async () => {
      const reader = new FallbackCapableReader();
      const retrieval = retrieve(reader);

      for (let second = 0; second < 14; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        reader.signature = `other-branch-${second}`;
      }
      expect(reader.openFallbackReader).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);

      await expect(retrieval).resolves.toMatchObject({ ready: true, fallback: { reader: reader.reader, refresh: "running" } });
      expect(reader.getIndexFreshness).toHaveBeenCalledOnce();
      expect(workerMocks.requestBackgroundWorkerRefresh).toHaveBeenCalled();
    });

    it("answers from the current index when this branch is published within that time", async () => {
      const reader = new FallbackCapableReader();
      const retrieval = retrieve(reader);
      await vi.advanceTimersByTimeAsync(3_000);
      reader.branchSignature = "own-2";
      reader.publish();
      await vi.advanceTimersByTimeAsync(750);

      await expect(retrieval).resolves.toEqual({ ready: true });
      expect(reader.getIndexFreshness).toHaveBeenCalledTimes(2);
      expect(reader.openFallbackReader).not.toHaveBeenCalled();
    });

    it("spends the rest of autoIndexWaitMs waiting when no catalog can serve", async () => {
      const reader = new FallbackCapableReader();
      reader.openFallbackReader.mockResolvedValue(null);
      const startedAt = Date.now();
      let settledAt = 0;
      const retrieval = retrieve(reader).then((result) => {
        settledAt = Date.now();
        return result;
      });
      await vi.advanceTimersByTimeAsync(361_000);

      await expect(retrieval).resolves.toMatchObject({ ready: false });
      expect(settledAt - startedAt).toBeGreaterThanOrEqual(359_000);
      expect(settledAt - startedAt).toBeLessThanOrEqual(360_500);
    });

    it("closes a catalog that opens only after the call was cancelled", async () => {
      const reader = new FallbackCapableReader();
      let open: (value: unknown) => void = () => undefined;
      reader.openFallbackReader.mockImplementation(() => new Promise((resolve) => { open = resolve; }));
      const controller = new AbortController();
      const outcome = retrieve(reader, controller.signal).then(() => "settled", () => "cancelled");
      await vi.advanceTimersByTimeAsync(15_100);
      expect(reader.openFallbackReader).toHaveBeenCalledOnce();

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toBe("cancelled");
      open(reader.reader);
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.close).toHaveBeenCalledOnce();
    });
  });
});
