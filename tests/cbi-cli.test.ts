import { describe, expect, it, vi } from "vitest";

import { formatVectorRepairResult, parseCbiCommandArgs, runCbiCli, STATUS_UNREADABLE_EXIT_CODE } from "../src/adapters/cbi.js";
import type { StoreCompactResult } from "../src/indexer/store-rewrite/compact.js";
import type { VectorRepairResult } from "../src/indexer/index.js";

describe("ocbi CLI (with cbi compatibility alias)", () => {
  it.each(["ocbi", "cbi"])("prints primary help through the %s alias", async (binary) => {
    for (const command of [undefined, "status", "impact", "index", "search", "definition", "graph", "workspace"]) {
      const output: string[] = [];
      const args = command === "workspace" ? ["workspace", "status"] : command ? [command] : [];
      const exitCode = await runCbiCli(["node", binary, ...args, "--help"], "/tmp", {
        printStdout: (text) => output.push(text),
        printStderr: (text) => output.push(text),
      });
      expect(exitCode).toBe(0);
      expect(output.join("\n")).toContain(`Usage: ocbi ${command ?? "<command>"}`);
      expect(output.join("\n")).not.toContain("Usage: cbi");
    }
  });

  it("parses search options without treating option values as positional arguments", () => {
    expect(parseCbiCommandArgs("search", ["retry logic", "--limit", "3", "--project", "repo", "--host", "jcode"], "/tmp"))
      .toMatchObject({ positionals: ["retry logic"], limit: 3, project: "/tmp/repo", host: "jcode" });
  });

  it.each([
    ["search", "signalGate", "--check-freshness"],
    ["search", "signalGate", "--json"],
    ["definition", "signalGate", "--check-freshness"],
    ["definition", "signalGate", "--json"],
    ["graph", "callers", "signalGate", "--check-freshness"],
    ["graph", "callers", "signalGate", "--json"],
    ["index", "--check-freshness"],
    ["index", "--json"],
    ["workspace", "status", "--repo", "fixture=/tmp", "--check-freshness"],
  ])("rejects status-only flags on %s", async (...args) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(await runCbiCli(["node", "ocbi", ...args], "/tmp", {
      printStdout: (text) => stdout.push(text),
      printStderr: (text) => stderr.push(text),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toMatch(/Unknown (?:index )?option/);
  });

  it.each([
    ["impact"],
    ["impact", "--json"],
    ["impact", "--working-tree", "extra"],
    ["impact", "--working-tree", "--pr", "1"],
    ["impact", "--working-tree", "--branch", "main"],
    ["impact", "--working-tree", "--check-conflicts"],
    ["impact", "--working-tree", "--check-freshness"],
    ["status", "--working-tree"],
    ["search", "signalGate", "--working-tree"],
  ])("rejects unsupported impact CLI invocations: %s", async (...args) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(await runCbiCli(["node", "ocbi", ...args], "/tmp", {
      printStdout: (text) => stdout.push(text),
      printStderr: (text) => stderr.push(text),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toMatch(/requires --working-tree|requires no positional arguments|Unknown option/);
  });

  it("dispatches search, definition, and graph commands with parsed inputs", async () => {
    const calls: string[] = [];
    const deps = {
      runSearch: async (_root: string | undefined, _host: string, query: string, limit: number) => {
        calls.push(`search:${query}:${limit}`);
        return { text: "search result" };
      },
      runDefinition: async (_root: string | undefined, _host: string, query: string) => {
        calls.push(`definition:${query}`);
        return { text: "definition result" };
      },
      runCallGraph: async (_root: string | undefined, _host: string, symbol: string, direction: "callers" | "callees", filePath?: string) => {
        calls.push(`graph:${direction}:${symbol}:${filePath}`);
        return { text: "graph result" };
      },
      printStdout: () => undefined,
      printStderr: () => undefined,
    };

    await runCbiCli(["node", "cbi", "search", "retry", "--limit=2"], "/tmp", deps);
    await runCbiCli(["node", "cbi", "definition", "Indexer"], "/tmp", deps);
    await runCbiCli(["node", "cbi", "graph", "callees", "Indexer", "--file", "src/index.ts"], "/tmp", deps);

    expect(calls).toEqual(["search:retry:2", "definition:Indexer", "graph:callees:Indexer:/tmp/src/index.ts"]);
  });

  it("parses search options placed around the positional query without leaking values into positionals", () => {
    const cwd = "/tmp";

    const before = parseCbiCommandArgs("search", ["project-query", "--project", "repo", "--host", "jcode", "--config", "ci.json", "--limit", "3"], cwd);
    expect(before).toMatchObject({
      positionals: ["project-query"],
      project: "/tmp/repo",
      host: "jcode",
      config: "/tmp/ci.json",
      limit: 3,
    });

    const after = parseCbiCommandArgs("search", ["project-query", "--limit", "3", "--project", "repo", "--host", "jcode", "--config", "ci.json"], cwd);
    expect(after).toMatchObject({
      positionals: ["project-query"],
      project: "/tmp/repo",
      host: "jcode",
      config: "/tmp/ci.json",
      limit: 3,
    });
  });

  it("parses definition options before and after the positional symbol without treating values as positionals", () => {
    const before = parseCbiCommandArgs("definition", ["--project", "repo", "--host", "jcode", "--config", "ci.json", "CodebaseIndex"], "/tmp");
    expect(before.positionals).toEqual(["CodebaseIndex"]);
    expect(before.project).toBe("/tmp/repo");
    expect(before.host).toBe("jcode");
    expect(before.config).toBe("/tmp/ci.json");

    const after = parseCbiCommandArgs("definition", ["CodebaseIndex", "--config", "ci.json", "--project", "repo", "--host", "jcode"], "/tmp");
    expect(after.positionals).toEqual(["CodebaseIndex"]);
    expect(after.project).toBe("/tmp/repo");
    expect(after.host).toBe("jcode");
    expect(after.config).toBe("/tmp/ci.json");
  });

  it("parses graph --file and shared global options before and after required args", () => {
    const first = parseCbiCommandArgs("graph", ["callers", "codebaseContext", "--file", "src/index.ts", "--project", "repo", "--host", "jcode", "--config", "cli.json"], "/tmp");
    expect(first.positionals).toEqual(["callers", "codebaseContext"]);
    expect(first.filePath).toBe("/tmp/src/index.ts");
    expect(first.project).toBe("/tmp/repo");
    expect(first.host).toBe("jcode");
    expect(first.config).toBe("/tmp/cli.json");

    const second = parseCbiCommandArgs("graph", ["--file", "src/index.ts", "--project", "repo", "--host", "jcode", "callers", "codebaseContext", "--config", "cli.json"], "/tmp");
    expect(second.positionals).toEqual(["callers", "codebaseContext"]);
    expect(second.filePath).toBe("/tmp/src/index.ts");
    expect(second.project).toBe("/tmp/repo");
    expect(second.host).toBe("jcode");
    expect(second.config).toBe("/tmp/cli.json");
  });

  it("redacts apiKey-like values printed to the default stderr sink on CBI operation errors", async () => {
    const stderr: string[] = [];
    const originalConsoleError = console.error;
    const spy = vi.spyOn(console, "error").mockImplementation((text) => {
      stderr.push(String(text));
    });

    const exitCode = await runCbiCli(["node", "cbi", "status", "--project", "/repo", "--host", "jcode"], "/tmp", {
      runStatus: async () => { throw new Error("apiKey=top-secret-value"); },
      printStdout: () => undefined,
      printStderr: undefined,
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("apiKey=[REDACTED]");
    expect(stderr.join("\n")).not.toContain("top-secret-value");

    spy.mockRestore();
    console.error = originalConsoleError;
  });

  describe("status exit code", () => {
    async function status(details: unknown, ...flags: string[]): Promise<{ exitCode: number; stdout: string[]; stderr: string[] }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runCbiCli(["node", "ocbi", "status", "--project", "/repo", "--host", "codex", ...flags], "/tmp", {
        runStatus: async () => ({ text: "status text", details }),
        printStdout: (text) => stdout.push(text),
        printStderr: (text) => stderr.push(text),
      });
      return { exitCode, stdout, stderr };
    }

    it("exits 0 for a readable store, indexed or not", async () => {
      expect((await status({ indexed: true })).exitCode).toBe(0);
      expect((await status({ indexed: false })).exitCode).toBe(0);
      expect((await status({ indexed: true, readIssues: [{ component: "vectors", message: "warming", blocking: false }] })).exitCode).toBe(0);
    });

    it("prints the status and exits 2 for a store that cannot be read", async () => {
      const details = { indexed: false, readIssues: [{ component: "vectors", message: "broken", blocking: true }] };
      const text = await status(details);
      expect(text.exitCode).toBe(STATUS_UNREADABLE_EXIT_CODE);
      expect(text.exitCode).toBe(2);
      expect(text.stdout).toEqual(["status text"]);
      expect(text.stderr).toEqual([]);

      const json = await status(details, "--json");
      expect(json.exitCode).toBe(2);
      expect(JSON.parse(json.stdout.join(""))).toEqual(details);
    });
  });

  describe("repair", () => {
    const base: VectorRepairResult = {
      outcome: "healthy",
      storePath: "/store/index",
      catalogChunks: 0,
      restoredChunks: 0,
      missingChunks: 0,
    };
    const broken = {
      storePath: "/store/index",
      artifact: "vectors",
      reason: "trailer-missing",
      artifactPath: "/store/index/vectors",
      identity: "legacy:1:2:3:4",
      detail: "no trailer",
      repairCommand: "ocbi repair",
    };

    async function repair(
      runRepair: (root: string | undefined, host: string, options: { allowPartial: boolean }) => Promise<VectorRepairResult>,
      ...flags: string[]
    ): Promise<{ exitCode: number; stdout: string[]; stderr: string[] }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runCbiCli(["node", "ocbi", "repair", "--project", "/repo", "--host", "codex", ...flags], "/tmp", {
        runRepair,
        printStdout: (text) => stdout.push(text),
        printStderr: (text) => stderr.push(text),
      });
      return { exitCode, stdout, stderr };
    }

    it("passes the project, host and --allow-partial through, and is never partial by default", async () => {
      const calls: Array<[string | undefined, string, boolean]> = [];
      const run = async (root: string | undefined, host: string, options: { allowPartial: boolean }): Promise<VectorRepairResult> => {
        calls.push([root, host, options.allowPartial]);
        return base;
      };
      await repair(run);
      await repair(run, "--allow-partial");
      expect(calls).toEqual([["/repo", "codex", false], ["/repo", "codex", true]]);
    });

    it("exits 0 for a healthy or a repaired store", async () => {
      const healthy = await repair(async () => base);
      expect(healthy.exitCode).toBe(0);
      expect(healthy.stdout.join("\n")).toContain("nothing was rebuilt");

      const repaired = await repair(async () => ({ ...base, outcome: "repaired", broken, catalogChunks: 10, restoredChunks: 10 }));
      expect(repaired.exitCode).toBe(0);
      expect(repaired.stdout.join("\n")).toContain("Broken: vectors /store/index/vectors (trailer-missing)");
      expect(repaired.stdout.join("\n")).toContain("10 of 10 chunks restored, nothing re-embedded");
    });

    it("exits 1 and says why when the store cannot be repaired from its embeddings", async () => {
      for (const outcome of ["incomplete", "unsupported"] as const) {
        const result = await repair(async () => ({ ...base, outcome, broken, catalogChunks: 10, missingChunks: 4, message: "Rebuild it." }));
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toEqual([]);
        expect(result.stderr.join("\n")).toContain("Not repaired. Rebuild it.");
      }
    });

    it("prints the structured result with --json", async () => {
      const result: VectorRepairResult = { ...base, outcome: "repaired", broken, catalogChunks: 3, restoredChunks: 2, missingChunks: 1 };
      const { exitCode, stdout } = await repair(async () => result, "--json");
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join(""))).toEqual(result);
    });

    it("reports a busy store as INDEX_BUSY instead of a failure to repair", async () => {
      const { exitCode, stderr, stdout } = await repair(async () => {
        throw Object.assign(new Error("Index mutation already in progress: PID 1"), { code: "INDEX_BUSY" });
      });
      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toMatch(/^INDEX_BUSY: another index operation holds the store/);
    });

    it("rejects a forced or positional repair", async () => {
      for (const flags of [["--force"], ["extra"]]) {
        const { exitCode } = await repair(async () => base, ...flags);
        expect(exitCode).toBe(1);
      }
    });

    it("mentions chunks that stay out of search after a partial repair", () => {
      const text = formatVectorRepairResult({ ...base, outcome: "repaired", broken, catalogChunks: 5, restoredChunks: 3, missingChunks: 2 });
      expect(text).toContain("3 of 5 chunks restored");
      expect(text).toContain("2 chunks have no stored embedding");
    });
  });

  describe("compact", () => {
    const sizes = {
      databaseBytes: 3 * 1024 ** 3,
      walBytes: 0,
      freeBytes: 1024 ** 2,
      tables: [
        { name: "branch_chunks", withoutRowid: false, needsCompaction: true, bytes: 900 * 1024 ** 2, estimatedBytes: 600 * 1024 ** 2 },
        { name: "branch_call_edges_stale", withoutRowid: false, needsCompaction: false, bytes: 8192, estimatedBytes: 8192 },
      ],
    };
    const dryRun: StoreCompactResult = {
      applied: false, indexPath: "/store/index", before: sizes, after: null, compacted: [], vacuum: null, walTruncated: null, stopped: null, elapsedMs: 5,
    };

    async function compact(run: () => Promise<StoreCompactResult>, ...flags: string[]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const calls: unknown[] = [];
      const exitCode = await runCbiCli(["node", "ocbi", "compact", "--project", "/repo", "--host", "codex", ...flags], "/tmp", {
        runCompact: async (root, host, options) => {
          calls.push([root, host, options]);
          return run();
        },
        printStdout: (text) => stdout.push(text),
        printStderr: (text) => stderr.push(text),
      });
      return { exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n"), calls };
    }

    it("is a dry run by default and passes --apply and --vacuum through", async () => {
      const dry = await compact(async () => dryRun);
      expect(dry.exitCode).toBe(0);
      expect(dry.calls).toEqual([["/repo", "codex", { apply: false, vacuum: false }]]);
      expect(dry.stdout).toContain("Now: database 3.0 GiB (1.0 MiB free inside), WAL 0 B");
      expect(dry.stdout).toContain("branch_chunks  900.0 MiB  not compact, about 600.0 MiB once rewritten");
      expect(dry.stdout).toContain("Would rewrite: branch_chunks\n");
      expect((await compact(async () => dryRun, "--apply", "--vacuum")).calls).toEqual([["/repo", "codex", { apply: true, vacuum: true }]]);
    });

    it("rejects --vacuum without --apply and unknown arguments", async () => {
      for (const flags of [["--vacuum"], ["--force"], ["extra"]]) {
        const { exitCode, calls } = await compact(async () => dryRun, ...flags);
        expect(exitCode).toBe(1);
        expect(calls).toEqual([]);
      }
    });

    it("exits 1 with the reason when the run stopped, and prints JSON on request", async () => {
      const stopped: StoreCompactResult = { ...dryRun, applied: true, after: sizes, walTruncated: false, stopped: "Not enough disk space to VACUUM." };
      const text = await compact(async () => stopped, "--apply");
      expect(text.exitCode).toBe(1);
      expect(text.stderr).toContain("Stopped: Not enough disk space to VACUUM.");
      expect(text.stderr).toContain("The WAL file could not be emptied");
      expect(JSON.parse((await compact(async () => dryRun, "--json")).stdout)).toEqual(dryRun);
    });

    it("reports a busy store as INDEX_BUSY", async () => {
      const { exitCode, stderr } = await compact(async () => {
        throw Object.assign(new Error("Index mutation already in progress: PID 1"), { code: "INDEX_BUSY" });
      }, "--apply");
      expect(exitCode).toBe(1);
      expect(stderr).toMatch(/^INDEX_BUSY: another index operation holds the store/);
    });
  });
});
