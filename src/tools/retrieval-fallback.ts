import type { Indexer } from "../indexer/index.js";
import type { RetrievalFallback } from "../utils/auto-index.js";

import { AsyncLocalStorage } from "node:async_hooks";

/** Added to a structured result, under `indexFallback`, when it was read from a catalog that may not match the checkout. */
export interface IndexFallback {
  incomplete: true;
  notice: string;
  /** `own`: this branch's last complete index. `donor`: another branch's. */
  source: "own" | "donor";
  branch: string;
  commit: string;
  refresh: "running" | "failed";
  droppedFiles: string[];
  droppedFileCount: number;
}

export interface RetrievalSource {
  getIndexer: () => Indexer;
  fallback?: RetrievalFallback;
}

const MAX_NAMED_DROPPED_FILES = 5;
/** Times one answer is built while files it uses keep being edited. */
const MAX_ANSWER_ATTEMPTS = 3;

export class AutoIndexRetrievalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoIndexRetrievalUnavailableError";
  }
}

/**
 * One tool call. All its operations read from the source the first of them
 * settled on, so a composite answer never mixes two snapshots or waits twice.
 */
class RetrievalScope {
  private readonly sources = new Map<string, Promise<RetrievalSource>>();
  private fallback: RetrievalFallback | undefined;

  resolve(key: string, open: () => Promise<RetrievalSource>): Promise<RetrievalSource> {
    let source = this.sources.get(key);
    if (!source) {
      source = open().then((opened) => {
        this.fallback ??= opened.fallback;
        return opened;
      });
      this.sources.set(key, source);
    }
    return source;
  }

  settled(key: string): Promise<RetrievalSource> | undefined {
    return this.sources.get(key);
  }

  takeRetraction(): boolean {
    return this.fallback?.reader.takeRetraction() ?? false;
  }

  describe(): IndexFallback | undefined {
    return this.fallback && describeFallback(this.fallback);
  }

  close(): void {
    for (const source of this.sources.values()) {
      // A cancelled call can end while its source is still being opened.
      void source.then((opened) => opened.fallback?.reader.close(), () => undefined);
    }
  }
}

const activeScope = new AsyncLocalStorage<RetrievalScope>();

/**
 * Runs one tool call that can tell its caller where the answer came from.
 * Retrieval falls back to another catalog only inside such a call: without a
 * way to show the notice it keeps waiting for a current index.
 *
 * `run` only reads. It runs again when a file it had already used was edited
 * meanwhile, because its earlier steps may name that file.
 */
export async function withRetrievalFallback<T>(run: () => T | Promise<T>): Promise<{ value: T; fallback?: IndexFallback }> {
  if (activeScope.getStore()) return { value: await run() };
  const scope = new RetrievalScope();
  try {
    for (let attempt = 1; attempt <= MAX_ANSWER_ATTEMPTS; attempt += 1) {
      const value = await activeScope.run(scope, async () => run());
      if (scope.takeRetraction()) continue;
      const fallback = scope.describe();
      return fallback ? { value, fallback } : { value };
    }
    throw new AutoIndexRetrievalUnavailableError(
      "Source files kept changing while the answer was read from an index that is not current. Retry when the edits have settled.",
    );
  } finally {
    scope.close();
  }
}

export function getRetrievalScope(): Pick<RetrievalScope, "resolve" | "settled"> | undefined {
  return activeScope.getStore();
}

/** Puts the notice where an agent reads it first. */
export function prependFallbackNotice(text: string, fallback: IndexFallback): string {
  return `${fallback.notice}\n\n${text}`;
}

/** Puts the notice before the first text block of an MCP or Pi result, whichever fields it otherwise has. */
export function withNoticeInContent<Block extends { type: string }>(content: readonly Block[], fallback: IndexFallback): Block[] {
  const first = content.findIndex((block) => block.type === "text");
  return content.map((block, index) => (index === first && "text" in block && typeof block.text === "string"
    ? { ...block, text: prependFallbackNotice(block.text, fallback) }
    : block));
}

function describeFallback({ reader, refresh, lastError }: RetrievalFallback): IndexFallback {
  const { source, branch, commit } = reader.catalog;
  const dropped = reader.droppedFiles();
  const droppedFiles = dropped.slice(0, MAX_NAMED_DROPPED_FILES);
  const origin = source === "own"
    ? `this branch's last complete index (commit ${commit.slice(0, 12)})`
    : `the index of branch "${branch}" (commit ${commit.slice(0, 12)})`;
  const omitted = dropped.length === 0
    ? "Files that changed since then are left out."
    : `Files that differ here were left out: ${droppedFiles.join(", ")}${dropped.length > droppedFiles.length ? ` and ${dropped.length - droppedFiles.length} more` : ""}.`;
  const next = refresh === "failed"
    ? `The last index refresh failed: ${lastError ?? "unknown error"} Check index_status, then run index_codebase.`
    : "Retry later for a complete answer, or call index_status for progress.";
  return {
    incomplete: true,
    notice: `INDEX WARNING: Incomplete answer from ${origin} because this checkout's own index is not current yet. ${omitted} `
      + `Files new in this checkout are missing too. A missing result, caller or path does not prove there is none: check with grep or file reads. ${next}`,
    source,
    branch,
    commit,
    refresh,
    droppedFiles,
    droppedFileCount: dropped.length,
  };
}
