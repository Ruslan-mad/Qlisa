import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LoopEditor } from "./LoopEditor";
import {
  LOOP_INFINITE,
  LOOP_MAX_TOTAL_PLAYS,
  LOOP_MODE_DEFAULT_COUNTS,
  loopCountFromTotalPlays,
  loopEditorState,
  loopQuickToggleAfterCount,
  totalPlaysFromLoopCount,
} from "./loopModel";

describe("media loop controls", () => {
  it("uses the existing persisted counts for the three modes", () => {
    expect(LOOP_MODE_DEFAULT_COUNTS).toEqual({ off: 0, finite: 1, infinite: LOOP_INFINITE });
    expect(loopQuickToggleAfterCount(0)).toBe(LOOP_INFINITE);
    expect(loopQuickToggleAfterCount(1)).toBe(LOOP_INFINITE);
    expect(loopQuickToggleAfterCount(LOOP_INFINITE)).toBe(0);
  });

  it("maps total plays to extra repeats without using the infinite sentinel for a finite input", () => {
    expect(totalPlaysFromLoopCount(0)).toBe(1);
    expect(totalPlaysFromLoopCount(1)).toBe(2);
    expect(totalPlaysFromLoopCount(8)).toBe(9);
    expect(totalPlaysFromLoopCount(LOOP_INFINITE - 1)).toBe(LOOP_INFINITE);
    expect(totalPlaysFromLoopCount(LOOP_INFINITE)).toBeNull();
    expect(loopCountFromTotalPlays(2)).toBe(1);
    expect(loopCountFromTotalPlays(9)).toBe(8);
    expect(loopCountFromTotalPlays(1)).toBe(1);
    expect(loopCountFromTotalPlays(LOOP_INFINITE + 1)).toBe(LOOP_MAX_TOTAL_PLAYS - 1);
  });

  it("distinguishes mixed counts within finite mode from selections with mixed modes", () => {
    expect(loopEditorState([0, 0])).toEqual({ mode: "off", totalPlays: 1 });
    expect(loopEditorState([LOOP_INFINITE, LOOP_INFINITE])).toEqual({ mode: "infinite", totalPlays: null });
    expect(loopEditorState([2, 2])).toEqual({ mode: "finite", totalPlays: 3 });
    expect(loopEditorState([1, 5])).toEqual({ mode: "finite", totalPlays: null });
    expect(loopEditorState([0, 1, LOOP_INFINITE])).toEqual({ mode: "mixed", totalPlays: null });
  });

  it("shows a number field only in finite mode and disables editing when locked", () => {
    const render = (loopCounts: number[], disabled = false) => renderToStaticMarkup(
      createElement(LoopEditor, { loopCounts, disabled, onChange: vi.fn() }),
    );

    expect(render([0])).not.toContain('type="number"');
    expect(render([LOOP_INFINITE])).toMatch(/Бесконечно|Infinite/);
    expect(render([LOOP_INFINITE])).not.toContain('type="number"');
    expect(render([0, LOOP_INFINITE])).not.toContain('type="number"');
    expect(render([1, 1], true)).toMatch(/<input[^>]*type="number"[^>]*min="2"[^>]*disabled=""[^>]*value="2"/);
    expect(render([1, 2])).toMatch(/<input[^>]*type="number"[^>]*placeholder="/);
  });
});
