export const LOOP_INFINITE = 0xffff_ffff;

export const LOOP_MIN_TOTAL_PLAYS = 2;
export const LOOP_MAX_TOTAL_PLAYS = 999_999;

export const LOOP_MODE_DEFAULT_COUNTS = {
  off: 0,
  finite: 1,
  infinite: LOOP_INFINITE,
} as const;

export type LoopMode = keyof typeof LOOP_MODE_DEFAULT_COUNTS;

function loopMode(count: number): LoopMode {
  if (count === 0) return "off";
  return count === LOOP_INFINITE ? "infinite" : "finite";
}

/** Quick control always toggles between infinite and off, even from finite loops. */
export function loopQuickToggleAfterCount(loopCount: number): number {
  return loopMode(loopCount) === "infinite" ? 0 : LOOP_INFINITE;
}

/** UI counts total plays; persistence counts extra repeats. */
export function totalPlaysFromLoopCount(loopCount: number): number | null {
  return loopCount === LOOP_INFINITE ? null : loopCount + 1;
}

export function loopCountFromTotalPlays(totalPlays: number): number {
  return Math.min(LOOP_MAX_TOTAL_PLAYS, Math.max(LOOP_MIN_TOTAL_PLAYS, Math.round(totalPlays))) - 1;
}

export function loopEditorState(counts: readonly number[]) {
  const first = counts[0] ?? 0;
  const mode = loopMode(first);
  if (counts.some((count) => loopMode(count) !== mode)) {
    return { mode: "mixed", totalPlays: null } as const;
  }
  return {
    mode,
    totalPlays: counts.every((count) => count === first) ? totalPlaysFromLoopCount(first) : null,
  };
}
