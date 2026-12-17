export interface SeedDistanceEstimate {
  /** Exact `git rev-list --left-right --count tip...head` when `exact`, otherwise a lower bound. */
  distance: number;
  exact: boolean;
  /** Whether the tip itself appears in the listing. */
  listed: boolean;
}

interface Walk {
  reached: Uint8Array | null;
  frontier: string;
}

/**
 * Estimates the symmetric commit distance between `head` and each tip from one
 * `git rev-list --date-order --parents --max-count=N head tips...` listing.
 *
 * Date order never shows a parent before all of its children, so every
 * ancestor of a commit the listing cut off is cut off too. The full ancestry of
 * a commit is therefore the listed commits it reaches plus the ancestry of the
 * unlisted parents it stops at (its frontier), and the two parts are disjoint.
 * Listed commits reached from only one side are always part of the symmetric
 * difference, so their count is a lower bound. When both sides stop at the same
 * frontier, the unlisted ancestry is shared and the count is exact, merges
 * included. An unlisted tip reaches nothing and its frontier is itself.
 *
 * Returns null when the listing is not in that order, so it cannot be trusted.
 */
export function estimateSeedDistances(
  listing: string,
  head: string,
  tips: readonly string[],
): Map<string, SeedDistanceEstimate> | null {
  const positions = new Map<string, number>();
  const parents: string[][] = [];
  for (const line of listing.split("\n")) {
    const ids = line.trim().toLowerCase().split(/\s+/u).filter((id) => id.length > 0);
    if (ids.length === 0) continue;
    if (positions.has(ids[0])) return null;
    positions.set(ids[0], parents.length);
    parents.push(ids.slice(1));
  }
  for (let position = 0; position < parents.length; position += 1) {
    for (const parent of parents[position]) {
      const parentPosition = positions.get(parent);
      if (parentPosition !== undefined && parentPosition <= position) return null;
    }
  }

  const walk = (tip: string): Walk => {
    const start = positions.get(tip);
    if (start === undefined) return { reached: null, frontier: tip };
    const reached = new Uint8Array(parents.length);
    const frontier = new Set<string>();
    reached[start] = 1;
    for (let position = start; position < parents.length; position += 1) {
      if (!reached[position]) continue;
      for (const parent of parents[position]) {
        const parentPosition = positions.get(parent);
        if (parentPosition === undefined) frontier.add(parent);
        else reached[parentPosition] = 1;
      }
    }
    return { reached, frontier: [...frontier].sort().join(" ") };
  };

  const headWalk = walk(head.toLowerCase());
  const estimates = new Map<string, SeedDistanceEstimate>();
  for (const tip of tips) {
    const normalizedTip = tip.toLowerCase();
    const tipWalk = walk(normalizedTip);
    let distance = 0;
    for (let position = 0; position < parents.length; position += 1) {
      if ((headWalk.reached?.[position] ?? 0) !== (tipWalk.reached?.[position] ?? 0)) distance += 1;
    }
    estimates.set(tip, {
      distance,
      exact: tipWalk.frontier === headWalk.frontier,
      listed: tipWalk.reached !== null,
    });
  }
  return estimates;
}
