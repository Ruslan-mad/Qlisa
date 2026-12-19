import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CueSelectionHighlight, CueSummary } from "../../lib/types";
import { setLocale } from "../../i18n";
import { CueRow } from "./CueRow";
import type { ColumnDef } from "./columns";

const { timingState, workspaceState } = vi.hoisted(() => ({
  timingState: { current: null as unknown },
  workspaceState: { theme: "stage", cue_selection_highlight: undefined as CueSelectionHighlight | undefined },
}));
vi.mock("../../stores/timingStore", () => ({
  useTimingStore: (selector: (state: { timings: Record<string, unknown> }) => unknown) =>
    selector({ timings: { "cue-1": timingState.current } }),
}));
vi.mock("../../stores/workspaceStore", () => ({
  useWorkspaceStore: (selector: (state: { playedCueIds: Set<string>; displayPrefs: typeof workspaceState }) => unknown) =>
    selector({ playedCueIds: new Set(), displayPrefs: workspaceState }),
}));

const columns: ColumnDef[] = [
  { id: "playhead", label: "↳", defaultWidth: 28, minWidth: 24, fixed: true, resizable: false },
  { id: "led", label: "", defaultWidth: 20, minWidth: 16, fixed: true, resizable: false },
  { id: "continue", label: "C", defaultWidth: 40, minWidth: 28, fixed: false, resizable: true },
  { id: "pre_wait", label: "Pre-W", defaultWidth: 64, minWidth: 48, fixed: false, resizable: true },
  { id: "post_wait", label: "Post-W", defaultWidth: 49, minWidth: 48, fixed: false, resizable: true },
];

const cue = {
  id: "cue-1", cue_type: "audio", name: "Test", number: "1", notes: "",
  state: "standby", continue_mode: "auto_follow", color: "none",
  pre_wait_ms: 1000, post_wait_ms: 1000, duration_ms: 1000,
  file_path: null, file_size_bytes: null, media_width: null, media_height: null,
  file_duration_ms: null, media_file_missing: false, is_loading: false,
  is_disabled: false, is_broken: false, is_warning: false,
} as unknown as CueSummary;

type RowOptions = {
  theme?: "dark" | "navy" | "stage" | "light" | "system";
  color?: CueSummary["color"];
  cueType?: CueSummary["cue_type"];
  cueColorStyle?: "stripe" | "full_row";
  groupMode?: CueSummary["group_mode"];
  waitingForGo?: boolean;
  includeDuration?: boolean;
  isGroup?: boolean;
  isSelected?: boolean;
  isDragOver?: boolean;
  isDragSource?: boolean;
  isDisabled?: boolean;
  stickyRight?: boolean;
  atPlayhead?: boolean;
  groupExpanded?: boolean;
};

function renderRow(state: CueSummary["state"] = "standby", options: RowOptions = {}) {
  workspaceState.theme = options.theme ?? "dark";
  const visibleDefs = options.includeDuration
    ? [...columns, { id: "duration", label: "Duration", defaultWidth: 64, minWidth: 48, fixed: false, resizable: true } satisfies ColumnDef]
    : columns;
  return renderToStaticMarkup(createElement(CueRow, {
    cue: { ...cue, cue_type: options.cueType ?? cue.cue_type, group_mode: options.groupMode, waiting_for_go: options.waitingForGo, state, color: options.color ?? cue.color, is_disabled: options.isDisabled ?? false }, cueIndex: 0, gridStyle: { display: "grid", gridTemplateColumns: options.includeDuration ? "28px 20px 40px 64px 49px 64px" : "28px 20px 40px 64px 49px" },
    visibleDefs: options.stickyRight ? [...visibleDefs.slice(0, 2), { ...visibleDefs[2], stickyRight: true }, ...visibleDefs.slice(3)] : visibleDefs,
    isSelected: options.isSelected ?? false, isAtPlayhead: options.atPlayhead ?? false,
    isDragOver: options.isDragOver, isDragSource: options.isDragSource,
    isGroup: options.isGroup,
    isGroupExpanded: options.groupExpanded,
    onToggleExpand: () => {},
    cueColorStyle: options.cueColorStyle,
    onCueDragStart: () => {}, onClick: () => {},
    onDoubleClick: () => {}, onContextMenu: () => {}, onContinueContextMenu: () => {},
  }));
}

afterEach(() => {
  timingState.current = null;
  setLocale("en");
  workspaceState.theme = "stage";
  workspaceState.cue_selection_highlight = undefined;
});

