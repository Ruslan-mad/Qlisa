import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CueSummary } from "../../lib/types";
import { CartTile } from "./CartView";

const { timingState } = vi.hoisted(() => ({ timingState: { current: null as unknown } }));
vi.mock("../../stores/timingStore", () => ({
  useTimingStore: (selector: (state: { timings: Record<string, unknown> }) => unknown) =>
    selector({ timings: { "group-1": timingState.current } }),
}));

const cue = (waitingForGo: boolean): CueSummary => ({
  id: "group-1",
  number: "1",
  name: "Sequential Group",
  cue_type: "group",
  group_mode: "sequential",
  waiting_for_go: waitingForGo,
  state: "running",
  continue_mode: "do_not_continue",
  color: "none",
  pre_wait_ms: 0,
  post_wait_ms: 0,
  duration_ms: 1000,
  file_path: null,
  file_size_bytes: null,
  media_width: null,
  media_height: null,
  media_file_missing: false,
  is_loading: false,
  is_disabled: false,
  is_broken: false,
  is_warning: false,
  file_duration_ms: null,
});

function renderTile(waitingForGo: boolean): string {
  return renderToStaticMarkup(createElement(CartTile, {
    cue: cue(waitingForGo),
    inspectorActive: false,
    onMouseDown: () => {},
    onFire: () => {},
    onOpenInspector: () => {},
  }));
}

describe("CartTile waiting-for-GO state", () => {
  it("returns to the normal running card after GO", () => {
    timingState.current = { action_elapsed_ms: 500, remaining_ms: 500 };

    const parked = renderTile(true);
    expect(parked).not.toContain("rgba(34, 197, 94, 0.07)");
    expect(parked).not.toContain('width:50%');
    expect(parked).not.toContain('>running</span>');

    const afterGo = renderTile(false);
    expect(afterGo).toContain("rgba(34, 197, 94, 0.07)");
    expect(afterGo).toContain('width:50%');
  });
});
