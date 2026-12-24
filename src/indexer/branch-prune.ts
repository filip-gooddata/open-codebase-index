import type { BranchCatalogRows, Database } from "../native/index.js";

import { readdirSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";

import { hashContent } from "../native/index.js";
import { getErrorMessage } from "../git/branch-resolution.js";
import { FILE_HASH_PAIRING_PREFIX } from "./fallback/catalog.js";
import { idleDaysSince, type IdleCatalogSurvey } from "./prune/idle-catalogs.js";

/** Metadata a catalog keys as `${prefix}.${hash24(catalogKey)}` and a new branch seeds from its base. */
export const BRANCH_SEED_METADATA_PREFIXES = [
  "index.callGraphResolutionVersion",
  "index.localModuleResolutionConfigHash",
  "index.scipTypeScriptState",
  "index.parser.javascriptVersion",
  "index.parser.swiftVersion",
  "index.parser.metalVersion",
  "index.parser.markupVersion",
  "index.parser.kotlinVersion",
  "index.parser.rubyVersion",
  "index.symbolExtractorVersion",
  // The sidecar is copied byte for byte, so its pairing holds for the new branch too.
  FILE_HASH_PAIRING_PREFIX,
] as const;

/** Every metadata prefix a catalog keys as `${prefix}.${hash24(catalogKey)}`. */
const BRANCH_CATALOG_METADATA_PREFIXES = ["index.branchCommit", ...BRANCH_SEED_METADATA_PREFIXES] as const;

/** Runtime sidecars a project-scope catalog keys as `${base}.${hash16(catalogKey)}${ext}`. */
const BRANCH_CATALOG_SIDECARS = ["file-hashes.json", "file-dependencies.json", "failed-batches.json"] as const;

export interface BranchPruneCatalog {
  key: string;
  rows: Omit<BranchCatalogRows, "branch">;
  sidecars: string[];
  /** Only for the catalog of a checked-out worktree that --idle-days selected. */
  idle?: { lastActivity: string; idleDays: number; worktrees: string[] };
}

export interface BranchPruneProtection {
  key: string;
  reason: string;
  /** Null when the reason holds whatever the activity, or it could not be determined. */
  lastActivity: string | null;
  idleDays: number | null;
}

export interface BranchPruneRefusal {
  key: string;
  reason: string;
}

export interface BranchPruneTotals {
  branchChunks: number;
  branchSymbols: number;
  branchCallEdges: number;
  branchCallEdgesStale: number;
  metadata: number;
  sidecars: number;
}

export interface BranchPruneGc {
  symbols: number;
  callEdges: number;
  chunks: number;
  embeddings: number;
}

export interface BranchPruneResult {
  applied: boolean;
  indexPath: string;
  catalogCount: number;
  liveCatalogCount: number;
  catalogs: BranchPruneCatalog[];
  refused: BranchPruneRefusal[];
  removed: BranchPruneTotals | null;
  gc: BranchPruneGc | null;
  elapsedMs: number;
  /** Only with --idle-days: the threshold and every stored catalog it kept. */
  idle?: { days: number; protected: BranchPruneProtection[] };
}

export interface BranchPrunePlanInput {
  database: Database;
  indexPath: string;
  /** Catalog keys of every checked-out worktree, already mapped through the store's scope. */
  liveKeys: ReadonlySet<string>;
  /** Explicit catalog keys; when absent, every listed non-live catalog the key filter accepts. */
  keys?: readonly string[];
  /** Global scope shares a store across projects: only this project's keys are candidates. */
  candidateKeyFilter: (key: string) => boolean;
  /** Also select the idle catalogs of this survey, and never the ones it protects. */
  idle?: { survey: IdleCatalogSurvey; nowMs: number };
}

export interface BranchPrunePlan {
  catalogCount: number;
  liveCatalogCount: number;
  catalogs: BranchPruneCatalog[];
  refused: BranchPruneRefusal[];
  metadataKeys: string[];
  protected: BranchPruneProtection[];
}

function catalogMetadataKeys(key: string): string[] {
  const hash = hashContent(key).slice(0, 24);
  return BRANCH_CATALOG_METADATA_PREFIXES.map((prefix) => `${prefix}.${hash}`);
}

/** Sidecar file names of a namespaced catalog, the file-hash cache first. */
export function catalogSidecarNames(key: string): string[] {
  const namespace = hashContent(key).slice(0, 16);
  return BRANCH_CATALOG_SIDECARS.map((fileName) => {
    const extension = path.extname(fileName);
    return `${fileName.slice(0, -extension.length)}.${namespace}${extension}`;
  });
}

/** A catalog's sidecars and the temp files an interrupted atomic publish of one left behind. */
function catalogSidecarPaths(indexPath: string, entries: readonly string[], key: string): string[] {
  const names = catalogSidecarNames(key);
  return entries
    .filter((entry) => names.some((name) => entry === name || (entry.startsWith(`.${name}.`) && entry.endsWith(".tmp"))))
    .map((entry) => path.join(indexPath, entry))
    .filter((filePath) => statSync(filePath, { throwIfNoEntry: false })?.isFile() === true);
}

export function planBranchPrune(input: BranchPrunePlanInput): BranchPrunePlan {
  const listed = [...new Set([...input.database.getAllBranches(), ...input.database.getCallEdgeOverlayBranches()])];
  const refused: BranchPruneRefusal[] = [];
  let targets: string[];
  if (input.keys) {
    targets = [];
    for (const key of new Set(input.keys)) {
      if (input.liveKeys.has(key)) {
        refused.push({ key, reason: "catalog of a checked-out worktree" });
      } else if (key === "") {
        refused.push({ key, reason: "empty catalog key" });
      } else if (!input.candidateKeyFilter(key)) {
        refused.push({ key, reason: "catalog of another project in this global index" });
      } else {
        targets.push(key);
      }
    }
  } else {
    const { survey } = input.idle ?? {};
    targets = listed.filter((key) => (survey ? !survey.protectedKeys.has(key) : !input.liveKeys.has(key))
      && input.candidateKeyFilter(key));
  }
  targets.sort();

  const rows = input.database.countBranchCatalogRows(targets);
  // Unsuffixed sidecars belong to the default or shared catalog and never match a namespace.
  const entries = readdirSync(input.indexPath);
  const catalogs = rows.map(({ branch, ...counts }) => ({
    key: branch,
    rows: counts,
    sidecars: catalogSidecarPaths(input.indexPath, entries, branch),
    ...describeIdleCatalog(branch, input.idle),
  }));
  return {
    catalogCount: listed.length,
    liveCatalogCount: listed.filter((key) => input.liveKeys.has(key)).length,
    catalogs,
    refused,
    metadataKeys: targets.flatMap(catalogMetadataKeys),
    protected: input.idle ? describeProtectedCatalogs(listed, input.idle) : [],
  };
}

function describeIdleCatalog(key: string, idle: BranchPrunePlanInput["idle"]): Pick<BranchPruneCatalog, "idle"> {
  const catalog = idle?.survey.idle.get(key);
  if (!idle || !catalog) return {};
  return {
    idle: {
      lastActivity: new Date(catalog.lastActivityMs).toISOString(),
      idleDays: idleDaysSince(catalog.lastActivityMs, idle.nowMs),
      worktrees: catalog.worktrees,
    },
  };
}

function describeProtectedCatalogs(
  listed: readonly string[],
  idle: NonNullable<BranchPrunePlanInput["idle"]>,
): BranchPruneProtection[] {
  return [...listed].sort().flatMap((key) => {
    const catalog = idle.survey.protectedKeys.get(key);
    if (!catalog) return [];
    const { reason, lastActivityMs } = catalog;
    return [{
      key,
      reason,
      lastActivity: lastActivityMs === null ? null : new Date(lastActivityMs).toISOString(),
      idleDays: lastActivityMs === null ? null : idleDaysSince(lastActivityMs, idle.nowMs),
    }];
  });
}

/** Drop catalogs whose worktree was checked out after the plan was made. */
export function withoutLiveCatalogs(plan: BranchPrunePlan, liveKeys: ReadonlySet<string>): BranchPrunePlan {
  const checkedOut = plan.catalogs.filter((catalog) => liveKeys.has(catalog.key));
  if (checkedOut.length === 0) return plan;
  const kept = plan.catalogs.filter((catalog) => !liveKeys.has(catalog.key));
  return {
    ...plan,
    catalogs: kept,
    refused: [...plan.refused, ...checkedOut.map(({ key }) => ({ key, reason: "checked out while pruning" }))],
    metadataKeys: kept.flatMap(({ key }) => catalogMetadataKeys(key)),
  };
}

export type BranchPruneApplyOutcome =
  | { applied: true; catalogs: BranchPruneCatalog[]; removed: BranchPruneTotals; gc: BranchPruneGc }
  | { applied: false; liveKeys: ReadonlySet<string> };

function unlinkExisting(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Set in the catalog delete's transaction and cleared by the orphan collection, so a
 * recovered lease tells a prune that committed from one that died before its commit.
 */
export const BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY = "prune.orphanGcPending";

/**
 * Last activity of each catalog an idle prune is about to delete, written before
 * the first batch. A run killed after it removed a catalog's sidecars but before
 * its commit would otherwise leave a catalog whose idle time nobody can tell.
 */
const IDLE_PRUNE_ACTIVITY_KEY = "prune.idleActivity";

/** Membership rows one idle-prune transaction may delete, which bounds how far the WAL grows. */
const IDLE_PRUNE_BATCH_ROWS = 1_000_000;
/** Times one batch is retried without the catalogs that became active under it. */
const IDLE_PRUNE_BATCH_ATTEMPTS = 3;

type CatalogDeleteOutcome =
  | { applied: true; catalogs: BranchPruneCatalog[]; removed: BranchPruneTotals }
  | { applied: false; liveKeys: ReadonlySet<string> };

function emptyTotals(): BranchPruneTotals {
  return {
    branchChunks: 0,
    branchSymbols: 0,
    branchCallEdges: 0,
    branchCallEdgesStale: 0,
    metadata: 0,
    sidecars: 0,
  };
}

/**
 * Delete the planned catalogs in one write transaction and commit only if
 * readLiveKeys, read after the deletes, still shows none of them checked out.
 * Sidecars go before the commit, so an interrupted run leaves the catalog's
 * rows for a retry to find. The caller collects the orphans.
 */
async function deletePlannedCatalogs(
  database: Database,
  plan: Pick<BranchPrunePlan, "catalogs" | "metadataKeys">,
  readLiveKeys: () => Promise<ReadonlySet<string>>,
): Promise<CatalogDeleteOutcome> {
  let catalogs: BranchPruneCatalog[];
  const removed = emptyTotals();
  database.beginWriteTransaction();
  let open = true;
  try {
    const pruned = database.deleteBranchCatalogs(plan.catalogs.map((catalog) => catalog.key), plan.metadataKeys);
    const liveKeys = await readLiveKeys();
    if (plan.catalogs.some((catalog) => liveKeys.has(catalog.key))) {
      open = false;
      database.rollbackWriteTransaction();
      return { applied: false, liveKeys };
    }
    database.setMetadata(BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY, "1");
    removed.metadata = pruned.metadata;
    catalogs = plan.catalogs.map((catalog, index) => {
      const { branchChunks, branchSymbols, branchCallEdges, branchCallEdgesStale } = pruned.branches[index];
      removed.branchChunks += branchChunks;
      removed.branchSymbols += branchSymbols;
      removed.branchCallEdges += branchCallEdges;
      removed.branchCallEdgesStale += branchCallEdgesStale;
      const sidecars = catalog.sidecars.filter(unlinkExisting);
      removed.sidecars += sidecars.length;
      return { ...catalog, rows: { branchChunks, branchSymbols, branchCallEdges, branchCallEdgesStale }, sidecars };
    });
    open = false;
    database.commitWriteTransaction();
  } catch (error: unknown) {
    if (open) database.rollbackWriteTransaction();
    throw error;
  }

  return { applied: true, catalogs, removed };
}

export async function applyBranchPrune(
  database: Database,
  plan: BranchPrunePlan,
  readLiveKeys: () => Promise<ReadonlySet<string>>,
): Promise<BranchPruneApplyOutcome> {
  const deleted = await deletePlannedCatalogs(database, plan, readLiveKeys);
  return deleted.applied ? { ...deleted, gc: collectBranchPruneOrphans(database) } : deleted;
}

/** Groups catalogs into transactions of at most maxRows membership rows. A larger catalog gets its own. */
export function batchBranchPruneCatalogs(
  catalogs: readonly BranchPruneCatalog[],
  maxRows = IDLE_PRUNE_BATCH_ROWS,
): BranchPruneCatalog[][] {
  const batches: BranchPruneCatalog[][] = [];
  let batchRows = 0;
  for (const catalog of catalogs) {
    const { branchChunks, branchSymbols, branchCallEdges, branchCallEdgesStale } = catalog.rows;
    const rows = branchChunks + branchSymbols + branchCallEdges + branchCallEdgesStale;
    if (batches.length === 0 || batchRows + rows > maxRows) {
      batches.push([]);
      batchRows = 0;
    }
    batches[batches.length - 1].push(catalog);
    batchRows += rows;
  }
  return batches;
}

/** Activity an interrupted idle prune recorded, by catalog key. Unreadable records count as none. */
export function readRecordedIdleActivity(database: Database): Map<string, number> {
  const recorded = database.getMetadata(IDLE_PRUNE_ACTIVITY_KEY);
  if (recorded === null) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(recorded) as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number"));
  } catch {
    return new Map();
  }
}

/**
 * Delete the planned catalogs in several transactions, each with its own check
 * that none of its catalogs became active, then collect the orphans once. Every
 * committed batch leaves a consistent store, so a killed run is simply repeated.
 */
export async function applyIdleBranchPrune(
  database: Database,
  plan: BranchPrunePlan,
  readKeptKeys: () => Promise<ReadonlySet<string>>,
): Promise<{ applied: Extract<BranchPruneApplyOutcome, { applied: true }>; refused: BranchPruneRefusal[] }> {
  const catalogs: BranchPruneCatalog[] = [];
  const removed = emptyTotals();
  const refused: BranchPruneRefusal[] = [];
  const activity = plan.catalogs.flatMap(({ key, idle }) => idle ? [[key, Date.parse(idle.lastActivity)] as const] : []);
  if (activity.length > 0) database.setMetadata(IDLE_PRUNE_ACTIVITY_KEY, JSON.stringify(Object.fromEntries(activity)));

  try {
    for (const batch of batchBranchPruneCatalogs(plan.catalogs)) {
      let pending = batch;
      for (let attempt = 1; pending.length > 0; attempt += 1) {
        const outcome = await deletePlannedCatalogs(
          database,
          { catalogs: pending, metadataKeys: pending.flatMap(({ key }) => catalogMetadataKeys(key)) },
          readKeptKeys,
        );
        if (outcome.applied) {
          catalogs.push(...outcome.catalogs);
          for (const name of Object.keys(removed) as Array<keyof BranchPruneTotals>) removed[name] += outcome.removed[name];
          break;
        }
        const keep = (reason: string, dropped: readonly BranchPruneCatalog[]): void => {
          refused.push(...dropped.map(({ key }) => ({ key, reason })));
        };
        keep("became active or protected while pruning", pending.filter(({ key }) => outcome.liveKeys.has(key)));
        pending = pending.filter(({ key }) => !outcome.liveKeys.has(key));
        if (attempt === IDLE_PRUNE_BATCH_ATTEMPTS) {
          keep("worktrees kept changing while pruning; run the prune again", pending);
          break;
        }
      }
    }
  } catch (error: unknown) {
    if (catalogs.length === 0) throw error;
    throw new Error(
      `${getErrorMessage(error)} ${plural(catalogs.length, "catalog")} had already been removed; run the prune again to finish.`,
      { cause: error },
    );
  }
  database.deleteMetadata(IDLE_PRUNE_ACTIVITY_KEY);
  return { applied: { applied: true, catalogs, removed, gc: collectBranchPruneOrphans(database) }, refused };
}

/** Collect the chunks, symbols, edges and embeddings no remaining catalog references. */
export function collectBranchPruneOrphans(database: Database): BranchPruneGc {
  const gc = {
    symbols: database.gcOrphanSymbols(),
    callEdges: database.gcOrphanCallEdges(),
    chunks: database.gcOrphanChunks(),
    embeddings: database.gcOrphanEmbeddings(),
  };
  database.deleteMetadata(BRANCH_PRUNE_ORPHAN_GC_PENDING_KEY);
  return gc;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function formatIdleProtection(idle: NonNullable<BranchPruneResult["idle"]>): string[] {
  return [
    `Idle threshold: ${plural(idle.days, "day")}. Protected ${plural(idle.protected.length, "catalog")}:`,
    ...idle.protected.map(({ key, reason, lastActivity, idleDays }) =>
      `  ${key}  ${reason}${lastActivity === null ? "" : ` last_activity=${lastActivity} idle_days=${idleDays}`}`),
  ];
}

export function formatBranchPruneResult(result: BranchPruneResult): string {
  const lines: string[] = [];
  const verb = result.applied ? "Removed" : "Would remove";
  lines.push(`Index: ${result.indexPath}`);
  lines.push(`Catalogs: ${result.catalogCount} listed, ${result.liveCatalogCount} of checked-out worktrees`);
  if (result.idle) lines.push(...formatIdleProtection(result.idle));
  for (const refusal of result.refused) {
    lines.push(`Refused ${refusal.key}: ${refusal.reason}`);
  }
  lines.push(`${verb} ${plural(result.catalogs.length, "catalog")}:`);
  for (const catalog of result.catalogs) {
    const { branchChunks, branchSymbols, branchCallEdges, branchCallEdgesStale } = catalog.rows;
    lines.push(
      `  ${catalog.key}  branch_chunks=${branchChunks} branch_symbols=${branchSymbols} `
      + `branch_call_edges=${branchCallEdges} branch_call_edges_stale=${branchCallEdgesStale} `
      + `sidecars=${catalog.sidecars.length}`
      + (catalog.idle ? ` last_activity=${catalog.idle.lastActivity} idle_days=${catalog.idle.idleDays}` : ""),
    );
  }
  if (result.removed) {
    const removed = result.removed;
    lines.push(
      `Rows removed: branch_chunks=${removed.branchChunks} branch_symbols=${removed.branchSymbols} `
      + `branch_call_edges=${removed.branchCallEdges} branch_call_edges_stale=${removed.branchCallEdgesStale} `
      + `metadata=${removed.metadata} sidecars=${removed.sidecars}`,
    );
  }
  if (result.gc) {
    lines.push(
      `Orphans collected: symbols=${result.gc.symbols} call_edges=${result.gc.callEdges} `
      + `chunks=${result.gc.chunks} embeddings=${result.gc.embeddings}`,
    );
  }
  if (!result.applied && result.catalogs.length > 0) {
    lines.push(result.refused.length > 0
      ? "Nothing removed. Drop the refused keys and re-run."
      : "Dry run. Re-run with --apply to remove them.");
  }
  lines.push(`Elapsed: ${result.elapsedMs} ms`);
  return lines.join("\n");
}