describe("CueRow transport markers", () => {
  beforeEach(() => setLocale("en"));

  it("shows the next arrow only on the playhead row with an accessible name", () => {
    const next = renderRow("standby", { atPlayhead: true });
    expect(next).toContain('aria-label="Next Cue"');
    expect(renderRow("standby")).not.toContain('aria-label="Next Cue"');
  });

  it("shows the running play marker for running cues and keeps it separate from next", () => {
    const running = renderRow("running");
    const runningNext = renderRow("running", { atPlayhead: true });
    expect(running).toContain('role="img" aria-label="Running"');
    expect(runningNext).toContain('aria-label="Next Cue"');
    expect(runningNext).toContain('role="img" aria-label="Running"');
    expect(runningNext.indexOf('aria-label="Running"')).toBeLessThan(runningNext.indexOf('aria-label="Next Cue"'));
    const runningNumber = renderRow("running", { cueType: "number" });
    expect(runningNumber).toContain('role="img" aria-label="Running"');
    for (const state of ["paused", "standby"] as const) {
      const html = renderRow(state);
      expect(html).not.toContain('role="img" aria-label="Running"');
    }
  });

  it("keeps the next marker in the fixed group expander target", () => {
    const html = renderRow("running", { atPlayhead: true, cueType: "group", isGroup: true, groupExpanded: false });
    expect(html).toContain('aria-label="Next Cue"');
    expect(html).toContain("width:30px");
    expect(html).toContain("height:28px");
  });

  it("renders a parked Sequential Group as idle and restores active markers after GO", () => {
    timingState.current = {
      elapsed_ms: 500, action_elapsed_ms: 500, remaining_ms: 500,
      media_position_ms: null, wait_phase: null, wait_elapsed_ms: null,
      wait_duration_ms: null,
    };
    const parked = renderRow("running", {
      cueType: "group", groupMode: "sequential", waitingForGo: true,
      isGroup: true, atPlayhead: true, includeDuration: true,
    });
    expect(parked).not.toContain('role="img" aria-label="Running"');
    expect(parked).not.toContain("box-shadow:0 0 4px #22c55e");
    expect(parked).not.toContain("background:rgba(74, 222, 128, 0.28)");
    expect(parked).not.toContain("var(--wc-bg-running)");
    expect(parked).toContain('aria-label="Next Cue"');

    const afterGo = renderRow("running", {
      cueType: "group", groupMode: "sequential", waitingForGo: false,
      isGroup: true, atPlayhead: true, includeDuration: true,
    });
    expect(afterGo).toContain('role="img" aria-label="Running"');
    expect(afterGo).toContain("box-shadow:0 0 4px #22c55e");
    expect(afterGo).toContain("background:rgba(74, 222, 128, 0.28)");
    expect(afterGo).toContain("var(--wc-bg-running)");
  });

  it("keeps paused children and real pre/post-waits active", () => {
    const pausedChild = renderRow("paused", { cueType: "audio", waitingForGo: false });
    expect(pausedChild).toContain("var(--wc-bg-paused)");

    for (const phase of ["pre_wait", "post_wait"] as const) {
      timingState.current = {
        elapsed_ms: 250, action_elapsed_ms: 0, remaining_ms: 1000,
        media_position_ms: null, wait_phase: phase, wait_elapsed_ms: 250,
        wait_duration_ms: 1000,
      };
      const html = renderRow("running", {
        cueType: "group", groupMode: "sequential", waitingForGo: false,
        isGroup: true,
      });
      expect(html).toContain('role="img" aria-label="Running"');
      expect(html).toContain("width:calc((100% - 6px) * 0.25)");
    }
  });

  it("keeps active visual state for Number and Playlist cues", () => {
    expect(renderRow("running", { cueType: "number", waitingForGo: true }))
      .toContain('role="img" aria-label="Running"');
    expect(renderRow("running", { cueType: "group", groupMode: "playlist", waitingForGo: true, isGroup: true }))
      .toContain('role="img" aria-label="Running"');
  });
});

