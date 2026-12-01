import { describe, expect, it } from "vitest";
import type { CueSummary, VideoGeometry } from "../../lib/types";
import { displayedOutputIds } from "./OutputSelector";
import {
  buildBulkCueUpdates,
  buildColorCorrectionPatch,
  buildCrossfadePatch,
  getCrossfadeState,
  getMultiColorCorrection,
  buildMultiCueFitUpdates,
  buildQuickCuePatch,
  getCueBooleanState,
  getCuePropertyState,
  getFadeValueState,
  getMultiCueCapabilities,
  getMultiQuickCapabilities,
  findCueSummaryById,
  hasDirtyFadeFields,
  isCurrentApplyRequest,
  isCueLiveForFadeEdit,
  getTriState,
  getValueState,
  nextGeneration,
  isCurrentSelectionLoad,
  multiCueDraftReducer,
  shouldRefreshFadeCapabilities,
  shouldBlockFadeApply,
  withApplyError,
  withCapabilityCueRefresh,
  type MultiCueRecord,
} from "./multiCueModel";

function cue(id: string, cue_type: CueSummary["cue_type"], extra: Record<string, unknown> = {}): MultiCueRecord {
  const summary: CueSummary = {
    id,
    cue_type,
    name: id,
    number: null,
    notes: "",
    state: "standby",
    continue_mode: "do_not_continue",
    color: "none",
    pre_wait_ms: 0,
    post_wait_ms: 0,
    duration_ms: null,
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
  };
  return { ...summary, ...extra } as MultiCueRecord;
}

