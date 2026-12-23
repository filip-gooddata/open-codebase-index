import type { Database, SymbolData } from "../../native/index.js";

import { statSync } from "node:fs";

import { recordedFileHash } from "../../documents/prepare.js";
import { hashBytes, hashContent, hashFile } from "../../native/index.js";
import { throwIfOperationAborted } from "../../utils/operation-control.js";

/** Metadata prefix pairing a catalog's committed rows with the exact file-hash sidecar bytes written after them. */
export const FILE_HASH_PAIRING_PREFIX = "index.fileHashCacheFingerprint";
/** Pairing value while a run may have committed some of its rows but not yet its sidecar. */
export const FILE_HASH_PAIRING_INCOMPLETE = "incomplete";

/** Time one fallback answer may spend hashing files. Files left unchecked are left out. */
const MAX_HASHING_MS = 20_000;
/** Files hashed between event-loop turns when a whole graph is checked. */
const HASH_YIELD_INTERVAL = 64;

export interface FallbackCatalog {
  /** `own`: the active branch's last complete catalog. `donor`: another branch's. */
  source: "own" | "donor";
  branch: string;
  commit: string;
}

export interface FallbackViewOptions {
  catalog: FallbackCatalog;
  /** Read-only connection with a pinned snapshot. The view owns and closes it. */
  snapshot: Database;
  /** Stored path to file hash, as the catalog indexed it. */
  recordedHashes: ReadonlyMap<string, string>;
  /** Whether the catalog's rows are recorded as committed together with `recordedHashes`. */
  paired: boolean;
  resolvePath: (storedPath: string) => string;
  /** Whether this checkout's configuration would index the path at all. */
  isInScope: (storedPath: string) => boolean;
}

/** The plain symbol ID, which proves the file content a symbol row was extracted from. */
export function computeSymbolId(symbol: Omit<SymbolData, "id">, sourceHash: string): string {
  return `sym_${hashContent(
    symbol.filePath + ":" + symbol.name + ":" + symbol.kind + ":"
    + symbol.startLine + ":" + symbol.startCol + ":" + sourceHash,
  ).slice(0, 16)}`;
}

/**
 * Reads a catalog that may not match this checkout. Every file it returns rows
 * for is hashed here first and served only when its content is exactly what the
 * catalog indexed. `database` applies that check to name and file lookups.
 */
export class FallbackView {
  readonly catalog: FallbackCatalog;
  readonly database: Database;
  /** File state when its content was confirmed, or null for a file left out for good. */
  private readonly verdicts = new Map<string, string | null>();
  private readonly chunkFiles = new Map<string, string | null>();
  private readonly dropped = new Set<string>();
  private symbolIds: Set<string> | null = null;
  private symbolFiles: Map<string, string> | null = null;
  private hashingMs = 0;
  private retracted = false;

  constructor(private readonly options: FallbackViewOptions) {
    this.catalog = options.catalog;
    this.database = this.createVerifiedDatabase(options.snapshot);
  }

  /** Files with rows in the catalog that were left out because they changed here, are gone, or were not checked in time. */
  get droppedFiles(): string[] {
    return [...this.dropped].sort();
  }

  /** Answers from memory while the file's metadata is unchanged, since one answer asks many times. */
  servesFile(storedPath: string): boolean {
    const known = this.verdicts.get(storedPath);
    if (known === null) return false;
    const state = this.readFileState(storedPath);
    if (known !== undefined && known === state) return true;
    // The state is read before the content, so an edit in between is seen next time.
    const served = this.verifyFile(storedPath) && state !== null;
    this.verdicts.set(storedPath, served ? state : null);
    if (known !== undefined && !served) this.retracted = true;
    return served;
  }

  /** Whether bytes just read for the answer are what the catalog indexed. If not, the file is left out from here on. */
  confirmSource(storedPath: string, bytes: Buffer): boolean {
    if (!this.servesFile(storedPath)) return false;
    if (recordedFileHash(storedPath, hashBytes(bytes)) === this.options.recordedHashes.get(storedPath)) return true;
    this.verdicts.set(storedPath, null);
    this.dropped.add(storedPath);
    this.retracted = true;
    return false;
  }

  /**
   * Whether a file served since the last call has been left out after all, so
   * that an answer built meanwhile may still name it. Rechecks every served file.
   */
  takeRetraction(): boolean {
    for (const [storedPath, state] of this.verdicts) {
      if (state !== null) this.servesFile(storedPath);
    }
    const { retracted } = this;
    this.retracted = false;
    return retracted;
  }

