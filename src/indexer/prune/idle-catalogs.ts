import type { WorktreeCatalog } from "../../git/worktree-catalogs.js";

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";

import { readPrimaryCheckout } from "../../config/repository-route.js";
import { getBaseBranch, getBranchOrDefault, resolveGitDir } from "../../git/index.js";
import { resolveRepositoryLayout, type RepositoryLayout } from "../../git/layout.js";
import { listWorktreeCatalogs } from "../../git/worktree-catalogs.js";
import { readBackgroundWorkerActivity } from "../../utils/background-worker.js";
import { readSessionActivity } from "../../utils/session-activity.js";
import { canonicalizePathForComparison } from "../../utils/canonical-path.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Files Git writes in a worktree's admin directory on checkout, commit, add and status. */
const GIT_ACTIVITY_FILES = ["HEAD", "index", path.join("logs", "HEAD")] as const;

export interface IdleCatalog {
  lastActivityMs: number;
  worktrees: string[];
}

export interface ProtectedCatalog {
  reason: string;
  /** Null when it was not needed or could not be determined. */
  lastActivityMs: number | null;
}

/** Which catalogs an idle prune must keep and which checked-out ones it may take. Keys in neither have no worktree. */
export interface IdleCatalogSurvey {
  protectedKeys: ReadonlyMap<string, ProtectedCatalog>;
  idle: ReadonlyMap<string, IdleCatalog>;
}

export interface IdleCatalogSurveyInput {
  projectRoot: string;
  indexPath: string;
  /** Where sessions keep leases and activity notes; differs from indexPath in structural mode. */
  sessionIndexPath: string;
  /**
   * Whether every session of this checkout takes a background-worker lease. Decides only
   * when none ever noted its activity, which 0.38.2-gd.19 and earlier do not do.
   */
  sessionsTakeLease: (checkoutPath: string) => boolean;
  /** Worktrees whose last activity is at or before this time are idle. */
  cutoffMs: number;
  keyFor: (identity: string) => string;
  /** Sidecar file names of a catalog; the first is written by every complete index run. */
  sidecarNames: (key: string) => readonly string[];
  /** Last activity an interrupted idle prune recorded before it removed a catalog's sidecars. */
  recordedActivity: ReadonlyMap<string, number>;
  signal?: AbortSignal;
}

export function idleDaysSince(lastActivityMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - lastActivityMs) / DAY_MS));
}

export function idleCutoff(idleDays: number, nowMs: number): number {
  return nowMs - idleDays * DAY_MS;
}

/** Branches that are, or may be, the repository's base. Every candidate is protected rather than one guessed. */
function readBaseBranches(projectRoot: string, layout: RepositoryLayout): Set<string> {
  const branches = new Set([getBaseBranch(projectRoot)]);
  if (layout.bare) branches.add(getSymbolicBranch(path.join(layout.commonDir, "HEAD"), "refs/heads/"));
  const remotesPath = path.join(layout.commonDir, "refs", "remotes");
  if (!existsSync(remotesPath)) return branches;
  for (const remote of readdirSync(remotesPath)) {
    const headPath = path.join(remotesPath, remote, "HEAD");
    if (existsSync(headPath)) branches.add(getSymbolicBranch(headPath, `refs/remotes/${remote}/`));
  }
  return branches;
}

function getSymbolicBranch(headPath: string, prefix: string): string {
  const target = /^ref:\s*(\S+)$/.exec(readFileSync(headPath, "utf8").trim())?.[1];
  if (!target?.startsWith(prefix) || target.length === prefix.length) {
    throw new Error(`Cannot resolve the base branch from ${headPath}.`);
  }
  return target.slice(prefix.length);
}