describe("multi-cue Inspector model", () => {
  it("exposes only shared quick-control capabilities and reports mixed values", () => {
    expect(getMultiQuickCapabilities(["audio", "video"])).toEqual({ loop: true, mute: true, fit: false });
    expect(getMultiQuickCapabilities(["video", "camera"])).toEqual({ loop: false, mute: true, fit: true });
    expect(getMultiQuickCapabilities(["image", "camera"])).toEqual({ loop: false, mute: false, fit: true });
    const cues = [cue("a", "audio", { muted: false }), cue("b", "video", { muted: true })];
    expect(getCueBooleanState(cues, "muted")).toEqual({ kind: "mixed" });
    expect(getCueBooleanState(cues.map((item) => ({ ...item, muted: true })), "muted")).toEqual({ kind: "uniform", value: true });
  });

  it("builds quick patches only for cue types that support the field", () => {
    expect(buildQuickCuePatch(cue("audio", "audio", { loop_count: 0 }), "loop_count", 4294967295)).toEqual({ loop_count: 4294967295 });
    expect(buildQuickCuePatch(cue("camera", "camera", { muted: false }), "loop_count", 4294967295)).toEqual({});
    expect(buildQuickCuePatch(cue("image", "image", { muted: false }), "muted", true)).toEqual({});
    expect(buildQuickCuePatch(cue("image", "image", { continue_mode: "do_not_continue" }), "continue_mode", "auto_continue")).toEqual({ continue_mode: "auto_continue" });
  });

  it("fits only routed cues and preserves each cue's output and geometry fields", () => {
    const fallback = { fit_mode: "fit", pan_x: 0, crop_left: 0, scale: 1 } as VideoGeometry;
    const cues = [
      cue("video", "video", { geometry: { ...fallback, pan_x: 0.2 }, geometry_by_output: { led: { crop_left: 0.3 } } }),
      cue("image", "image", { geometry: { ...fallback, pan_x: -0.4 }, geometry_by_output: { tv: { crop_left: 0.1 } } }),
    ];
    const updates = buildMultiCueFitUpdates(cues, "led", "fill", fallback, new Map([["video", ["led"]], ["image", ["tv"]]]));
    expect(updates).toEqual([{ cueId: "video", properties: { geometry_by_output: {
      led: { ...fallback, pan_x: 0.2, crop_left: 0.3, fit_mode: "fill" },
    } } }]);
    expect(buildMultiCueFitUpdates(cues, "tv", "stretch", fallback, new Map([["video", ["led"]], ["image", ["tv"]]]))[0].properties.geometry_by_output)
      .toMatchObject({ tv: { fit_mode: "stretch", pan_x: -0.4, crop_left: 0.1 } });
  });

  it("uses the existing implicit default route when building per-output fit patches", () => {
    const main = { id: "main", name: "Main" } as import("../../lib/types").OutputDestination;
    const cueData = cue("implicit", "video", { geometry: { fit_mode: "fit", pan_x: 0.15, crop_left: 0 } as VideoGeometry });
    const ids = displayedOutputIds(cueData, new Set([main.id]), main.id);
    const updates = buildMultiCueFitUpdates([cueData], "main", "fill", { fit_mode: "fit", pan_x: 0, crop_left: 0 } as VideoGeometry, new Map([[cueData.id, ids]]));
    expect(ids).toEqual(["main"]);
    expect(updates[0].properties).toEqual({
      geometry_by_output: { main: { fit_mode: "fill", pan_x: 0.15, crop_left: 0 } },
    });
  });

  it("distinguishes uniform, mixed and empty values, including null", () => {
    expect(getValueState([4, 4])).toEqual({ kind: "uniform", value: 4 });
    expect(getValueState([null, null])).toEqual({ kind: "uniform", value: null });
    expect(getValueState([null, 4])).toEqual({ kind: "mixed" });
    expect(getValueState([])).toEqual({ kind: "empty" });
  });

  it("uses true tri-state semantics for mixed booleans", () => {
    expect(getTriState([true, true])).toBe("checked");
    expect(getTriState([false, false])).toBe("unchecked");
    expect(getTriState([true, false])).toBe("mixed");
  });

  it("enables shared tabs only when every selected cue supports that property family", () => {
    expect(getMultiCueCapabilities(["audio", "video"])).toEqual({
      levels: true, audioFade: true, visualFade: false, visualEffects: false, visual: false, outputs: false,
    });
    expect(getMultiCueCapabilities(["video", "image", "camera"])).toEqual({
      levels: false, audioFade: false, visualFade: true, visualEffects: false, visual: true, outputs: true,
    });
    expect(getMultiCueCapabilities(["video"])).toEqual({
      levels: true, audioFade: true, visualFade: true, visualEffects: true, visual: true, outputs: true,
    });
    expect(getMultiCueCapabilities(["video", "text"])).toEqual({
      levels: false, audioFade: false, visualFade: false, visualEffects: false, visual: false, outputs: true,
    });
    expect(getMultiCueCapabilities(["audio", "image"])).toEqual({
      levels: false, audioFade: false, visualFade: false, visualEffects: false, visual: false, outputs: false,
    });
    expect(getMultiCueCapabilities([])).toEqual({
      levels: false, audioFade: false, visualFade: false, visualEffects: false, visual: false, outputs: false,
    });
  });

  it("supports visual effects for a Video and Image selection and clears crossfade with zero", () => {
    const video = cue("video", "video", { crossfade_in_ms: 500, crossfade_out_ms: 800 });
    const image = cue("image", "image", { crossfade_in_ms: 0, crossfade_out_ms: 1000 });
    expect(getMultiCueCapabilities(["video", "image"]).visualEffects).toBe(true);
    expect(getCrossfadeState([video, image], "crossfade_in_ms")).toEqual({ kind: "mixed" });
    expect(getCrossfadeState([image, cue("old", "image")], "crossfade_in_ms")).toEqual({ kind: "uniform", value: null });
    expect([video, image].map((item) => buildCrossfadePatch(item, { crossfade_in_ms: 0 }))).toEqual([
      { crossfade_in_ms: null }, { crossfade_in_ms: null },
    ]);
    expect(buildCrossfadePatch(cue("camera", "camera"), { crossfade_in_ms: 200 })).toEqual({});
  });

  it("edits one color adjustment and preserves each cue's other settings", () => {
    const video = cue("v", "video", { layer_style: { layer: 3, black_bars: true, opacity: 0.6, color_correction: { enabled: true, brightness: 30, saturation: -50 } } });
    const image = cue("i", "image", { layer_style: { layer: 7, black_bars: false, color_correction: { enabled: false, brightness: -15, saturation: 20 } } });
    expect(getMultiColorCorrection([video, image])).toMatchObject({ enabled: null, brightness: null, saturation: null, contrast: 0 });
    expect(buildColorCorrectionPatch(video, { brightness: 0 })).toMatchObject({
      layer_style: { layer: 3, black_bars: true, opacity: 0.6, color_correction: { enabled: true, brightness: 0, saturation: -50 } },
    });
    expect(buildColorCorrectionPatch(image, { brightness: 0 })).toMatchObject({
      layer_style: { layer: 7, black_bars: false, color_correction: { enabled: false, brightness: 0, saturation: 20 } },
    });
    expect(buildColorCorrectionPatch(video, { brightness: 30 })).toEqual({});
    expect(buildColorCorrectionPatch(image, { enabled: true })).toMatchObject({ layer_style: { color_correction: { enabled: true, brightness: -15 } } });
  });

  it("maps semantic audio and visual fades onto each cue schema and sends only dirty keys", () => {
    const cues = [
      cue("a", "audio", { fade_in_ms: 1000, fade_in_curve: "linear", fade_out_ms: null, fade_out_curve: null }),
      cue("v", "video", {
        fade_in_ms: 2000, fade_in_curve: "s_curve", fade_out_ms: null, fade_out_curve: null,
        video_fade_in_ms: 3000, video_fade_in_curve: "exponential", video_fade_out_ms: null, video_fade_out_curve: null,
      }),
      cue("i", "image", { fade_in_ms: 4000, fade_in_curve: "linear", fade_out_ms: null, fade_out_curve: null }),
      cue("c", "camera", { video_fade_in_ms: 5000, video_fade_in_curve: "s_curve", video_fade_out_ms: null, video_fade_out_curve: null }),
    ];

    expect(getCuePropertyState(cues, "color")).toEqual({ kind: "uniform", value: "none" });
    expect(getFadeValueState(cues.slice(0, 2), "audio", "in", "Ms")).toEqual({ kind: "mixed" });
    expect(buildBulkCueUpdates(cues.slice(0, 2), { notes: "show note", audioFadeInMs: 750 })).toEqual([
      { cueId: "a", properties: { notes: "show note", fade_in_ms: 750 } },
      { cueId: "v", properties: { notes: "show note", fade_in_ms: 750 } },
    ]);
    expect(buildBulkCueUpdates(cues.slice(1), { visualFadeOutCurve: "linear" })).toEqual([
      { cueId: "v", properties: { video_fade_out_curve: "linear" } },
      { cueId: "i", properties: { fade_out_curve: "linear" } },
      { cueId: "c", properties: { video_fade_out_curve: "linear" } },
    ]);
  });

  it("keeps dirty fields until reset and rejects stale async selection loads", () => {
    const edited = multiCueDraftReducer({}, { type: "set", field: "pre_wait_ms", value: 1250 });
    expect(multiCueDraftReducer(edited, { type: "set", field: "notes", value: "note" })).toEqual({ pre_wait_ms: 1250, notes: "note" });
    expect(multiCueDraftReducer(edited, { type: "reset" })).toEqual({});
    expect(isCurrentSelectionLoad(true, 4, 4)).toBe(true);
    expect(isCurrentSelectionLoad(true, 3, 4)).toBe(false);
    expect(isCurrentSelectionLoad(false, 4, 4)).toBe(false);
  });

  it("rejects an old Apply completion after an A to B to A selection cycle", () => {
    const firstApplyGeneration = nextGeneration(0);
    const switchedToBGeneration = nextGeneration(firstApplyGeneration);
    const returnedToAGeneration = nextGeneration(switchedToBGeneration);

    expect(isCurrentApplyRequest(firstApplyGeneration, returnedToAGeneration, "A", "A")).toBe(false);
    expect(isCurrentApplyRequest(returnedToAGeneration, returnedToAGeneration, "A", "A")).toBe(true);
  });

  it("blocks dirty fades for live, loading, preloaded or fading cues, but permits common edits", () => {
    const liveStates = ["running", "paused", "loading", "preloaded", "fading"];
    for (const state of liveStates) {
      const liveCue = cue(`cue-${state}`, "audio", { state });
      expect(isCueLiveForFadeEdit(liveCue)).toBe(true);
      expect(shouldBlockFadeApply([liveCue], { audioFadeInMs: 500 })).toBe(true);
      expect(shouldBlockFadeApply([liveCue], { notes: "safe while running" })).toBe(false);
    }

    const loadingFlagCue = cue("loading", "audio", { is_loading: true });
    const readyCue = cue("ready", "audio");
    expect(hasDirtyFadeFields({ audioFadeOutCurve: "linear" })).toBe(true);
    expect(hasDirtyFadeFields({ color: "blue", notes: "shared" })).toBe(false);
    expect(shouldBlockFadeApply([loadingFlagCue], { audioFadeOutCurve: "linear" })).toBe(true);
    expect(shouldBlockFadeApply([readyCue], { audioFadeOutCurve: "linear" })).toBe(false);
  });

  it("honours backend fade editability for a preloaded standby cue without blocking common edits", () => {
    const preloadedStandby = cue("preloaded-video", "video", {
      _bulk_edit: { fade_editable: false },
    });
    const ordinaryStandby = cue("ready-video", "video", {
      _bulk_edit: { fade_editable: true },
    });

    expect(shouldBlockFadeApply([preloadedStandby], { visualFadeInMs: 400 })).toBe(true);
    expect(shouldBlockFadeApply([ordinaryStandby], { visualFadeInMs: 400 })).toBe(false);
    expect(shouldBlockFadeApply([preloadedStandby], { notes: "still safe" })).toBe(false);
  });

  it("refreshes fade capability after live/loading cues become terminal and debounces unchanged state", () => {
    const liveSummary = { id: "cue", state: "running", is_loading: false } as CueSummary;
    const stoppedSummary = { id: "cue", state: "standby", is_loading: false } as CueSummary;
    const live = [{ cueId: "cue", state: "running", isLoading: false, hasTiming: true, summaryRevision: liveSummary }];
    const stopped = [{ cueId: "cue", state: "standby", isLoading: false, hasTiming: false, summaryRevision: stoppedSummary }];

    expect(shouldRefreshFadeCapabilities(live, stopped, ["cue"])).toBe(true);
    expect(shouldRefreshFadeCapabilities(live, stopped, [])).toBe(false);
    expect(shouldRefreshFadeCapabilities(stopped, stopped, ["cue"])).toBe(false);

    const preloadedBefore = { id: "preloaded", state: "standby", is_loading: true } as CueSummary;
    const preloadedAfter = { id: "preloaded", state: "standby", is_loading: true } as CueSummary;
    const stillPreloaded = [{ cueId: "preloaded", state: "standby", isLoading: true, hasTiming: false, summaryRevision: preloadedBefore }];
    expect(shouldRefreshFadeCapabilities(stillPreloaded, stillPreloaded, ["preloaded"])).toBe(false);
    expect(shouldRefreshFadeCapabilities(
      stillPreloaded,
      [{ cueId: "preloaded", state: "standby", isLoading: true, hasTiming: false, summaryRevision: preloadedAfter }],
      ["preloaded"],
    )).toBe(true);
  });

  it("replaces complete capability records without resetting a dirty draft", () => {
    const previousCue = cue("preloaded", "video", { _bulk_edit: { fade_editable: false }, name: "Old name" });
    const refreshedCue = cue("preloaded", "video", { _bulk_edit: { fade_editable: true }, name: "Fresh name" });
    const preloadedSummary = { id: "preloaded", state: "standby", is_loading: true } as CueSummary;
    const stoppedSummary = { id: "preloaded", state: "standby", is_loading: true } as CueSummary;
    const draft = multiCueDraftReducer({}, { type: "set", field: "visualFadeInMs", value: 700 });
    expect(shouldBlockFadeApply([previousCue], draft)).toBe(true);
    expect(shouldRefreshFadeCapabilities(
      [{ cueId: "preloaded", state: "standby", isLoading: true, hasTiming: false, summaryRevision: preloadedSummary }],
      [{ cueId: "preloaded", state: "standby", isLoading: true, hasTiming: false, summaryRevision: stoppedSummary }],
      ["preloaded"],
    )).toBe(true);
    const refreshed = withCapabilityCueRefresh(
      { selectionKey: "preloaded", cues: [previousCue], loading: false, error: null },
      "preloaded",
      [refreshedCue],
    );

    expect(refreshed.cues?.[0]).toMatchObject({ name: "Fresh name", _bulk_edit: { fade_editable: true } });
    expect(draft).toEqual({ visualFadeInMs: 700 });
    expect(shouldBlockFadeApply(refreshed.cues ?? [], draft)).toBe(false);
  });

  it("finds nested cue runtime state and preserves drafts on Apply errors", () => {
    const nested = cue("leaf", "video", { state: "paused" });
    const group = cue("group", "group", { children: [nested] });
    expect(findCueSummaryById([group], "leaf")?.state).toBe("paused");

    const dirtyDraft = { notes: "new note", audioFadeInMs: 600 };
    const failedLoad = withApplyError(
      { selectionKey: "leaf", cues: [nested], loading: false, error: null },
      "leaf",
      "backend rejected update",
    );
    expect(failedLoad.error).toBe("backend rejected update");
    expect(failedLoad.cues).toEqual([nested]);
    expect(multiCueDraftReducer(dirtyDraft, { type: "applyFailed" })).toBe(dirtyDraft);
  });
});
