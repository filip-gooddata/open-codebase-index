import { existsSync } from "node:fs";

const HOMEBREW_NODE = /^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/u;

/**
 * A path to this Node.js that survives its upgrade. Homebrew runs node from a directory named after
 * the version and deletes that directory on upgrade; `opt/<formula>` always leads to the installed
 * one. Any other path, and a Homebrew path without that link, is returned unchanged.
 */
export function stableNodePath(execPath: string = process.execPath): string {
  const match = HOMEBREW_NODE.exec(execPath);
  if (!match) return execPath;
  const stable = `${match[1]}/opt/${match[2]}/bin/node`;
  return existsSync(stable) ? stable : execPath;
}
