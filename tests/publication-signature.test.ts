import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseConfig } from "../src/config/schema.js";
import { Indexer } from "../src/indexer/index.js";

const structuralConfig = () => parseConfig({
  indexing: { mode: "structural", autoIndex: false, watchFiles: false, autoGc: false, requireProjectMarker: false },
  include: ["src/**/*.ts"],
  exclude: [],
  search: { minScore: 0 },
});

describe("Indexer.getPublicationSignature", () => {
  let root: string;
  let indexPath: string;
  const indexers: Indexer[] = [];
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const sourcePath = (): string => path.join(root, "src", "gate.ts");
  const open = (): Indexer => {
    const indexer = new Indexer(root, structuralConfig(), "codex", { indexPath });
    indexers.push(indexer);
    return indexer;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ocbi-publication-signature-"));
    indexPath = path.join(root, "isolated-index");
    git("init", "-q", "-b", "main");
    git("config", "user.email", "signature@example.com");
    git("config", "user.name", "Signature Test");
    git("config", "gc.auto", "0");
    git("config", "maintenance.auto", "false");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(sourcePath(), "export function signalGate() {\n  return 'original';\n}\n");
    git("add", "src");
    git("commit", "-q", "-m", "fixture");
  });

  afterEach(async () => {
    for (const indexer of indexers.splice(0)) await indexer.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ignores source edits and freshness checks but changes when another indexer publishes", async () => {
    const writer = open();
    await writer.index();
    const reader = open();
    expect(await reader.getIndexFreshness()).toMatchObject({ current: true, reason: "current" });
    const published = reader.getPublicationSignature();

    fs.writeFileSync(sourcePath(), "export function signalGate() {\n  return 'edited';\n}\n");
    expect(reader.getPublicationSignature()).toBe(published);
    // A full check of the stale index must not disturb the signature it is compared against.
    expect(await reader.getIndexFreshness()).toMatchObject({ current: false, reason: "files-changed" });
    expect(await reader.getIndexFreshness()).toMatchObject({ current: false, reason: "files-changed" });
    expect(reader.getPublicationSignature()).toBe(published);

    await writer.index();
    expect(reader.getPublicationSignature()).not.toBe(published);
    expect(await reader.getIndexFreshness()).toMatchObject({ current: true, reason: "current" });
  });

  it("changes when the checkout moves to another branch", async () => {
    const writer = open();
    await writer.index();
    const reader = open();
    await reader.getIndexFreshness();
    const before = reader.getPublicationSignature();

    git("checkout", "-q", "-b", "topic");
    expect(reader.getPublicationSignature()).not.toBe(before);
  });

  it("does not mistake the first reader's empty SQLite log for a publication", async () => {
    const writer = open();
    await writer.index();
    await writer.close();
    indexers.pop();
    const reader = open();
    const before = reader.getPublicationSignature();
    expect(await reader.getIndexFreshness()).toMatchObject({ current: true });
    expect(reader.getPublicationSignature()).toBe(before);
  });

  it("distinguishes writes to the SQLite log from opening or removing an empty log", () => {
    const reader = open();
    const wal = path.join(indexPath, "structural", "codebase.db-wal");
    fs.mkdirSync(path.dirname(wal), { recursive: true });
    const before = reader.getPublicationSignature();
    fs.writeFileSync(wal, "");
    expect(reader.getPublicationSignature()).toBe(before);
    fs.appendFileSync(wal, "frame");
    const published = reader.getPublicationSignature();
    expect(published).not.toBe(before);
    fs.appendFileSync(wal, "another frame");
    expect(reader.getPublicationSignature()).not.toBe(published);
    fs.truncateSync(wal);
    expect(reader.getPublicationSignature()).toBe(before);
    fs.unlinkSync(wal);
    expect(reader.getPublicationSignature()).toBe(before);
  });

  it("is stable before any index exists", () => {
    const reader = open();
    expect(reader.getPublicationSignature()).toBe(reader.getPublicationSignature());
  });
});
