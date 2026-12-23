import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { estimateSeedDistances } from "../src/git/seed-distance.js";

const BASE_TIME = 1_700_000_000;

describe("estimateSeedDistances", () => {
  let tempDir: string;
  let repo: string;
  let commits: string[];
  const counts = new Map<string, number>();

  function git(args: string[], input?: string): string {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", input }).trim();
  }

  beforeAll(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seed-distance-")));
    repo = path.join(tempDir, "repo");
    fs.mkdirSync(repo);
    git(["init", "-q", "-b", "main"]);
    // Two merges, one octopus, and commit times that run against the graph.
    const commit = (mark: number, ref: string, time: number, from?: number, merges: number[] = []): string =>
      `commit refs/heads/${ref}\nmark :${mark}\ncommitter Test <test@example.com> ${BASE_TIME + time} +0000\n`
      + `data ${String(mark).length}\n${mark}\n`
      + (from === undefined ? "" : `from :${from}\n`)
      + merges.map((parent) => `merge :${parent}\n`).join("")
      + "\n";
    const stream = [
      commit(1, "main", 0),
      commit(2, "main", 60, 1),
      commit(3, "main", 120, 2),
      commit(4, "side", -86_400, 2),
      commit(5, "side", 86_400, 4),
      commit(6, "main", 180, 3, [4]),
      commit(7, "main", 240, 6),
      commit(8, "other", 240, 1),
      commit(9, "main", 300, 7, [8, 5]),
      commit(10, "main", 300, 9),
      commit(11, "late", 300, 3),
    ].join("");
    git(["fast-import", "--quiet"], stream);
    commits = git(["rev-list", "--all"]).split("\n").sort();
    expect(commits).toHaveLength(11);
    for (const head of commits) {
      for (const tip of commits) {
        const [left, right] = git(["rev-list", "--left-right", "--count", `${tip}...${head}`]).split(/\s+/u).map(Number);
        counts.set(`${tip} ${head}`, left + right);
      }
    }
    // Over a hundred Git processes: more than the default hook limit on a loaded machine.
  }, 60_000);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function listing(head: string, tips: string[], limit: number): string {
    return git(["rev-list", "--date-order", "--parents", "--ignore-missing", `--max-count=${limit}`, head, ...tips]);
  }

  it("matches git's count exactly when the whole history is listed, across merges and clock skew", () => {
    for (const head of commits) {
      const tips = commits.filter((tip) => tip !== head);
      const estimates = estimateSeedDistances(listing(head, tips, 4096), head, tips);
      expect(estimates).not.toBeNull();
      for (const tip of tips) {
        expect(estimates?.get(tip)).toEqual({ distance: counts.get(`${tip} ${head}`), exact: true, listed: true });
      }
    }
  });

  it("never overstates the distance of a truncated listing and is exact whenever it claims to be", () => {
    let exactUnderTruncation = 0;
    let boundsUnderTruncation = 0;
    for (const head of commits) {
      const tips = commits.filter((tip) => tip !== head);
      for (const limit of [1, 2, 3, 4, 5, 6, 8]) {
        const estimates = estimateSeedDistances(listing(head, tips, limit), head, tips);
        expect(estimates).not.toBeNull();
        for (const tip of tips) {
          const estimate = estimates!.get(tip)!;
          const count = counts.get(`${tip} ${head}`)!;
          if (estimate.exact) {
            expect(estimate.distance).toBe(count);
            exactUnderTruncation += 1;
          } else {
            expect(estimate.distance).toBeLessThanOrEqual(count);
            boundsUnderTruncation += 1;
          }
        }
      }
    }
    expect(exactUnderTruncation).toBeGreaterThan(0);
    expect(boundsUnderTruncation).toBeGreaterThan(0);
  });

  it("reports a missing tip as unlisted", () => {
    const head = git(["rev-parse", "main"]);
    const missing = "0123456789abcdef0123456789abcdef01234567";
    const estimates = estimateSeedDistances(listing(head, [missing], 4096), head, [missing]);

    expect(estimates?.get(missing)?.listed).toBe(false);
    expect(estimates?.get(missing)?.exact).toBe(false);
  });

  it("rejects a listing that shows a parent before its child", () => {
    const head = git(["rev-parse", "main"]);
    const reversed = listing(head, [], 4096).split("\n").reverse().join("\n");

    expect(estimateSeedDistances(reversed, head, [])).toBeNull();
  });
});
