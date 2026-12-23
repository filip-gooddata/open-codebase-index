import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ParsedCodebaseIndexConfig } from "../src/config/schema.js";
import { parseConfig } from "../src/config/schema.js";
import * as gitResolution from "../src/git/branch-resolution.js";
import { BRANCH_SEED_METADATA_PREFIXES } from "../src/indexer/branch-prune.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, hashContent } from "../src/native/index.js";

const BASE_TIME = 1_700_000_000;
const CHAIN_LENGTH = 140;
const FILLER_BRANCH_COUNT = 300;

interface SeedSelector {
  findSeedAncestor(database: Database, branchCatalogKey: string, indexedCommit: string, signal?: AbortSignal): Promise<string | null>;
  hasCallEdgeRecord(branchCatalogKey: string): boolean;
}

function artifactPath(repo: string, fileName: string, branch: string): string {
  const extension = path.extname(fileName);
  return path.join(
    repo,
    ".opencode",
    "index",
    `${fileName.slice(0, fileName.length - extension.length)}.${hashContent(branch).slice(0, 16)}${extension}`,
  );
}

function branchMetadataKey(prefix: string, branch: string): string {
  return `${prefix}.${hashContent(branch).slice(0, 24)}`;
}

describe("seed ancestor selection across many indexed branches", () => {
  let tempDir: string;
  let repo: string;
  let config: ParsedCodebaseIndexConfig;
  let chain: string[];
  let clock: number;
  const openIndexers: Indexer[] = [];

  function git(args: string[]): string {
    clock += 60;
    return execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: `${clock} +0000`,
        GIT_COMMITTER_DATE: `${clock} +0000`,
      },
    }).trim();
  }

  function commitFile(relativePath: string, content: string, message: string): string {
    fs.mkdirSync(path.dirname(path.join(repo, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(repo, relativePath), content);
    git(["add", "--", relativePath]);
    git(["commit", "-q", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  }

  beforeEach(async () => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seed-ancestor-selection-")));
    repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    clock = BASE_TIME;
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);
    chain = [commitFile("src/math.ts", `export function add(left: number, right: number): number {
  return left + right;
}
`, "base")];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init?) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      return new Response(JSON.stringify({
        data: texts.map((text, index) => ({
          embedding: Array.from({ length: 8 }, (_, dimension) =>
            ((text.length + index * 11 + dimension * 17) % 101) / 101),
        })),
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });
    config = parseConfig({
      embeddingProvider: "custom",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
      indexing: { watchFiles: false, autoGc: false },
    });

    const main = new Indexer(repo, config, "opencode");
    await main.index();
    await main.close();

    // One fast-import builds the linear history; each commit is a minute after its parent.
    const stream = Array.from({ length: CHAIN_LENGTH - 1 }, (_, offset) => {
      const message = `step ${offset + 1}`;
      clock += 60;
      return `commit refs/heads/main\ncommitter Test User <test@example.com> ${clock} +0000\n`
        + `data ${message.length}\n${message}\n${offset === 0 ? `from ${chain[0]}\n` : ""}\n`;
    }).join("");
    execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: repo, input: stream });
    chain = git(["rev-list", "--reverse", "main"]).split("\n");
    expect(chain).toHaveLength(CHAIN_LENGTH);
  }, 60_000);

  afterEach(async () => {
    for (const indexer of openIndexers.splice(0)) await indexer.close();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /** Registers `branch` as a complete index of `commit` by reusing main's catalog, metadata, and sidecars. */
  function addIndexedBranch(database: Database, branch: string, commit: string): void {
    database.addChunksToBranchBatch(branch, database.getBranchChunkIds("main"));
    database.addSymbolsToBranchBatch(branch, database.getBranchSymbolIds("main"));
    for (const prefix of BRANCH_SEED_METADATA_PREFIXES) {
      const value = database.getMetadata(branchMetadataKey(prefix, "main"));
      if (value !== null) database.setMetadata(branchMetadataKey(prefix, branch), value);
    }
    database.setMetadata(branchMetadataKey("index.branchCommit", branch), commit);
    for (const sidecar of ["file-hashes.json", "file-dependencies.json"]) {
      fs.copyFileSync(artifactPath(repo, sidecar, "main"), artifactPath(repo, sidecar, branch));
    }
  }

  function withStore(populate: (database: Database) => void): void {
    const database = new Database(path.join(repo, ".opencode", "index", "codebase.db"));
    try {
      populate(database);
    } finally {
      database.close();
    }
  }

  /** Alphabetically early branches that all sit at the far end of the chain. */
  function addFarFillers(database: Database): void {
    for (let index = 0; index < FILLER_BRANCH_COUNT; index += 1) {
      addIndexedBranch(database, `a${String(index).padStart(3, "0")}`, chain[0]);
    }
  }

  async function select(target: string, signal?: AbortSignal): Promise<string | null> {
    const indexer = new Indexer(repo, config, "opencode");
    openIndexers.push(indexer);
    await indexer.getStatus();
    const database = (indexer as unknown as { database: Database }).database;
    return (indexer as unknown as SeedSelector).findSeedAncestor(database, "target", target, signal);
  }

  function head(): string {
    return chain[chain.length - 1];
  }

  /** Imports empty commits onto `ref`, starting from `from`, and returns them oldest first. */
  function importCommits(ref: string, from: string, times: number[], merge?: string): string[] {
    const stream = times.map((time, offset) => `commit refs/heads/${ref}\nmark :${offset + 1}\n`
      + `committer Test User <test@example.com> ${time} +0000\ndata ${String(offset).length}\n${offset}\n`
      + (offset === 0 ? `from ${from}\n${merge ? `merge ${merge}\n` : ""}` : `from :${offset}\n`) + "\n").join("");
    execFileSync("git", ["fast-import", "--quiet", "--force"], { cwd: repo, input: stream });
    return git(["rev-list", "--reverse", "--first-parent", `${from}..${ref}`]).split("\n");
  }

  function headTime(): number {
    return Number(git(["show", "-s", "--format=%ct", head()]));
  }

  function distance(from: string, to: string): number {
    const [left, right] = git(["rev-list", "--left-right", "--count", `${from}...${to}`]).split(/\s+/u).map(Number);
    return left + right;
  }

  it("prefers an exact HEAD match listed after hundreds of other branches without reading their catalogs", async () => {
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-exact", head());
    });
    const catalogReads = vi.spyOn(Indexer.prototype as unknown as SeedSelector, "hasCallEdgeRecord");

    expect(await select(head())).toBe("zz-exact");
    expect(catalogReads.mock.calls.map(([branch]) => branch)).toEqual(["zz-exact"]);
  });

  it("indexes a new branch from an exact HEAD match listed after hundreds of other branches", async () => {
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-exact", head());
    });
    git(["checkout", "-q", "-b", "target"]);

    const indexer = new Indexer(repo, config, "opencode");
    openIndexers.push(indexer);
    const stats = await indexer.index();

    expect(stats.seededFrom).toBe("zz-exact");
  });

  it("picks the closest non-exact branch listed after hundreds of farther branches", async () => {
    withStore((database) => {
      addFarFillers(database);
      // Many distinct commits, each farther than the closest candidate.
      for (let index = 1; index <= 100; index += 1) addIndexedBranch(database, `b${String(index).padStart(3, "0")}`, chain[index]);
      addIndexedBranch(database, "zz-near", chain[CHAIN_LENGTH - 3]);
    });
    const catalogReads = vi.spyOn(Indexer.prototype as unknown as SeedSelector, "hasCallEdgeRecord");

    expect(await select(head())).toBe("zz-near");
    // Graph distances order the candidates, so only the winner's sidecars are read.
    expect(catalogReads.mock.calls.map(([branch]) => branch)).toEqual(["zz-near"]);
  });

  it("picks a closer diverged sibling over a farther ancestor", async () => {
    git(["checkout", "-q", "-b", "sibling", chain[CHAIN_LENGTH - 2]]);
    const sibling = commitFile("sibling.txt", "sibling\n", "sibling");
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-ancestor", chain[CHAIN_LENGTH - 10]);
      addIndexedBranch(database, "zz-sibling", sibling);
    });

    expect(await select(head())).toBe("zz-sibling");
  });

  it("skips closer candidates that are not safe to seed from", async () => {
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-1-exact-no-edge-record", head());
      addIndexedBranch(database, "zz-2-exact-failed-batches", head());
      addIndexedBranch(database, "zz-3-exact-stale-version", head());
      addIndexedBranch(database, "zz-4-exact-namespaced", head());
      addIndexedBranch(database, "zz-5-near-no-hash-cache", chain[CHAIN_LENGTH - 2]);
      addIndexedBranch(database, "zz-6-near", chain[CHAIN_LENGTH - 3]);
      database.setMetadata(branchMetadataKey("index.callGraphResolutionVersion", "zz-3-exact-stale-version"), "0");
    });
    const dependencyGraph = artifactPath(repo, "file-dependencies.json", "zz-1-exact-no-edge-record");
    const graph = JSON.parse(fs.readFileSync(dependencyGraph, "utf-8")) as Record<string, unknown>;
    delete graph.edgeFingerprints;
    fs.writeFileSync(dependencyGraph, JSON.stringify(graph));
    fs.writeFileSync(artifactPath(repo, "failed-batches.json", "zz-2-exact-failed-batches"), "[{\"pending\":true}]");
    fs.rmSync(artifactPath(repo, "file-hashes.json", "zz-5-near-no-hash-cache"));
    const branchChunkIds = Database.prototype.getBranchChunkIds;
    vi.spyOn(Database.prototype, "getBranchChunkIds").mockImplementation(function (this: Database, branch: string) {
      const ids = branchChunkIds.call(this, branch);
      return branch === "zz-4-exact-namespaced" ? [...ids, `chunk_x_${hashContent(branch).slice(0, 16)}`] : ids;
    });

    expect(await select(head())).toBe("zz-6-near");
  });

  it("breaks distance ties by branch name", async () => {
    const target = chain[CHAIN_LENGTH - 2];
    git(["checkout", "-q", "-b", "sibling", chain[CHAIN_LENGTH - 3]]);
    // One commit ahead of the target's parent, so two commits from the target.
    const sibling = commitFile("sibling.txt", "sibling\n", "sibling");
    git(["checkout", "-q", "main"]);
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-tie-b", chain[CHAIN_LENGTH - 4]);
      addIndexedBranch(database, "zz-tie-c", sibling);
      addIndexedBranch(database, "zz-tie-d", chain[CHAIN_LENGTH - 4]);
    });
    expect(await select(target)).toBe("zz-tie-b");

    withStore((database) => addIndexedBranch(database, "zz-tie-a", sibling));
    expect(await select(target)).toBe("zz-tie-a");
  });

  it("skips candidates whose commit is not in the repository", async () => {
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-1-missing", "0123456789abcdef0123456789abcdef01234567");
      addIndexedBranch(database, "zz-2-near", chain[CHAIN_LENGTH - 4]);
    });

    expect(await select(head())).toBe("zz-2-near");
  });

  it.each(["history", "fallback"])("keeps the %s lookup local in a partial clone", async (mode) => {
    const remote = path.join(tempDir, "origin.git");
    git(["clone", "--bare", "--quiet", "--no-local", repo, remote]);
    git(["-C", remote, "config", "uploadpack.allowFilter", "true"]);
    const missing = git(["-C", remote, "-c", "user.name=Test", "-c", "user.email=test@example.com",
      "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote only"]);
    git(["-C", remote, "update-ref", "refs/heads/archived", missing]);
    const localCommits = (): string => git(["rev-list", "--no-walk", "--ignore-missing", missing]);
    expect(localCommits()).toBe("");
    git(["remote", "add", "origin", remote]);
    git(["config", "core.repositoryFormatVersion", "1"]);
    git(["config", "extensions.partialClone", "origin"]);
    git(["config", "remote.origin.promisor", "true"]);
    git(["config", "remote.origin.partialCloneFilter", "blob:none"]);
    withStore((database) => {
      addIndexedBranch(database, "archived", missing);
      addIndexedBranch(database, "near", chain[CHAIN_LENGTH - 2]);
    });

    if (mode === "fallback") {
      const original = gitResolution.runGit;
      vi.spyOn(gitResolution, "runGit").mockImplementation(async (root, args, options) => {
        if (args.includes("--date-order") || args.includes("--no-walk")) throw new Error("listing failed");
        return original(root, args, options);
      });
    }
    const donor = await select(head());
    // Disable lazy fetching for the assertion itself, even on older Git.
    git(["config", "--unset", "extensions.partialClone"]);
    git(["remote", "remove", "origin"]);
    expect(localCommits()).toBe("");
    expect(donor).toBe("near");
  });

  it("still compares local donors when both the history and time listings fail", async () => {
    withStore((database) => addIndexedBranch(database, "near", chain[CHAIN_LENGTH - 2]));
    const original = gitResolution.runGit;
    const calls = vi.spyOn(gitResolution, "runGit").mockImplementation(async (root, args, options) => {
      if (args.includes("--date-order") || args.includes("--no-walk")) throw new Error("listing failed");
      return original(root, args, options);
    });

    expect(await select(head())).toBe("near");
    for (const flag of ["--date-order", "--no-walk", "--left-right"]) {
      expect(calls.mock.calls.some(([, args]) => args.includes(flag))).toBe(true);
    }
  });

  it("uses one history listing for more than 256 distinct commits", async () => {
    const extra = importCommits("more", head(), Array.from({ length: 270 }, (_, i) => BASE_TIME + i));
    withStore((database) => {
      extra.forEach((commit, i) => addIndexedBranch(database, `branch-${i}`, commit));
    });
    const calls = vi.spyOn(gitResolution, "runGit");
    expect(await select(extra[extra.length - 1])).toBe("branch-269");
    expect(calls.mock.calls.filter(([, args]) => args[0] === "rev-list")).toHaveLength(0);
    expect(await select(head())).toBe("branch-0");
    expect(calls.mock.calls.filter(([, args]) => args.includes("--date-order"))).toHaveLength(1);
    expect(calls.mock.calls.some(([, args]) => args.includes("--no-walk"))).toBe(false);
  });

  it("limits exact count probes when the history listing fails", async () => {
    withStore((database) => {
      chain.slice(1, 50).forEach((commit, i) => addIndexedBranch(database, `branch-${i}`, commit));
    });
    const original = gitResolution.runGit;
    const calls = vi.spyOn(gitResolution, "runGit").mockImplementation(async (root, args, options) => {
      if (args.includes("--date-order")) throw new Error("history unavailable");
      return original(root, args, options);
    });
    expect(await select(head())).toBe("branch-48");
    expect(calls.mock.calls.filter(([, args]) => args.includes("--left-right"))).toHaveLength(32);
  });

  it("bounds catalog reads when all exact matches lack edge records", async () => {
    withStore((database) => {
      for (let i = 0; i < 140; i += 1) addIndexedBranch(database, `partial-${i}`, head());
    });
    const check = vi.spyOn(Indexer.prototype as unknown as SeedSelector, "hasCallEdgeRecord").mockReturnValue(false);
    expect(await select(head())).toBeNull();
    expect(check).toHaveBeenCalledTimes(128);
  });

  it("propagates cancellation during the history listing without running a fallback", async () => {
    const controller = new AbortController();
    const original = gitResolution.runGit;
    const calls = vi.spyOn(gitResolution, "runGit").mockImplementation(async (root, args, options) => {
      if (args.includes("--date-order")) {
        controller.abort(new Error("cancel selection"));
        throw new Error("listing stopped");
      }
      return original(root, args, options);
    });
    await expect(select(head(), controller.signal)).rejects.toMatchObject({ name: "OperationCancelledError" });
    expect(calls.mock.calls.some(([, args]) => args.includes("--no-walk") || args.includes("--left-right"))).toBe(false);
  });

  it("picks the closest branch when commit times point elsewhere", async () => {
    // Forty farther commits share HEAD's commit time, and the closest one is dated years earlier.
    const time = headTime();
    const far = importCommits("far", chain[0], Array.from({ length: 40 }, () => time));
    const [near] = importCommits("near", chain[CHAIN_LENGTH - 3], [BASE_TIME - 10 * 365 * 86_400]);
    withStore((database) => {
      far.forEach((commit, index) => addIndexedBranch(database, `a-far-${String(index).padStart(2, "0")}`, commit));
      addIndexedBranch(database, "zz-near", near);
    });
    expect(distance(near, head())).toBe(3);

    expect(await select(head())).toBe("zz-near");
  });

  it("measures distance to a merge HEAD through both parents", async () => {
    const side = importCommits("side", chain[CHAIN_LENGTH - 30], [headTime() + 60, headTime() + 120, headTime() + 180]);
    const [merge] = importCommits("merged", head(), [headTime() + 240], side[2]);
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-main", head());
      addIndexedBranch(database, "zz-side", side[2]);
      addIndexedBranch(database, "zz-side-base", side[0]);
    });
    expect([distance(head(), merge), distance(side[2], merge), distance(side[0], merge)]).toEqual([4, 30, 32]);

    expect(await select(merge)).toBe("zz-main");
  });

  it("still finds donors that the bounded history walk cut off", async () => {
    // A history longer than the walk limit, then a sibling dated before all of it.
    const start = headTime();
    const long = importCommits("main", head(), Array.from({ length: 4200 }, (_, index) => start + 60 * (index + 1)));
    const target = long[long.length - 1];
    const [stale] = importCommits("stale", chain[5], [BASE_TIME - 86_400]);
    withStore((database) => {
      addIndexedBranch(database, "a-stale-sibling", stale);
      addIndexedBranch(database, "b-old-ancestor", chain[0]);
    });
    expect(distance(stale, target)).toBeLessThan(distance(chain[0], target));
    expect(await select(target)).toBe("a-stale-sibling");

    withStore((database) => addIndexedBranch(database, "c-listed", long[long.length - 200]));
    expect(await select(target)).toBe("c-listed");
  });

  it("stops when the operation is aborted", async () => {
    withStore((database) => {
      addFarFillers(database);
      addIndexedBranch(database, "zz-near", chain[CHAIN_LENGTH - 3]);
    });
    const controller = new AbortController();
    controller.abort(new Error("stop"));

    await expect(select(head(), controller.signal)).rejects.toThrow();
  });
});