  servesChunk(chunkId: string): boolean {
    let filePath = this.chunkFiles.get(chunkId);
    if (filePath === undefined) {
      filePath = this.options.snapshot.getChunk(chunkId)?.filePath ?? null;
      this.chunkFiles.set(chunkId, filePath);
    }
    return filePath !== null && this.servesFile(filePath);
  }

  /** Whether the symbol a call edge resolved to is in a served file. */
  servesSymbolId(symbolId: string): boolean {
    this.symbolFiles ??= new Map(
      this.options.snapshot.getSymbolsForBranch(this.catalog.branch).map((symbol) => [symbol.id, symbol.filePath]),
    );
    const filePath = this.symbolFiles.get(symbolId);
    return filePath !== undefined && this.servesFile(filePath);
  }

  /** Checks many files without holding the event loop, for operations that read the whole graph. */
  async keepServed<T>(
    entries: readonly T[],
    pathsOf: (entry: T) => readonly string[],
    control: { signal?: AbortSignal; heartbeat?: () => void | Promise<void> } = {},
  ): Promise<T[]> {
    const served: T[] = [];
    let checkedAtYield = this.verdicts.size;
    for (const entry of entries) {
      if (pathsOf(entry).every((filePath) => this.servesFile(filePath))) served.push(entry);
      if (this.verdicts.size - checkedAtYield < HASH_YIELD_INTERVAL) continue;
      checkedAtYield = this.verdicts.size;
      await control.heartbeat?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
      throwIfOperationAborted(control.signal);
    }
    return served;
  }

  close(): void {
    this.options.snapshot.close();
  }

  private verifyFile(storedPath: string): boolean {
    const recorded = this.options.recordedHashes.get(storedPath);
    // Rows of other catalogs in the store, not a file this catalog lost.
    if (recorded === undefined || !this.options.isInScope(storedPath)) return false;
    if (this.hashFileInBudget(storedPath) === recorded
      && (this.options.paired || this.rowsMatchHash(storedPath, recorded))) return true;
    this.dropped.add(storedPath);
    return false;
  }

  private readFileState(storedPath: string): string | null {
    try {
      const { dev, ino, size, mtimeMs, ctimeMs } = statSync(this.options.resolvePath(storedPath));
      return `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    } catch {
      return null;
    }
  }

  private hashFileInBudget(storedPath: string): string | null {
    if (this.hashingMs >= MAX_HASHING_MS) return null;
    const startedAt = performance.now();
    try {
      return recordedFileHash(storedPath, hashFile(this.options.resolvePath(storedPath)));
    } catch {
      // Gone or unreadable here, so its content cannot be confirmed.
      return null;
    } finally {
      this.hashingMs += performance.now() - startedAt;
    }
  }

  /**
   * Catalogs written before the pairing was recorded can hold rows newer than
   * their sidecar after an interrupted run. Symbol IDs carry the hash of the
   * content they came from, so they show which one a file's rows belong to.
   */
  private rowsMatchHash(storedPath: string, sourceHash: string): boolean {
    this.symbolIds ??= new Set(this.options.snapshot.getBranchSymbolIds(this.catalog.branch));
    return this.options.snapshot.getSymbolsByFile(storedPath)
      .every((symbol) => !this.symbolIds!.has(symbol.id) || computeSymbolId(symbol, sourceHash) === symbol.id);
  }

  private createVerifiedDatabase(snapshot: Database): Database {
    const served = <T extends { filePath: string }>(rows: T[]): T[] => rows.filter((row) => this.servesFile(row.filePath));
    const verified: Partial<Database> = {
      getChunksByFile: (filePath) => (this.servesFile(filePath) ? snapshot.getChunksByFile(filePath) : []),
      getChunksByName: (name) => served(snapshot.getChunksByName(name)),
      getChunksByNameCi: (name) => served(snapshot.getChunksByNameCi(name)),
      getSymbolsByFile: (filePath) => (this.servesFile(filePath) ? snapshot.getSymbolsByFile(filePath) : []),
      getSymbolsByName: (name) => served(snapshot.getSymbolsByName(name)),
      getSymbolsByNameCi: (name) => served(snapshot.getSymbolsByNameCi(name)),
      getCallersWithContext: (...args) => snapshot.getCallersWithContext(...args)
        .filter((edge) => edge.fromSymbolFilePath !== undefined && this.servesFile(edge.fromSymbolFilePath)),
    };
    // Everything else reads the snapshot through the prototype.
    return Object.assign(Object.create(snapshot) as Database, verified);
  }
}