describe("CueRow transport wait display", () => {
  it("does not expose a mouse-drag range-selection gutter", () => {
    expect(renderRow()).not.toContain("data-selection-gutter");
  });

  it("fills only the active phase column and localizes Auto-Follow in Russian", () => {
    setLocale("ru");
    timingState.current = {
      elapsed_ms: 250, action_elapsed_ms: 0, remaining_ms: 1000,
      media_position_ms: null, wait_phase: "pre_wait", wait_elapsed_ms: 250,
      wait_duration_ms: 1000,
    };
    const html = renderRow("running");
    expect(html).toContain('aria-label="Автопереход"');
    expect(html.match(/width:calc\(\(100% - 6px\) \*/g)).toHaveLength(1);
    expect(html).toContain("width:calc((100% - 6px) * 0.25)");
  });

  it("renders a pending standby Auto-Follow post-wait only in the post-wait cell", () => {
    timingState.current = {
      elapsed_ms: 0, action_elapsed_ms: 0, remaining_ms: 0,
      media_position_ms: null, wait_phase: "post_wait", wait_elapsed_ms: 500,
      wait_duration_ms: 1000,
    };
    const html = renderRow();
    expect(html.match(/width:calc\(\(100% - 6px\) \*/g)).toHaveLength(1);
    expect(html).toContain("width:calc((100% - 6px) * 0.5)");
  });
});

describe("CueRow Stage authored colours", () => {
  it("keeps a running leaf tint and gives its sticky cell the matching opaque colour", () => {
    const html = renderRow("running", { theme: "stage", color: "green", cueColorStyle: "full_row", stickyRight: true });
    expect(html).toContain("background:color-mix(in srgb, #22c55e 28%, var(--wc-bg-app))");
    expect(html.split("color-mix(in srgb, #22c55e 28%, var(--wc-bg-app))")).toHaveLength(3);
  });

  it("brightens group and Number rows while mixing sticky backgrounds over their own base", () => {
    const group = renderRow("standby", { theme: "stage", color: "yellow", cueColorStyle: "full_row", cueType: "group", isGroup: true, stickyRight: true });
    expect(group).toContain("background:color-mix(in srgb, #eab308 45%, var(--wc-bg-group))");
    expect(group.split("color-mix(in srgb, #eab308 45%, var(--wc-bg-group))")).toHaveLength(3);

    const number = renderRow("standby", { theme: "stage", color: "blue", cueColorStyle: "full_row", cueType: "number", stickyRight: true });
    expect(number).toContain("background:color-mix(in srgb, #3b82f6 45%, var(--wc-bg-surface))");
    expect(number.split("color-mix(in srgb, #3b82f6 45%, var(--wc-bg-surface))")).toHaveLength(3);

    const white = renderRow("standby", { theme: "stage", color: "white", cueColorStyle: "full_row", isGroup: true, stickyRight: true });
    expect(white).toContain("background:color-mix(in srgb, #f1f5f9 20%, var(--wc-bg-group))");
    expect(white.split("color-mix(in srgb, #f1f5f9 20%, var(--wc-bg-group))")).toHaveLength(3);
  });

  it("draws the default outline over the authored tint and gives drag targets priority", () => {
    const selected = renderRow("running", { theme: "stage", color: "green", cueColorStyle: "full_row", stickyRight: true, isSelected: true });
    expect(selected).toContain("background:color-mix(in srgb, #22c55e 28%, var(--wc-bg-app))");
    expect(selected).toContain("box-shadow:inset 0 0 0 1px #ffffff;");
    expect(selected).toContain("position:sticky;left:0;width:min(100%, var(--cue-list-scrollport-width, 100%));height:100%");
    expect(selected).not.toContain("background:var(--wc-bg-selected)");

    const dragged = renderRow("running", { theme: "stage", color: "green", cueColorStyle: "full_row", isSelected: true, isDragOver: true, isDisabled: true });
    expect(dragged).toContain("background:var(--wc-bg-drag-over)");
    expect(dragged).toContain("opacity:0.55");
    expect(dragged).not.toContain("box-shadow:inset 0 0 0 1px #ffffff;");
  });

  it("uses the configured outline and optional end caps", () => {
    workspaceState.cue_selection_highlight = {
      border_color: "#2fe6e7",
      border_width_px: 4,
      ends_enabled: true,
      ends_color: "#ffbd47",
    };
    const selected = renderRow("standby", { isSelected: true });
    expect(selected).toContain("box-shadow:inset 7px 0 #ffbd47, inset -7px 0 #ffbd47, inset 0 0 0 4px #2fe6e7;");
    expect(renderRow()).not.toContain("#2fe6e7");
  });

  it("leaves legacy running backgrounds unchanged", () => {
    const html = renderRow("running", { theme: "dark", color: "green", cueColorStyle: "full_row", stickyRight: true });
    expect(html).toContain("background:var(--wc-bg-running)");
    expect(html).not.toContain("color-mix(in srgb");
  });
});
