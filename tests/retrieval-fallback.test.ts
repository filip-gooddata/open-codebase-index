import type { ChildProcess } from "node:child_process";
import type { ParsedCodebaseIndexConfig } from "../src/config/schema.js";
import type { SearchResult } from "../src/indexer/index.js";

import { execFileSync, fork } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMcpServer } from "../src/adapters/mcp/server.js";
import { call_graph, codebase_search, initializeTools as initializeOpenCodeTools } from "../src/adapters/opencode/tools.js";
import { registerCodebaseIndexTools } from "../src/adapters/shared/extension-core.js";
import { MAX_AUTO_INDEX_WAIT_MS, parseConfig } from "../src/config/schema.js";
import { FILE_HASH_PAIRING_INCOMPLETE, FILE_HASH_PAIRING_PREFIX } from "../src/indexer/fallback/catalog.js";
import { Indexer } from "../src/indexer/index.js";
import { Database, hashContent, hashFile } from "../src/native/index.js";
import {
  configCache,
  getIndexerForProject,
  indexerCache,
  initializeTools,
} from "../src/tools/operation-runtime.js";
import {
  findSimilarCode,
  getArchitectureContext,
  getCallGraphData,
  getCallGraphPath,
  getCodeCommunities,
  getPrImpact,
  implementationLookup,
  searchCodebase,
} from "../src/tools/operations.js";
import { resolveCodebaseContext } from "../src/tools/context.js";
import { withRetrievalFallback } from "../src/tools/retrieval-fallback.js";
import { getAutoIndexStatus, resetAutoIndexCoordinatorsForTests } from "../src/utils/auto-index.js";
import { Type } from "typebox";

const HOST = "codex" as const;

