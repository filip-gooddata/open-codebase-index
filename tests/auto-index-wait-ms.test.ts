import type { Indexer } from "../src/indexer/index.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_AUTO_INDEX_WAIT_MS, parseConfig } from "../src/config/schema.js";
import { waitForPublishedSnapshot } from "../src/utils/auto-index.js";
import { OperationCancelledError } from "../src/utils/operation-control.js";

function waitMsFor(value: unknown): number {
  return parseConfig({ indexing: { autoIndexWaitMs: value } }).indexing.autoIndexWaitMs;
}

describe("indexing.autoIndexWaitMs clamp", () => {
  it("defaults to 10 seconds when unset", () => {
    expect(parseConfig({}).indexing.autoIndexWaitMs).toBe(10_000);
    expect(parseConfig({ indexing: {} }).indexing.autoIndexWaitMs).toBe(10_000);
  });

  it("preserves values above 60 seconds", () => {
    expect(waitMsFor(60_001)).toBe(60_001);
    expect(waitMsFor(360_000)).toBe(360_000);
    expect(waitMsFor(MAX_AUTO_INDEX_WAIT_MS)).toBe(600_000);
  });

  it("clamps values above 10 minutes to 600000", () => {
    expect(waitMsFor(600_001)).toBe(600_000);
    expect(waitMsFor(3_600_000)).toBe(600_000);
    expect(waitMsFor(Number.POSITIVE_INFINITY)).toBe(600_000);
  });

  it("keeps the existing handling of negative, fractional, and non-numeric values", () => {
    expect(waitMsFor(-5)).toBe(0);
    expect(waitMsFor(0)).toBe(0);
    expect(waitMsFor(1500.9)).toBe(1500);
    expect(waitMsFor("360000")).toBe(10_000);
    expect(waitMsFor(null)).toBe(10_000);
  });
});

