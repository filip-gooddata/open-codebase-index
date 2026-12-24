import type { HostMode } from "../config/host.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

import { resolveProjectIndexPath } from "../config/paths.js";
import { canonicalizePath } from "./background-worker.js";

const DIRECTORY_NAME = "session-activity";
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const MIN_WRITE_INTERVAL_MS = 60 * 1000;

interface Session {
  projectRoot: string;
  scope: "project" | "global";
  host: HostMode;
}

const openSessions = new Map<string, Session>();
const lastWrites = new Map<string, number>();
const reportedFailures = new Set<string>();
let refreshTimer: NodeJS.Timeout | null = null;

function stampPath(indexPath: string, projectRoot: string): string {
  const hash = createHash("sha256").update(canonicalizePath(projectRoot)).digest("hex").slice(0, 32);
  return path.join(canonicalizePath(indexPath), DIRECTORY_NAME, hash);
}

/**
 * Notes in the store that a session uses it from projectRoot. Unlike the
 * background-worker lease, the note does not depend on the session's settings
 * and stays when its engine sleeps. Its modification time is the activity.
 */
export function recordSessionActivity(projectRoot: string, scope: Session["scope"], host: HostMode): void {
  let target = projectRoot;
  try {
    const indexPath = resolveProjectIndexPath(projectRoot, scope, host);
    // Without a store there is no catalog to keep, and creating the directory would look like one.
    if (!existsSync(indexPath)) return;
    target = stampPath(indexPath, projectRoot);
    const now = Date.now();
    if (now - (lastWrites.get(target) ?? -Infinity) < MIN_WRITE_INTERVAL_MS && existsSync(target)) return;
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "", { mode: 0o600 });
    lastWrites.set(target, now);
  } catch (error: unknown) {
    // A store this process may not write to must still answer.
    if (reportedFailures.has(target)) return;
    reportedFailures.add(target);
    console.error("[codebase-index] Could not record session activity:", error instanceof Error ? error.message : String(error));
  }
}

/** Records activity now and keeps it fresh for as long as this process runs. */
export function trackOpenSession(projectRoot: string, scope: Session["scope"], host: HostMode): void {
  openSessions.set(`${host}::${projectRoot}`, { projectRoot, scope, host });
  recordSessionActivity(projectRoot, scope, host);
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    for (const session of openSessions.values()) recordSessionActivity(session.projectRoot, session.scope, session.host);
  }, REFRESH_INTERVAL_MS);
  refreshTimer.unref();
}

/** Last recorded session activity of projectRoot in the store, or null when none was ever recorded. */
export function readSessionActivity(indexPath: string, projectRoot: string): number | null {
  return statSync(stampPath(indexPath, projectRoot), { throwIfNoEntry: false })?.mtimeMs ?? null;
}