const VALIDATE = `export function validateToken(token: string): boolean {
  return token.length > 3;
}
`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function write(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe("retrieval while this checkout's index is not current", () => {
  let tempDir: string;
  let repo: string;
  let worktree: string;
  let mainCommit: string;
  let lockHolder: ChildProcess | null;

  function config(indexing: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): ParsedCodebaseIndexConfig {
    return parseConfig({
      embeddingProvider: "custom",
      scope: "project",
      customProvider: { baseUrl: "http://localhost:11434/v1", model: "mock-model", dimensions: 8 },
      search: { minScore: 0 },
      ...overrides,
      indexing: {
        autoIndex: true,
        watchFiles: false,
        autoGc: false,
        requireProjectMarker: false,
        retries: 0,
        retryDelayMs: 1,
        gitBlame: { enabled: false },
        autoIndexWaitMs: 60_000,
        autoIndexRetryDelayMs: 50,
        autoIndexMaxRetries: 10,
        fallbackAfterMs: 300,
        ...indexing,
      },
    });
  }

  function indexPath(): string {
    return path.join(repo, ".codebase-index", "index");
  }

  function sidecar(name: string, branch: string): string {
    const extension = path.extname(name);
    return path.join(indexPath(), `${path.basename(name, extension)}.${hashContent(branch).slice(0, 16)}${extension}`);
  }

  function metadataKey(prefix: string, branch: string): string {
    return `${prefix}.${hashContent(branch).slice(0, 24)}`;
  }

  function withStore<T>(use: (database: Database) => T): T {
    const database = new Database(path.join(indexPath(), "codebase.db"));
    try {
      return use(database);
    } finally {
      database.close();
    }
  }

  async function indexCheckout(root: string, overrides: Record<string, unknown> = {}): Promise<void> {
    const indexer = new Indexer(root, config({}, overrides), HOST);
    await indexer.index();
    await indexer.close();
  }

  async function holdLock(): Promise<void> {
    const child = fork(fileURLToPath(new URL("./fixtures/index-lock-holder.ts", import.meta.url)), [indexPath()], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    lockHolder = child;
    await new Promise<void>((resolve, reject) => {
      child.once("message", () => resolve());
      child.once("exit", (code) => reject(new Error(`lock holder exited with ${code}`)));
    });
  }

  async function releaseLock(): Promise<void> {
    const child = lockHolder;
    lockHolder = null;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.send("release");
    await exited;
  }

  function start(root = worktree, indexing: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): void {
    initializeTools(root, config(indexing, overrides), HOST);
  }

  function relativePaths(results: readonly SearchResult[]): string[] {
    return results.map((result) => {
      expect(result.filePath.startsWith(`${worktree}${path.sep}`), result.filePath).toBe(true);
      return path.relative(worktree, result.filePath);
    });
  }

  const lookup = (name: string) =>
    withRetrievalFallback(() => implementationLookup(worktree, HOST, name, { exactSymbol: true }));
  const callers = (name: string) =>
    withRetrievalFallback(() => getCallGraphData(worktree, HOST, { name, direction: "callers" }));

  beforeEach(async () => {
    lockHolder = null;
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "retrieval-fallback-")));
    repo = path.join(tempDir, "repo");
    worktree = path.join(tempDir, "worktree");
    fs.mkdirSync(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test User"]);
    write(repo, ".gitignore", ".codebase-index/\n");
    write(repo, "src/auth.ts", VALIDATE);
    write(repo, "src/session.ts", `import { validateToken } from "./auth.js";

export function createSession(token: string): string {
  return validateToken(token) ? "session" : "none";
}
`);
    write(repo, "src/login.ts", `import { createSession } from "./session.js";
import { validateToken } from "./auth.js";

export function loginUser(token: string): string {
  if (!validateToken(token)) return "denied";
  return createSession(token);
}
`);
    write(repo, "src/retired.ts", `export function retiredHelper(): number {
  return 7;
}
`);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "base"]);
    mainCommit = git(repo, ["rev-parse", "HEAD"]);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init?) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string[] };
      const texts = Array.isArray(body.input) ? body.input : [];
      return new Response(JSON.stringify({
        data: texts.map((text, index) => ({
          embedding: Array.from({ length: 8 }, (_, dimension) => ((text.length + index * 11 + dimension * 17) % 101) / 101),
        })),
        usage: { total_tokens: Math.max(1, texts.length * 8) },
      }), { status: 200 });
    });
    await indexCheckout(repo);
    git(repo, ["worktree", "add", "-q", "-b", "feature", worktree]);
  }, 60_000);

  afterEach(async () => {
    lockHolder?.kill("SIGKILL");
    await resetAutoIndexCoordinatorsForTests();
    for (const indexer of indexerCache.values()) await indexer.close();
    indexerCache.clear();
    configCache.clear();
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe("a new worktree with no index of its own", () => {
    it("answers from the nearest branch while another process holds the writer lock, then from its own index", async () => {
      await holdLock();
      // The refresh outlasts its configured retries because a fallback answer promised it.
      start(worktree, { autoIndexMaxRetries: 0 });

      const startedAt = Date.now();
      const { value, fallback } = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken"));

      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(relativePaths(value)).toContain("src/auth.ts");
      expect(fallback).toMatchObject({ incomplete: true, source: "donor", branch: "main", commit: mainCommit, refresh: "running", droppedFileCount: 0 });
      expect(fallback?.notice).toMatch(/^INDEX WARNING: Incomplete answer from the index of branch "main"/);
      expect(fallback?.notice).toContain(mainCommit.slice(0, 12));
      expect(withStore((database) => database.getBranchChunkIds("feature"))).toEqual([]);

      await releaseLock();
      await vi.waitFor(() => expect(getAutoIndexStatus(worktree, HOST).state).toBe("ready"), { timeout: 30_000, interval: 100 });
      // Long enough for the source check itself on a busy machine.
      start(worktree, { fallbackAfterMs: 60_000 });
      const current = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken"));
      expect(relativePaths(current.value)).toContain("src/auth.ts");
      expect(current.fallback).toBeUndefined();
    });

    it("never returns files that differ from the donor, and names them", async () => {
      write(worktree, "src/auth.ts", `// moved down\n\n${VALIDATE.replace("> 3", "> 8")}`);
      fs.rmSync(path.join(worktree, "src/retired.ts"));
      write(worktree, "src/added.ts", "export function addedHere(): number {\n  return 1;\n}\n");
      await holdLock();
      start();

      const search = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken retiredHelper addedHere"));
      expect(relativePaths(search.value).sort()).toEqual(["src/login.ts", "src/session.ts"]);
      expect(search.fallback?.droppedFiles).toEqual(["src/auth.ts", "src/retired.ts"]);
      expect(search.fallback?.notice).toContain("Files that differ here were left out: src/auth.ts, src/retired.ts.");
      expect(search.fallback?.notice).toContain("Files new in this checkout are missing too");

      const similar = await withRetrievalFallback(() => findSimilarCode(worktree, HOST, VALIDATE));
      expect(relativePaths(similar.value).sort()).toEqual(["src/login.ts", "src/session.ts"]);
      for (const name of ["validateToken", "retiredHelper", "addedHere"]) {
        const definition = await lookup(name);
        expect(definition.value, name).toEqual([]);
        expect(definition.fallback?.notice, name).toContain("does not prove there is none");
      }
    });

    it("marks call-graph answers incomplete and leaves out edges of changed files", async () => {
      write(worktree, "src/session.ts", "export function createSession(token: string): string {\n  return token;\n}\n");
      await holdLock();
      start();

      const found = await callers("validateToken");
      expect(found.value.resolution.status).toBe("resolved");
      expect(found.value.callers.map((edge) => edge.fromSymbolName)).toEqual(["loginUser"]);
      expect(found.fallback).toMatchObject({ incomplete: true, droppedFiles: ["src/session.ts"] });
      expect(found.fallback?.notice).toContain("A missing result, caller or path does not prove there is none");

      // The changed file's definition is gone, so the edge names its target without pointing at it.
      const callees = await withRetrievalFallback(() =>
        getCallGraphData(worktree, HOST, { name: "loginUser", direction: "callees" }));
      const byTarget = new Map(callees.value.callees.map((edge) => [edge.targetName, edge]));
      expect(byTarget.get("validateToken")).toMatchObject({ isResolved: true });
      expect(byTarget.get("createSession")).toMatchObject({ isResolved: false });
      expect(byTarget.get("createSession")?.toSymbolId).toBeUndefined();

      expect((await callers("createSession")).value.resolution.status).toBe("not_found");
    });

    it("does not route a call path through a changed file", async () => {
      write(repo, "src/login.ts", `import { createSession } from "./session.js";

export function loginUser(token: string): string {
  return createSession(token);
}
`);
      git(repo, ["commit", "-qam", "login only creates sessions"]);
      await indexCheckout(repo);
      git(worktree, ["reset", "-q", "--hard", "main"]);
      await holdLock();
      start();
      const trace = () => withRetrievalFallback(() => getCallGraphPath(worktree, HOST, "loginUser", "validateToken"));

      expect((await trace()).value.path.map((hop) => hop.symbolName)).toEqual(["loginUser", "createSession", "validateToken"]);
      write(worktree, "src/session.ts", "export function createSession(token: string): string {\n  return token;\n}\n");
      const cut = await trace();
      expect(cut.value).toMatchObject({ from: { status: "resolved" }, to: { status: "resolved" }, path: [] });
      expect(cut.fallback?.droppedFiles).toEqual(["src/session.ts"]);
    });

    it("lists only unchanged files in code communities, and waits when a branch is named", async () => {
      write(worktree, "src/session.ts", "export function createSession(token: string): string {\n  return token;\n}\n");
      await holdLock();
      start(worktree, { autoIndexWaitMs: 600 });

      const { value, fallback } = await withRetrievalFallback(() => getCodeCommunities(worktree, HOST, {}));
      expect(JSON.stringify(value)).toContain("validateToken");
      expect(JSON.stringify(value)).not.toContain("session.ts");
      expect(fallback?.droppedFiles).toEqual(["src/session.ts"]);

      await expect(withRetrievalFallback(() => getCodeCommunities(worktree, HOST, { branch: "main" })))
        .rejects.toThrow(/Automatic indexing/);
    });

    it("answers a composite call from one catalog with one wait", async () => {
      await holdLock();
      start();
      const opened = vi.spyOn(Indexer.prototype, "openFallbackReader");

      const { value, fallback } = await withRetrievalFallback(() => resolveCodebaseContext(worktree, HOST, {
        query: "who calls validateToken", symbol: "validateToken",
      }));

      expect(value.text).toContain("validateToken");
      expect(fallback?.source).toBe("donor");
      expect(opened).toHaveBeenCalledOnce();
    });
  });

  describe("files edited at the wrong moment", () => {
    const REPLACEMENT = "export function replacement(): boolean {\n  return false;\n}\n";

    it("does not record content parsed after an edit under the hash taken before it", async () => {
      const original = fs.readFileSync(path.join(repo, "src/retired.ts"), "utf-8");
      const changed = original.replace("return 7", "return 8");
      write(repo, "src/retired.ts", changed);
      const indexer = new Indexer(repo, config(), HOST);
      let edited = false;
      const stats = await indexer.index((progress) => {
        if (progress.phase !== "parsing" || edited) return;
        edited = true;
        write(repo, "src/retired.ts", "export function transientHelper(): number {\n  return 9;\n}\n");
      });
      await indexer.close();
      expect(edited).toBe(true);
      expect(stats.parseFailures).toEqual([expect.stringMatching(/^src\/retired\.ts: changed while it was being indexed/)]);
      write(repo, "src/retired.ts", changed);
      expect(JSON.parse(fs.readFileSync(sidecar("file-hashes.json", "main"), "utf-8"))).not.toHaveProperty("src/retired.ts");

      write(worktree, "src/retired.ts", changed);
      await holdLock();
      start();
      expect((await lookup("transientHelper")).value).toEqual([]);
      await releaseLock();

      await indexCheckout(repo);
      expect(JSON.parse(fs.readFileSync(sidecar("file-hashes.json", "main"), "utf-8")))
        .toHaveProperty(["src/retired.ts"], hashContent(changed));
    });

    it("rebuilds an answer whose earlier step used a file edited since", async () => {
      await holdLock();
      start();
      let runs = 0;
      const { value, fallback } = await withRetrievalFallback(async () => {
        runs += 1;
        const graph = await getCallGraphData(worktree, HOST, { name: "validateToken", direction: "callers" });
        write(worktree, "src/auth.ts", REPLACEMENT);
        return { graph, definitions: await implementationLookup(worktree, HOST, "validateToken", { exactSymbol: true }) };
      });
      expect(runs).toBe(2);
      expect(value.graph.resolution.status).toBe("not_found");
      expect(value.definitions).toEqual([]);
      expect(fallback?.droppedFiles).toEqual(["src/auth.ts"]);
    });

    it("rebuilds an answer when a file it named is edited after the last read", async () => {
      await holdLock();
      start();
      const { value } = await withRetrievalFallback(async () => {
        const graph = await getCallGraphData(worktree, HOST, { name: "validateToken", direction: "callers" });
        write(worktree, "src/auth.ts", REPLACEMENT);
        return graph;
      });
      expect(value.resolution.status).toBe("not_found");
    });

    it("names no edited file in an architecture answer, as text or as data", async () => {
      await holdLock();
      start();
      const visualize = Indexer.prototype.getVisualizationData;
      vi.spyOn(Indexer.prototype, "getVisualizationData").mockImplementation(async function (this: Indexer, ...args) {
        const data = await visualize.apply(this, args);
        write(worktree, "src/auth.ts", REPLACEMENT);
        return data;
      });
      const { value, fallback } = await withRetrievalFallback(() => getArchitectureContext(worktree, HOST, {}));
      expect(fallback?.droppedFiles).toEqual(["src/auth.ts"]);
      expect(JSON.stringify(value)).toContain("src/session.ts");
      expect(JSON.stringify(value)).not.toMatch(/auth\.ts/);
    });

    it("gives up with a reason when files it uses change on every attempt", async () => {
      await holdLock();
      start();
      const files = ["src/auth.ts", "src/session.ts", "src/login.ts"];
      await expect(withRetrievalFallback(async () => {
        const graph = await getCallGraphData(worktree, HOST, { name: "loginUser", direction: "callers" });
        for (const file of files) await implementationLookup(worktree, HOST, path.basename(file, ".ts"), { exactSymbol: true });
        await searchCodebase(worktree, HOST, "validateToken createSession loginUser");
        write(worktree, files.shift()!, REPLACEMENT);
        return graph;
      })).rejects.toThrow(/kept changing/);
    });

    it("drops a file edited just before a search reads its source", async () => {
      await holdLock();
      start();
      const readFile = fs.promises.readFile.bind(fs.promises);
      const target = path.join(worktree, "src/auth.ts");
      vi.spyOn(fs.promises, "readFile").mockImplementation((async (...args: Parameters<typeof readFile>) => {
        if (args[0] === target) write(worktree, "src/auth.ts", REPLACEMENT);
        return readFile(...args);
      }) as typeof readFile);

      const { value, fallback } = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken"));
      expect(fs.readFileSync(target, "utf-8")).toBe(REPLACEMENT);
      expect(relativePaths(value)).not.toContain("src/auth.ts");
      expect(value.length).toBeGreaterThan(0);
      expect(fallback?.droppedFiles).toEqual(["src/auth.ts"]);
    });
  });

  describe("a worktree whose catalog an idle prune removed", () => {
    async function pruneIdleWorktree(): Promise<void> {
      const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      for (const file of [
        ...["HEAD", "index", "logs/HEAD"].map((name) => path.join(gitDir, name)),
        ...["file-hashes.json", "file-dependencies.json", "failed-batches.json"].map((name) => sidecar(name, "feature")).filter((file) => fs.existsSync(file)),
      ]) fs.utimesSync(file, old, old);
      const pruner = new Indexer(repo, config(), HOST);
      try {
        const result = await pruner.pruneBranchCatalogs({ idleDays: 30, apply: true });
        expect(result.catalogs.map(({ key }) => key)).toEqual(["feature"]);
      } finally {
        await pruner.close();
      }
      expect(withStore((database) => database.getBranchChunkIds("feature"))).toEqual([]);
    }

    it("answers from the donor while the writer is busy, then seeds itself again", async () => {
      await indexCheckout(worktree);
      await pruneIdleWorktree();
      await holdLock();
      start();
      const { value, fallback } = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken"));
      expect(relativePaths(value)).toContain("src/auth.ts");
      expect(fallback).toMatchObject({ source: "donor", branch: "main" });

      await releaseLock();
      await vi.waitFor(() => expect(getAutoIndexStatus(worktree, HOST).state).toBe("ready"), { timeout: 30_000, interval: 100 });
      expect(withStore((database) => database.getBranchChunkIds("feature").sort()))
        .toEqual(withStore((database) => database.getBranchChunkIds("main").sort()));
    });

    it("seeds again for an indexer that had the pruned catalog loaded", async () => {
      const indexer = new Indexer(worktree, config(), HOST);
      try {
        await indexer.index();
        await pruneIdleWorktree();
        await expect(indexer.index()).resolves.toMatchObject({ seededFrom: "main" });
        expect((await indexer.search("validateToken")).map((result) => path.basename(result.filePath))).toContain("auth.ts");
      } finally {
        await indexer.close();
      }
    });
  });

  describe("a worktree whose own index is stale", () => {
    beforeEach(async () => {
      await indexCheckout(worktree);
    }, 60_000);

    it("answers from its own last complete index without the edited file", async () => {
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      await holdLock();
      start();

      const { value, fallback } = await withRetrievalFallback(() => searchCodebase(worktree, HOST, "validateToken"));
      expect(relativePaths(value).sort()).not.toContain("src/auth.ts");
      expect(relativePaths(value)).toContain("src/login.ts");
      expect(fallback).toMatchObject({ source: "own", branch: "feature", droppedFiles: ["src/auth.ts"] });
      expect(fallback?.notice).toContain("this branch's last complete index");
    });

    it("answers without a notice when the refresh finishes within fallbackAfterMs", async () => {
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      start(worktree, { fallbackAfterMs: 60_000 });

      const { value, fallback } = await lookup("validateToken");
      expect(fallback).toBeUndefined();
      expect(relativePaths(value)).toEqual(["src/auth.ts"]);
      expect(value[0].content).toContain("> 8");
    });

    it("keeps waiting when the caller cannot show the notice", async () => {
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      await holdLock();
      start(worktree, { autoIndexWaitMs: 900 });

      const startedAt = Date.now();
      await expect(searchCodebase(worktree, HOST, "validateToken")).rejects.toThrow(/Automatic indexing is/);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(850);
    });

    it("keeps waiting for a current index in pr_impact", async () => {
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      await holdLock();
      start(worktree, { autoIndexWaitMs: 900 });
      const opened = vi.spyOn(Indexer.prototype, "openFallbackReader");

      await expect(withRetrievalFallback(() => getPrImpact(worktree, HOST, { branch: "feature" })))
        .rejects.toThrow(/Automatic indexing is/);
      expect(opened).not.toHaveBeenCalled();
    });

    it("still fails at once for failed batches, another embedding model and a pending migration", async () => {
      await holdLock();
      fs.writeFileSync(sidecar("failed-batches.json", "feature"), `${JSON.stringify([{
        chunks: [{ id: "chunk_x", text: "x", texts: ["x"], content: "x", contentHash: "x", metadata: { filePath: "src/auth.ts" } }],
        error: "boom",
        attemptCount: 1,
        lastAttempt: new Date(0).toISOString(),
      }])}\n`);
      start();
      await expect(lookup("validateToken")).rejects.toThrow(/failed embedding batches/);
      fs.rmSync(sidecar("failed-batches.json", "feature"));

      start(worktree, {}, { customProvider: { baseUrl: "http://localhost:11434/v1", model: "other-model", dimensions: 16 } });
      await expect(lookup("validateToken")).rejects.toThrow(/incompatible/);

      withStore((database) => database.setMetadata(metadataKey("index.symbolExtractorVersion", "feature"), "0"));
      start();
      await expect(lookup("validateToken")).rejects.toThrow(/storage migration/);
      // With an edit as well the check stops at the edit, and the migration still rules a fallback out.
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      await expect(getIndexerForProject(worktree, HOST).openFallbackReader()).resolves.toBeNull();
    });

    it("still fails at once for a broken vector index", async () => {
      write(worktree, "src/auth.ts", VALIDATE.replace("> 3", "> 8"));
      const vectors = fs.readdirSync(indexPath(), { recursive: true, encoding: "utf8" })
        .map((name) => path.join(indexPath(), name))
        .filter((name) => /(^|\/)vectors(\.[^/]*)?$/.test(name) || /vectors[^/]*\/[^/]+$/.test(name))
        .filter((name) => fs.statSync(name).isFile() && !name.endsWith(".json"));
      expect(vectors.length).toBeGreaterThan(0);
      for (const name of vectors) fs.truncateSync(name, Math.max(0, fs.statSync(name).size - 3));
      await holdLock();
      start();

      await expect(lookup("validateToken")).rejects.toMatchObject({ name: "IndexIntegrityError" });
    });
  });

  describe("timing", () => {
    it("falls back at once with fallbackAfterMs 0, even while the first check hangs", async () => {
      await holdLock();
      start(worktree, { fallbackAfterMs: 0 });
      vi.spyOn(Indexer.prototype, "getIndexFreshness").mockImplementation(() => new Promise(() => undefined));

      const { fallback } = await lookup("validateToken");
      expect(fallback?.source).toBe("donor");
    });

    it("bounds a slow source scan, shares it between calls and refreshes once it ends", async () => {
      start();
      let finishScan: () => void = () => undefined;
      const scanning = new Promise<void>((resolve) => { finishScan = resolve; });
      const scan = Indexer.prototype.getIndexFreshness;
      const scans = vi.spyOn(Indexer.prototype, "getIndexFreshness").mockImplementationOnce(async function (this: Indexer, options) {
        await scanning;
        return scan.call(this, options);
      });

      const startedAt = Date.now();
      const answers = [...await Promise.all([lookup("validateToken"), callers("validateToken")]), await lookup("createSession")];
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(answers.map((answer) => answer.fallback?.source)).toEqual(["donor", "donor", "donor"]);
      expect(scans).toHaveBeenCalledOnce();
      expect(getAutoIndexStatus(worktree, HOST).state).toBe("idle");

      finishScan();
      await vi.waitFor(() => expect(getAutoIndexStatus(worktree, HOST).state).toBe("ready"), { timeout: 30_000, interval: 100 });
      await vi.waitFor(async () => expect((await lookup("validateToken")).fallback).toBeUndefined(), { timeout: 30_000, interval: 100 });
    });

    it("keeps today's wait and message when no catalog can serve", async () => {
      withStore((database) => database.deleteMetadata(metadataKey("index.branchCommit", "main")));
      await holdLock();
      start(worktree, { autoIndexWaitMs: 1500 });

      const startedAt = Date.now();
      await expect(lookup("validateToken")).rejects.toThrow(/Automatic indexing is .*Retry shortly or call index_status/);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1450);
    });

    it("says so when the refresh failed instead of promising one", async () => {
      start(worktree, { fallbackAfterMs: 20_000 });
      vi.spyOn(Indexer.prototype, "index").mockRejectedValue(new Error("provider is down"));

      const { fallback } = await lookup("validateToken");
      expect(fallback).toMatchObject({ refresh: "failed" });
      expect(fallback?.notice).toContain("The last index refresh failed");
      expect(fallback?.notice).toContain("run index_codebase");
    });

    it("defaults to 15 seconds and clamps like autoIndexWaitMs", () => {
      const parsed = (fallbackAfterMs?: unknown) => parseConfig({ indexing: { fallbackAfterMs } }).indexing.fallbackAfterMs;
      expect(parsed()).toBe(15_000);
      expect(parsed("1")).toBe(15_000);
      expect(parsed(0)).toBe(0);
      expect(parsed(-5)).toBe(0);
      expect(parsed(1500.9)).toBe(1500);
      expect(parsed(3_600_000)).toBe(MAX_AUTO_INDEX_WAIT_MS);
    });
  });

  describe("one consistent snapshot", () => {
    function worktreeIndexer(): Indexer {
      start();
      return getIndexerForProject(worktree, HOST);
    }

    it("goes on reading a donor that is pruned meanwhile, and does not pick it again", async () => {
      const indexer = worktreeIndexer();
      const reader = await indexer.openFallbackReader();
      withStore((database) => {
        database.clearBranch("main");
        database.clearBranchSymbols("main");
        database.deleteMetadata(metadataKey("index.branchCommit", "main"));
      });
      for (const name of ["file-hashes.json", "file-dependencies.json"]) fs.rmSync(sidecar(name, "main"));

      try {
        const results = await reader!.indexer.search("validateToken");
        expect(relativePaths(results)).toContain("src/auth.ts");
        expect((await reader!.indexer.getCallGraphSymbols()).map((symbol) => symbol.name)).toContain("loginUser");
      } finally {
        reader?.close();
      }
      await expect(indexer.openFallbackReader()).resolves.toBeNull();
    });

    it("does not serve rows committed for a different hash sidecar or by an unfinished run", async () => {
      const indexer = worktreeIndexer();
      const key = metadataKey(FILE_HASH_PAIRING_PREFIX, "main");
      const paired = withStore((database) => database.getMetadata(key));
      expect(paired).toBe(hashContent(fs.readFileSync(sidecar("file-hashes.json", "main"), "utf8")));

      for (const value of ["another-sidecar", FILE_HASH_PAIRING_INCOMPLETE]) {
        withStore((database) => database.setMetadata(key, value));
        await expect(indexer.openFallbackReader(), value).resolves.toBeNull();
      }
      withStore((database) => database.setMetadata(key, paired!));
      const reader = await indexer.openFallbackReader();
      expect(reader?.catalog.branch).toBe("main");
      reader?.close();
    });

    it("checks symbols against the recorded hash in an index written before the pairing was recorded", async () => {
      // Enough other symbols to fill the sample that decides whether a catalog is usable at all.
      write(repo, "src/many.ts", Array.from({ length: 70 }, (_, index) =>
        `export function many${index}(value: number): number {\n  return value + ${index};\n}\n`).join("\n"));
      git(repo, ["add", "."]);
      git(repo, ["commit", "-q", "-m", "many"]);
      await indexCheckout(repo);
      git(worktree, ["reset", "-q", "--hard", "main"]);
      const indexer = worktreeIndexer();
      const changed = VALIDATE.replace("> 3", "> 8");
      write(worktree, "src/auth.ts", changed);
      // Rows of the old content under the new content's hash: a run interrupted between its two writes.
      const hashesPath = sidecar("file-hashes.json", "main");
      const hashes = JSON.parse(fs.readFileSync(hashesPath, "utf8")) as Record<string, string>;
      hashes["src/auth.ts"] = hashFile(path.join(worktree, "src/auth.ts"));
      const serialized = JSON.stringify(Object.fromEntries(
        Object.entries(hashes).sort(([left], [right]) => Number(left === "src/auth.ts") - Number(right === "src/auth.ts")),
      ));
      fs.writeFileSync(hashesPath, serialized);
      const graphPath = sidecar("file-dependencies.json", "main");
      const graph = JSON.parse(fs.readFileSync(graphPath, "utf8")) as Record<string, unknown>;
      fs.writeFileSync(graphPath, JSON.stringify({ ...graph, hashCacheFingerprint: hashContent(serialized) }));
      withStore((database) => database.deleteMetadata(metadataKey(FILE_HASH_PAIRING_PREFIX, "main")));

      const reader = await indexer.openFallbackReader();
      try {
        expect(reader?.catalog.branch).toBe("main");
        expect(reader?.indexer.servesFile(path.join(worktree, "src/auth.ts"))).toBe(false);
        expect(reader?.indexer.servesFile(path.join(worktree, "src/login.ts"))).toBe(true);
      } finally {
        reader?.close();
      }
    });

    it("leaves out files this checkout's configuration excludes", async () => {
      initializeTools(worktree, config({}, { exclude: ["src/retired.ts"] }), HOST);
      const reader = await getIndexerForProject(worktree, HOST).openFallbackReader();
      try {
        expect(relativePaths(await reader!.indexer.search("retiredHelper"))).not.toContain("src/retired.ts");
        expect(reader?.droppedFiles()).toEqual([]);
      } finally {
        reader?.close();
      }
    });

    it("checks knowledge-base files too, and serves only those configured here", async () => {
      const knowledgeBase = path.join(tempDir, "notes");
      write(knowledgeBase, "guide.ts", "export function guideEntry(): string {\n  return \"guide\";\n}\n");
      const guide = path.join(knowledgeBase, "guide.ts");
      await indexCheckout(repo, { knowledgeBases: [knowledgeBase] });
      const guideResults = async (overrides: Record<string, unknown>): Promise<{ found: boolean; dropped?: string[] }> => {
        initializeTools(worktree, config({}, overrides), HOST);
        const reader = await getIndexerForProject(worktree, HOST).openFallbackReader();
        try {
          const results = await reader!.indexer.search("guideEntry");
          return { found: results.some((result) => result.filePath === guide), dropped: reader?.droppedFiles() };
        } finally {
          reader?.close();
        }
      };

      expect(await guideResults({ knowledgeBases: [knowledgeBase] })).toEqual({ found: true, dropped: [] });
      expect(await guideResults({})).toEqual({ found: false, dropped: [] });
      fs.appendFileSync(guide, "// edited\n");
      expect(await guideResults({ knowledgeBases: [knowledgeBase] })).toEqual({ found: false, dropped: [guide] });
    });

    it("offers no fallback where a catalog's content cannot be proven", () => {
      for (const candidate of [
        config({}, { scope: "global" }),
        config({ mode: "structural" }),
        config({ scipTypeScript: { enabled: true } }),
      ]) {
        expect(new Indexer(worktree, candidate, HOST).supportsRetrievalFallback()).toBe(false);
      }
      expect(new Indexer(worktree, config(), HOST).supportsRetrievalFallback()).toBe(true);
    });
  });

  describe("how each host shows it", () => {
    beforeEach(() => {
      write(worktree, "src/session.ts", "export function createSession(token: string): string {\n  return token;\n}\n");
    });

    it("puts the notice in MCP text, and in structured content only where a tool has it", async () => {
      await holdLock();
      const server = createMcpServer(worktree, config(), HOST);
      const client = new Client({ name: "fallback-test", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        const graph = await client.callTool({ name: "call_graph", arguments: { name: "validateToken", direction: "callers" } });
        const graphText = (graph.content as Array<{ text: string }>)[0].text;
        expect(graphText).toMatch(/^INDEX WARNING: Incomplete answer/);
        expect(graphText).toContain("loginUser");
        expect(graph.structuredContent).toMatchObject({
          resolution: { status: "resolved", name: "validateToken" },
          indexFallback: { incomplete: true, source: "donor", branch: "main", droppedFiles: ["src/session.ts"] },
        });

        const search = await client.callTool({ name: "codebase_search", arguments: { query: "validateToken" } });
        expect((search.content as Array<{ text: string }>)[0].text).toMatch(/^INDEX WARNING: Incomplete answer/);
        expect(search.structuredContent).toBeUndefined();
      } finally {
        await client.close();
        await server.close();
      }
    });

    it("puts the notice in OpenCode text", async () => {
      // OpenCode has its own store path; give it the same indexed main branch.
      const indexer = new Indexer(repo, config(), "opencode");
      await indexer.index();
      await indexer.close();
      initializeOpenCodeTools(worktree, config({ fallbackAfterMs: 0 }));
      const context = { directory: worktree, worktree, abort: new AbortController().signal, metadata: () => undefined };

      const search = await codebase_search.execute({ query: "validateToken" }, context as never);
      expect(search).toMatch(/^INDEX WARNING: Incomplete answer/);
      const graph = await call_graph.execute({ name: "validateToken", direction: "callers" }, context as never);
      expect(graph).toMatch(/^INDEX WARNING: Incomplete answer/);
      expect(graph).toContain("loginUser");
    });

    it("puts the notice in Pi text and object details, and leaves array details alone", async () => {
      const indexer = new Indexer(repo, config(), "pi");
      await indexer.index();
      await indexer.close();
      initializeTools(worktree, config({ fallbackAfterMs: 0 }), "pi");
      const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details?: unknown }> }>();
      registerCodebaseIndexTools({ registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never), on: () => undefined } as never, Type);

      const graph = await tools.get("call_graph")!.execute("1", { name: "validateToken", direction: "callers" }, undefined, undefined, { cwd: worktree });
      expect(graph.content[0].text).toMatch(/^INDEX WARNING: Incomplete answer/);
      expect(graph.details).toMatchObject({ direction: "callers", indexFallback: { incomplete: true } });
      const search = await tools.get("codebase_search")!.execute("2", { query: "validateToken" }, undefined, undefined, { cwd: worktree });
      expect(search.content[0].text).toMatch(/^INDEX WARNING: Incomplete answer/);
      expect(Array.isArray(search.details)).toBe(true);
    });
  });
});