describe("waitForPublishedSnapshot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function coordinatorPublishingAt(publishAt: number): {
    coordinator: { getIndexer: () => Indexer };
    getStatus: ReturnType<typeof vi.fn>;
  } {
    const getStatus = vi.fn(async () => ({ indexed: Date.now() >= publishAt }));
    const indexer = { getStatus } as unknown as Indexer;
    return { coordinator: { getIndexer: () => indexer }, getStatus };
  }

  it("keeps waiting past 60 seconds for another session to publish and reports progress", async () => {
    const startedAt = Date.now();
    const { coordinator } = coordinatorPublishingAt(startedAt + 90_000);
    const reportProgress = vi.fn<(progress: number) => Promise<void>>(async () => undefined);
    let settledAt: number | undefined;

    const wait = waitForPublishedSnapshot(coordinator, 360_000, { reportProgress }).then(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(settledAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    await wait;

    expect(settledAt).toBeDefined();
    expect((settledAt ?? 0) - startedAt).toBeGreaterThanOrEqual(90_000);
    expect((settledAt ?? 0) - startedAt).toBeLessThan(91_000);
    const reported = reportProgress.mock.calls.map(([progress]) => progress);
    expect(reported.length).toBeGreaterThan(0);
    expect(Math.max(...reported)).toBeGreaterThanOrEqual(Math.floor((90_000 / 360_000) * 99) - 1);
    expect(Math.max(...reported)).toBeLessThan(100);
    for (let index = 1; index < reported.length; index += 1) {
      expect(reported[index]).toBeGreaterThanOrEqual(reported[index - 1]);
    }
  });

  it("gives up at the configured wait rather than at 60 seconds", async () => {
    const startedAt = Date.now();
    const { coordinator } = coordinatorPublishingAt(Number.POSITIVE_INFINITY);
    let settledAt: number | undefined;

    const wait = waitForPublishedSnapshot(coordinator, 120_000).then(() => {
      settledAt = Date.now();
    });
    await vi.advanceTimersByTimeAsync(60_500);
    expect(settledAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    await wait;

    expect((settledAt ?? 0) - startedAt).toBeGreaterThanOrEqual(120_000);
    expect((settledAt ?? 0) - startedAt).toBeLessThan(120_500);
  });

  it("returns at once for a broken vector index instead of waiting for a writer", async () => {
    const startedAt = Date.now();
    const integrity = {
      storePath: "/store/index",
      artifact: "vectors",
      reason: "trailer-missing",
      artifactPath: "/store/index/vectors",
      identity: "legacy:1:2:3:4",
      detail: "no trailer",
      repairCommand: "ocbi repair",
    };
    const getIndexFreshness = vi.fn(async () => ({
      current: false,
      readable: false,
      reason: "unreadable",
      integrity,
      message: "The vector index is broken.",
    }));
    const indexer = { getIndexFreshness } as unknown as Indexer;

    await waitForPublishedSnapshot({ getIndexer: () => indexer }, 360_000);

    expect(getIndexFreshness).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it("keeps waiting for a store that is unreadable for another reason", async () => {
    const getIndexFreshness = vi.fn(async () => ({ current: false, readable: false, reason: "unreadable" }));
    const indexer = { getIndexFreshness } as unknown as Indexer;
    let settled = false;

    const wait = waitForPublishedSnapshot({ getIndexer: () => indexer }, 5_000).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    await wait;
    expect(getIndexFreshness.mock.calls.length).toBeGreaterThan(1);
  });

  it("returns without polling when the wait is zero", async () => {
    const { coordinator, getStatus } = coordinatorPublishingAt(Number.POSITIVE_INFINITY);
    await waitForPublishedSnapshot(coordinator, 0);
    expect(getStatus).not.toHaveBeenCalled();
  });

  describe("while another session holds the refresh", () => {
    const stale = { readable: true, current: false, reason: "files-changed" } as const;
    const current = { readable: true, current: true, reason: "current" } as const;

    /**
     * Stands in for a reader whose full freshness check scans every source file.
     * `publish` is what a writer in another process does: new artifacts on disk,
     * hence a new publication signature, and a check that now finds them current.
     */
    function sharedStore(options: { scanMs?: number } = {}) {
      const state = {
        signature: "generation-1",
        freshness: stale as { readable: boolean; current: boolean; reason: string; integrity?: unknown; message?: string },
      };
      const getPublicationSignature = vi.fn(() => state.signature);
      const getIndexFreshness = vi.fn(async () => {
        // The answer reflects what was on disk when the scan began.
        const answer = { ...state.freshness };
        if (options.scanMs) await new Promise<void>((resolve) => setTimeout(resolve, options.scanMs));
        return answer;
      });
      const indexer = { getIndexFreshness, getPublicationSignature } as unknown as Indexer;
      return {
        coordinator: { getIndexer: () => indexer },
        getIndexFreshness,
        state,
        publish(freshness: typeof state.freshness = current): void {
          state.signature = `${state.signature}+`;
          state.freshness = freshness;
        },
      };
    }

    it("does not rescan every source file every 250ms while a writer is paused", async () => {
      const store = sharedStore();
      const startedAt = Date.now();
      let settledAt: number | undefined;
      const wait = waitForPublishedSnapshot(store.coordinator, 360_000).then((readiness) => {
        settledAt = Date.now();
        return readiness;
      });

      await vi.advanceTimersByTimeAsync(6_000);
      expect(settledAt).toBeUndefined();
      // Polling every 250ms would have run 24 full scans by now.
      expect(store.getIndexFreshness.mock.calls.length).toBeLessThanOrEqual(3);

      store.publish();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(wait).resolves.toMatchObject({ searchable: true });
      expect((settledAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThan(6_000 + 750);
      expect(store.getIndexFreshness.mock.calls.length).toBeLessThanOrEqual(4);
    });

    it("starts from the caller's check instead of repeating it", async () => {
      const store = sharedStore();
      const initial = { blocked: false, searchable: false, reason: "files-changed", publicationSignature: "generation-1" };

      const wait = waitForPublishedSnapshot(store.coordinator, 10_000, undefined, initial);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(store.getIndexFreshness).not.toHaveBeenCalled();
      store.publish();
      await vi.advanceTimersByTimeAsync(600);
      await expect(wait).resolves.toMatchObject({ searchable: true });
      expect(store.getIndexFreshness).toHaveBeenCalledOnce();
    });

    it("rechecks promptly when the caller's check predates a publication", async () => {
      const store = sharedStore();
      const initial = { blocked: false, searchable: false, reason: "files-changed", publicationSignature: "generation-0" };
      store.state.freshness = current;

      const wait = waitForPublishedSnapshot(store.coordinator, 10_000, undefined, initial);
      await vi.advanceTimersByTimeAsync(600);
      await expect(wait).resolves.toMatchObject({ searchable: true });
    });

    it("catches a publication that lands during a slow scan without waiting out the backoff", async () => {
      const store = sharedStore({ scanMs: 1_000 });
      const startedAt = Date.now();
      let settledAt: number | undefined;
      const wait = waitForPublishedSnapshot(store.coordinator, 360_000).then((readiness) => {
        settledAt = Date.now();
        return readiness;
      });

      // The first scan began on generation-1; the writer publishes halfway through it.
      await vi.advanceTimersByTimeAsync(500);
      store.publish();
      await vi.advanceTimersByTimeAsync(500);
      expect(settledAt).toBeUndefined();
      expect(store.getIndexFreshness).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(2_250);
      await expect(wait).resolves.toMatchObject({ searchable: true });
      expect(store.getIndexFreshness).toHaveBeenCalledTimes(2);
      // The backoff alone would not start the second scan before 3s, so it would end at 4s.
      expect((settledAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThanOrEqual(3_100);
    });

    it("never treats a changed signature alone as a fresh index", async () => {
      const store = sharedStore();
      const wait = waitForPublishedSnapshot(store.coordinator, 20_000);

      await vi.advanceTimersByTimeAsync(1_000);
      // A writer publishes, but the source changed again since: the index is still stale.
      store.publish(stale);
      await vi.advanceTimersByTimeAsync(1_000);
      const afterPublication = store.getIndexFreshness.mock.calls.length;
      expect(afterPublication).toBe(2);

      await vi.advanceTimersByTimeAsync(19_000);
      await expect(wait).resolves.toBeUndefined();
    });

    it("waits for a busy writer to settle instead of scanning on each of its writes", async () => {
      const store = sharedStore();
      const wait = waitForPublishedSnapshot(store.coordinator, 60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getIndexFreshness).toHaveBeenCalledOnce();

      // The writer touches its database on every poll for ten seconds.
      for (let tick = 0; tick < 40; tick += 1) {
        store.state.signature = `busy-${tick}`;
        await vi.advanceTimersByTimeAsync(250);
      }
      // Only the backoff checks ran: at 2s and 6s.
      expect(store.getIndexFreshness.mock.calls.length).toBeLessThanOrEqual(3);

      store.publish();
      await vi.advanceTimersByTimeAsync(750);
      await expect(wait).resolves.toMatchObject({ searchable: true });
    });

    it("still finds a current index when no publication signal arrives", async () => {
      const store = sharedStore();
      const startedAt = Date.now();
      let settledAt: number | undefined;
      const wait = waitForPublishedSnapshot(store.coordinator, 600_000).then((readiness) => {
        settledAt = Date.now();
        return readiness;
      });
      await vi.advanceTimersByTimeAsync(120_000);
      // Reverting an edit makes the index current again without any new publication.
      store.state.freshness = current;
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(wait).resolves.toMatchObject({ searchable: true });
      expect((settledAt ?? Number.POSITIVE_INFINITY) - startedAt).toBeLessThanOrEqual(120_000 + 31_000);
    });

    it("bounds full scans over a ten-minute wait and keeps reporting progress and liveness", async () => {
      const store = sharedStore();
      const reportProgress = vi.fn<(progress: number) => Promise<void>>(async () => undefined);
      const heartbeat = vi.fn(async () => undefined);
      const startedAt = Date.now();

      const wait = waitForPublishedSnapshot(store.coordinator, 600_000, { reportProgress, heartbeat });
      await vi.advanceTimersByTimeAsync(600_500);
      await expect(wait).resolves.toBeUndefined();

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(600_000);
      // Backoff from 2s to 30s: well under one scan per 20s, against 2,400 at 250ms.
      expect(store.getIndexFreshness.mock.calls.length).toBeLessThanOrEqual(30);
      expect(heartbeat.mock.calls.length).toBeGreaterThan(2_000);
      const reported = reportProgress.mock.calls.map(([progress]) => progress);
      expect(reported.length).toBeGreaterThan(2_000);
      expect(Math.max(...reported)).toBeGreaterThanOrEqual(98);
      for (let index = 1; index < reported.length; index += 1) {
        expect(reported[index]).toBeGreaterThanOrEqual(reported[index - 1]);
      }
    });

    it("returns promptly when the vector publication breaks during the wait", async () => {
      const store = sharedStore();
      const wait = waitForPublishedSnapshot(store.coordinator, 360_000);
      await vi.advanceTimersByTimeAsync(10_000);

      store.publish({
        readable: false,
        current: false,
        reason: "unreadable",
        integrity: { artifact: "vectors", reason: "trailer-missing" },
        message: "The vector index is broken.",
      });
      await vi.advanceTimersByTimeAsync(750);
      await expect(wait).resolves.toMatchObject({ integrity: { artifact: "vectors" }, blocked: true });
    });

    it("stops at once when the caller aborts between scans", async () => {
      const store = sharedStore();
      const controller = new AbortController();
      const wait = waitForPublishedSnapshot(store.coordinator, 360_000, { signal: controller.signal });
      const outcome = wait.then(() => "settled", (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await outcome).toBeInstanceOf(OperationCancelledError);
      expect(store.getIndexFreshness).toHaveBeenCalledOnce();
    });

    it("never waits past the deadline for the next scan", async () => {
      const store = sharedStore();
      const startedAt = Date.now();
      let settledAt: number | undefined;
      const wait = waitForPublishedSnapshot(store.coordinator, 3_100).then(() => { settledAt = Date.now(); });
      await vi.advanceTimersByTimeAsync(3_200);
      await wait;
      expect((settledAt ?? 0) - startedAt).toBeGreaterThanOrEqual(3_100);
      expect((settledAt ?? 0) - startedAt).toBeLessThan(3_200);
    });
  });
});