/** Newest activity of one worktree and its catalog, or what kept it from being determined. */
function readActivity(
  worktree: WorktreeCatalog,
  key: string,
  input: IdleCatalogSurveyInput,
): { lastActivityMs: number } | { unknown: string } {
  try {
    const gitDir = resolveGitDir(worktree.path);
    if (!gitDir) return { unknown: "no readable git directory" };
    const times: number[] = [];
    for (const name of GIT_ACTIVITY_FILES) {
      const stat = statSync(path.join(gitDir, name), { throwIfNoEntry: false });
      if (!stat) return { unknown: `no ${name} in the git directory` };
      times.push(stat.mtimeMs);
    }

    const sidecars = input.sidecarNames(key)
      .map((name) => statSync(path.join(input.indexPath, name), { throwIfNoEntry: false })?.mtimeMs);
    const indexedMs = sidecars[0] ?? input.recordedActivity.get(key);
    if (indexedMs === undefined) return { unknown: "no record of its last index run" };
    times.push(indexedMs, ...sidecars.filter((time) => time !== undefined));

    const sessionTimes = [
      readBackgroundWorkerActivity(input.sessionIndexPath, worktree.path),
      readSessionActivity(input.sessionIndexPath, worktree.path),
    ].filter((time) => time !== null);
    times.push(...sessionTimes);
    const lastActivityMs = Math.max(...times);
    if (!Number.isFinite(lastActivityMs)) return { unknown: "unreadable timestamps" };
    if (sessionTimes.length === 0 && lastActivityMs <= input.cutoffMs && !input.sessionsTakeLease(worktree.path)) {
      return { unknown: "an open session leaves no trace while automatic indexing and file watching are off" };
    }
    return { lastActivityMs };
  } catch (error: unknown) {
    return { unknown: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Sorts the catalogs of registered worktrees into protected and idle ones. A
 * catalog is idle only when every worktree that maps to it is. Throws when the
 * checkouts that must never be selected cannot be named.
 */
export async function surveyIdleCatalogs(input: IdleCatalogSurveyInput): Promise<IdleCatalogSurvey> {
  const layout = resolveRepositoryLayout(input.projectRoot);
  if (!layout) throw new Error(`--idle-days needs a project that is the root of a Git checkout: ${input.projectRoot}`);
  const primaryPath = readPrimaryCheckout(layout);
  const baseBranches = readBaseBranches(input.projectRoot, layout);
  const worktrees = await listWorktreeCatalogs(input.projectRoot, { signal: input.signal });

  const protectedKeys = new Map<string, ProtectedCatalog>();
  const protect = (key: string, reason: string, lastActivityMs: number | null = null): void => {
    if (!protectedKeys.has(key)) protectedKeys.set(key, { reason, lastActivityMs });
  };
  const protectCheckout = (checkoutPath: string, reason: string): void => {
    const canonicalPath = canonicalizePathForComparison(checkoutPath);
    const listed = worktrees.filter((worktree) => canonicalizePathForComparison(worktree.path) === canonicalPath);
    if (listed.length === 0) throw new Error(`Git does not list the ${reason} ${checkoutPath} as a worktree.`);
    for (const identity of listed.flatMap((worktree) => worktree.identities)) protect(input.keyFor(identity), reason);
  };
  if (primaryPath !== null) protectCheckout(primaryPath, "primary checkout");
  for (const branch of baseBranches) protect(input.keyFor(branch), "base branch");
  protectCheckout(input.projectRoot, "current checkout");
  protect(input.keyFor(getBranchOrDefault(input.projectRoot)), "current checkout");
  protect(input.keyFor("default"), "shared default catalog");

  const worktreesByKey = new Map<string, WorktreeCatalog[]>();
  for (const worktree of worktrees) {
    for (const key of new Set(worktree.identities.map(input.keyFor))) {
      worktreesByKey.set(key, [...(worktreesByKey.get(key) ?? []), worktree]);
    }
  }

  const idle = new Map<string, IdleCatalog>();
  for (const [key, users] of worktreesByKey) {
    if (protectedKeys.has(key)) continue;
    let lastActivityMs = 0;
    for (const worktree of users) {
      if (!worktree.exists) {
        protect(key, "worktree directory is missing but still registered with Git");
        break;
      }
      const activity = readActivity(worktree, key, input);
      if ("unknown" in activity) {
        protect(key, `activity unknown, treated as active: ${activity.unknown}`);
        break;
      }
      lastActivityMs = Math.max(lastActivityMs, activity.lastActivityMs);
    }
    if (protectedKeys.has(key)) continue;
    if (lastActivityMs > input.cutoffMs) protect(key, "active worktree", lastActivityMs);
    else idle.set(key, { lastActivityMs, worktrees: users.map((worktree) => worktree.path) });
  }
  return { protectedKeys, idle };
}
