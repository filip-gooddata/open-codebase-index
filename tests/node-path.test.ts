import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { stableNodePath } from "../src/utils/node-path.js";

describe("stableNodePath", () => {
  let prefix: string;

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), "node-path-"));
  });

  afterEach(() => {
    fs.rmSync(prefix, { recursive: true, force: true });
  });

  it.each(["node", "node@22"])("replaces the versioned Homebrew path of %s, even after that version is gone", (formula) => {
    const stable = path.join(prefix, "opt", formula, "bin", "node");
    fs.mkdirSync(path.dirname(stable), { recursive: true });
    fs.writeFileSync(stable, "");
    expect(stableNodePath(`${prefix}/Cellar/${formula}/22.1.0_2/bin/node`)).toBe(stable);
  });

  it("keeps a Homebrew path without a stable link, and any other path", () => {
    const versioned = `${prefix}/Cellar/node/26.1.0/bin/node`;
    expect(stableNodePath(versioned)).toBe(versioned);
    expect(stableNodePath("/usr/bin/node")).toBe("/usr/bin/node");
  });
});
