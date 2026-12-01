import { describe, expect, it } from "vitest";
import { applyNumberDragSnap, canReuseNumberWaveformAsset, composeGroupWaveform, cueSourceWindow, groupAudioSegments, groupDurationMs, numberActionDuration, numberActionLooped, numberActionMaxResizeSpan, numberActionSourceDeltaToTimeline, numberActionTimelineDeltaToSource, numberChildTimelineStartMs, numberDragRange, numberMasterDuration, numberMediaLayoutSignature, numberMediaSourceSignature, numberPreviewItem, numberPreviewSourcePosition, numberPreviewSourceWindow, numberSourceSlicesToAction, numberVisualActions, shouldRetainNumberPreviewAsset, snapNumberTime } from "./numberTimelineModel";
import { mediaSourceMsAtPixel, sourceRangeForTimelinePass, waveformBinAtSourceMs } from "./timelineViewModel";
import { normalizeNumberCueData } from "../Inspector/numberModel";

const child = (id: string, type: "video" | "image", extra: Record<string, unknown> = {}) => ({
  id, cue_type: type, name: id, duration_ms: 4000, file_duration_ms: 5000,
  ...extra,
}) as any;

describe("numberTimelineModel", () => {
  it("maps master slice markers through trim, rate, and loop passes", () => {
    expect(numberSourceSlicesToAction({ markers: [1000, 3000], play_counts: [1, 2, 1] }, 2000, 4000, 2, 2000, true))
      .toEqual({ markers: [500, 1500], play_counts: [1, 1, 1] });
  });
  it("uses the rate-adjusted master clock when mapping trim and slices", () => {
    const cue = {
      id: "n", cue_type: "number", number_master_id: "m", number_action_offsets_ms: {},
      children: [{
        id: "m", cue_type: "audio", name: "master", file_path: "m.wav", file_duration_ms: 5000,
        cached_duration_ms: 5000, duration_ms: 5000, start_time_ms: 2000, end_time_ms: 4000,
        rate: 2, loop_count: 1,
      }],
    } as any;
    const duration = numberMasterDuration(cue);
    expect(duration).toBe(2000);
    expect(numberSourceSlicesToAction({ markers: [3000], play_counts: [1, 1] }, 2000, 4000, 2, duration, true).markers)
      .toEqual([500, 1500]);
  });
  it("reads playback_rate from compact master summaries", () => {
    const cue = {
      id: "n", cue_type: "number", number_master_id: "m", number_action_offsets_ms: {},
      children: [{
        id: "m", cue_type: "audio", name: "master", file_path: "m.wav", file_duration_ms: 5000,
        duration_ms: 5000, start_time_ms: 2000, end_time_ms: 4000, playback_rate: 2, loop_count: 1,
      }],
    } as any;
    expect(numberMasterDuration(cue)).toBe(2000);
  });
  it("round-trips Number trim deltas between timeline and source time at audio rates", () => {
    const fast = { cue_type: "audio", rate: 2 } as any;
    const slow = { cue_type: "audio", rate: 0.5 } as any;
    expect(numberActionTimelineDeltaToSource(fast, 1000)).toBe(2000);
    expect(numberActionSourceDeltaToTimeline(fast, 2000)).toBe(1000);
    expect(numberActionTimelineDeltaToSource(slow, 1000)).toBe(500);
    expect(numberActionSourceDeltaToTimeline(slow, 500)).toBe(1000);
  });
  it("includes audio actions and snaps to nearby master/action edges", () => {
    const cue = { number_master_id: "master", number_action_offsets_ms: { a: 1000 }, children: [
      child("master", "video", { duration_ms: 5000, file_duration_ms: 5000 }),
      { ...child("a", "video"), cue_type: "audio" },
    ] } as any;
    expect(numberVisualActions(cue).map((a) => a.id)).toEqual(["a"]);
    expect(snapNumberTime(995, 5000, [1000, 2200], 20)).toBe(1000);
    expect(snapNumberTime(-5, 5000, [], 20)).toBe(0);
    expect(snapNumberTime(3100, 5000, [3000], 20)).toBe(3100);
  });
  it("uses the master duration and clips overlapping visual actions", () => {
    const cue = { number_master_id: "master", number_action_offsets_ms: { v: 3000, i: 1000 }, children: [
      child("master", "video", { duration_ms: 10000, file_duration_ms: 10000 }),
      child("v", "video", { start_time_ms: 1000, end_time_ms: 9000 }),
      child("i", "image", { display_duration_ms: 2000 }),
    ] } as any;
    expect(numberMasterDuration(cue)).toBe(10000);
    expect(numberVisualActions(cue).map((a) => [a.id, a.timeline_start_ms, a.timeline_end_ms])).toEqual([
      ["v", 3000, 10000], ["i", 1000, 3000],
    ]);
  });

  it("converts a trimmed video into a duration", () => {
    expect(numberActionDuration(child("v", "video", { start_time_ms: 500, end_time_ms: 2500 }), 5000)).toBe(2000);
    expect(numberActionDuration(child("i", "image", { display_duration_ms: null }), 5000)).toBe(5000);
    expect(numberActionDuration({ ...child("g", "image"), cue_type: "group", duration_ms: 3200 } as any, 5000)).toBe(3200);
  });

  it("extends a looping action to the Number and keeps a non-looping action finite", () => {
    const cue = { number_master_id: "master", number_action_offsets_ms: { short: 1000, loop: 1500 }, children: [
      child("master", "video", { duration_ms: 10000, file_duration_ms: 10000 }),
      child("short", "video", { file_duration_ms: 2500 }),
      child("loop", "video", { file_duration_ms: 2500, loop_count: 4294967295 }),
    ] } as any;
    expect(numberVisualActions(cue).map((action) => [action.id, action.timeline_start_ms, action.timeline_end_ms, action.looped])).toEqual([
      ["short", 1000, 3500, false], ["loop", 1500, 10000, true],
    ]);
    expect(numberActionLooped(cue.children[2])).toBe(true);
    expect(numberPreviewSourcePosition(numberVisualActions(cue)[1], 4000)).toBe(0);
  });

  it("limits finite repeats to their full trimmed passes and preserves infinite repeats", () => {
    const master = child("master", "video", { cue_type: "audio", duration_ms: 20_000, file_duration_ms: 20_000 });
    const trimmed = child("trimmed", "video", {
      cue_type: "audio", file_duration_ms: 12_000, start_time_ms: 2_000,
      end_time_ms: 4_000, loop_count: 2,
    });
    const fullFile = child("full", "video", { cue_type: "audio", file_duration_ms: 2_000, loop_count: 1 });
    const once = child("once", "video", { cue_type: "audio", file_duration_ms: 2_000, loop_count: 0 });
    const infinite = child("infinite", "video", { cue_type: "audio", file_duration_ms: 2_000, loop_count: 0xffff_ffff });
    const cue = { number_master_id: "master", number_action_offsets_ms: { trimmed: 1_000 }, children: [master, trimmed, fullFile, once, infinite] } as any;
    const actions = Object.fromEntries(numberVisualActions(cue).map((action) => [action.id, action]));

    expect([actions.trimmed.timeline_start_ms, actions.trimmed.timeline_end_ms]).toEqual([1_000, 7_000]);
    expect([actions.full.timeline_start_ms, actions.full.timeline_end_ms]).toEqual([0, 4_000]);
    expect([actions.once.timeline_start_ms, actions.once.timeline_end_ms]).toEqual([0, 2_000]);
    expect([actions.infinite.timeline_start_ms, actions.infinite.timeline_end_ms]).toEqual([0, 20_000]);
    expect(numberPreviewSourcePosition(actions.trimmed, 2_999)).toBe(3_999);
    expect(numberPreviewSourcePosition(actions.trimmed, 3_000)).toBe(2_000);
    expect(numberPreviewSourcePosition(actions.trimmed, 5_000)).toBe(2_000);
    expect(numberPreviewSourcePosition(actions.trimmed, 6_999)).toBe(3_999);
    expect(actions.trimmed.timeline_end_ms).toBeLessThan(20_000);
  });

  it("maps serialized trim windows and finite repeat passes into reused full-file peaks", () => {
    const peaks = [1, 1, 1, 1, 1, 1, 0, 0, 0, 0];
    const waveform = { peaks, rms: peaks, file_duration_s: 10 };
    const cachedAsset = { cueId: "action", filePath: "audio.wav", waveform };
    const cases = [
      { trim: { start_time_ms: null, end_time_ms: 6_000 }, passEndBins: [5, 3] },
      { trim: { start_time_ms: 6_000, end_time_ms: null }, passEndBins: [9, 9, 7] },
      { trim: { start_time_ms: 2_000, end_time_ms: 6_000 }, passEndBins: [5, 5, 3] },
    ];

    for (const { trim, passEndBins } of cases) {
      const actionCue = {
        id: "action", cue_type: "audio", name: "action", cached_duration_ms: 10_000,
        loop_count: 2, ...trim,
      } as any;
      const cue = {
        number_master_id: "master", number_action_offsets_ms: { action: 0 },
        children: [
          { id: "master", cue_type: "audio", name: "master", cached_duration_ms: 10_000 },
          actionCue,
        ],
      } as any;
      const source = cueSourceWindow(actionCue);
      const onePassMs = source.endMs - source.startMs;
      const masterMs = numberMasterDuration(cue);
      const action = numberVisualActions(cue)[0];
      expect(action.timeline_end_ms).toBe(Math.min(masterMs, onePassMs * 3));

      const sampledBins: number[] = [];
      for (let passStart = 0; passStart < action.timeline_end_ms!; passStart += onePassMs) {
        const passEnd = Math.min(action.timeline_end_ms!, passStart + onePassMs);
        const passSource = sourceRangeForTimelinePass(passStart, passEnd, source.startMs, source.endMs);
        const sourceMs = mediaSourceMsAtPixel(999, 1000, passStart, passEnd, passStart, passEnd, passSource.startMs, passSource.endMs);
        sampledBins.push(waveformBinAtSourceMs(sourceMs, waveform.file_duration_s * 1000, peaks.length));
      }
      expect(sampledBins).toEqual(passEndBins);
      expect(canReuseNumberWaveformAsset(cachedAsset, "action", "audio.wav")).toBe(true);
      expect(cachedAsset.waveform).toBe(waveform);
    }
  });

  it("ends a trimmed Number Video action after its finite Time-tab repeats", () => {
    const master = child("master", "video", { cue_type: "audio", duration_ms: 20_000, file_duration_ms: 20_000 });
    const finite = child("finite-video", "video", {
      file_duration_ms: 12_000, start_time_ms: 2_000, end_time_ms: 4_000,
      loop_count: 2,
    });
    const infinite = child("infinite-video", "video", {
      file_duration_ms: 12_000, start_time_ms: 2_000, end_time_ms: 4_000,
      loop_count: 0xffff_ffff,
    });
    const cue = { number_master_id: "master", number_action_offsets_ms: { "finite-video": 1_000 }, children: [master, finite, infinite] } as any;
    const actions = Object.fromEntries(numberVisualActions(cue).map((action) => [action.id, action]));

    expect([actions["finite-video"].timeline_start_ms, actions["finite-video"].timeline_end_ms]).toEqual([1_000, 7_000]);
    expect(actions["finite-video"].timeline_end_ms).toBeLessThan(numberMasterDuration(cue));
    expect(numberPreviewSourcePosition(actions["finite-video"], 2_999)).toBe(3_999);
    expect(numberPreviewSourcePosition(actions["finite-video"], 3_000)).toBe(2_000);
    expect(numberPreviewSourcePosition(actions["finite-video"], 5_000)).toBe(2_000);
    expect(numberPreviewSourcePosition(actions["finite-video"], 6_999)).toBe(3_999);
    expect(actions["infinite-video"].timeline_end_ms).toBe(20_000);
  });

  it("uses cropped source bounds for a manual preview loop", () => {
    const action = child("loop", "video", { start_time_ms: 1200, end_time_ms: 3200, loop_count: 4294967295 });
    expect(numberPreviewSourceWindow(action)).toEqual({ startMs: 1200, endMs: 3200 });
    expect(numberPreviewSourcePosition({ ...action, timeline_start_ms: 500, looped: true }, 2600)).toBe(1300);
    expect(numberPreviewSourcePosition({ ...action, timeline_start_ms: 500, looped: true }, 3700)).toBe(2400);
  });

  it("retains a decoded layer while the next layer is loading", () => {
    expect(shouldRetainNumberPreviewAsset("next", "previous", "asset://previous")).toBe(true);
    expect(shouldRetainNumberPreviewAsset("next", "next", "asset://next")).toBe(false);
    expect(shouldRetainNumberPreviewAsset("next", "previous", null)).toBe(false);
    expect(shouldRetainNumberPreviewAsset(null, "previous", "asset://previous")).toBe(false);
  });

  it("reuses Number source waveforms across edits and trims, but invalidates changed sources", () => {
    const waveform = { peaks: [0.5], rms: [0.2], file_duration_s: 1 };
    const asset = { cueId: "audio-a", filePath: "media/a.wav", sourceRevision: "rev-1", waveform };
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "media/a.wav", "rev-1")).toBe(true);
    // Trim and offset are not inputs to the source waveform cache key.
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "media/a.wav", "rev-1")).toBe(true);
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "media/a.wav", "rev-2")).toBe(false);
    expect(canReuseNumberWaveformAsset(asset, "audio-b", "media/a.wav", "rev-1")).toBe(false);
  });

  it("keeps the Number source signature stable for identity and playback-only edits", () => {
    const cue = {
      id: "number-a", number_master_id: "master", number_action_offsets_ms: { video: 500 },
      children: [
        { ...child("master", "video"), file_path: "master.mp4", media_source_revision: "m1" },
        { ...child("video", "video"), file_path: "video.mp4", media_source_revision: "v1" },
      ],
    } as any;
    const source = numberMediaSourceSignature(cue.children);
    const initialLayout = numberMediaLayoutSignature(cue);
    const presentationEdit = {
      ...cue,
      children: cue.children.map((item: any) => ({ ...item, name: "Renamed", is_disabled: true, continue_mode: "manual" })),
    };
    expect(numberMediaSourceSignature(presentationEdit.children)).toBe(source);
    expect(numberMediaLayoutSignature(presentationEdit)).toBe(initialLayout);

    const replaced = { ...cue, children: cue.children.map((item: any) => item.id === "video" ? { ...item, media_source_revision: "v2" } : item) };
    expect(numberMediaSourceSignature(replaced.children)).not.toBe(source);
    expect(numberMediaSourceSignature(cue.children.map((item: any) => item.id === "video" ? { ...item, id: "video-b" } : item))).not.toBe(source);
    expect(numberMediaSourceSignature(cue.children.map((item: any) => item.id === "video" ? { ...item, file_path: "replacement.mp4" } : item))).not.toBe(source);
    expect(numberMediaSourceSignature(cue.children.map((item: any) => item.id === "video" ? { ...item, cue_type: "audio" } : item))).not.toBe(source);
  });

  it("tracks trim, offset, group mode, repeats, and slices as layout changes", () => {
    const cue = {
      id: "number-a", number_master_id: "master", number_action_offsets_ms: { child: 100 },
      children: [{ ...child("child", "video"), file_path: "child.mp4", media_source_revision: "v1", start_time_ms: 0, end_time_ms: 4000 }],
    } as any;
    const source = numberMediaSourceSignature(cue.children);
    const layout = numberMediaLayoutSignature(cue);
    const changed = (edit: Record<string, unknown>) => ({
      ...cue,
      ...edit,
      children: cue.children.map((item: any) => ({ ...item, ...((edit.children as any[])?.[0] ?? {}) })),
    });
    const trimmed = changed({ children: [{ end_time_ms: 3000 }] });
    expect(numberMediaSourceSignature(trimmed.children)).toBe(source);
    expect(numberMediaLayoutSignature(trimmed)).not.toBe(layout);
    const activeProfile = {
      enabled: true, mode: "peak", target_db: -1, peak_limit_db: -1, gain_db: 4,
      measured_peak_db: -5, measured_true_peak_db: -4, measured_lufs: null,
      source_revision: "v1", start_time_ms: 0, end_time_ms: 4000, rate: 1, limited: false,
    };
    const normalized = { ...cue, children: [{ ...cue.children[0], normalization: activeProfile }] };
    expect(numberMediaSourceSignature(normalized.children)).toBe(source);
    expect(numberMediaLayoutSignature(normalized)).not.toBe(layout);
    expect(numberMediaLayoutSignature({ ...cue, number_action_offsets_ms: { child: 200 } })).not.toBe(layout);

    const groupCue = { ...cue, children: [{ ...cue.children[0], cue_type: "group", group_mode: "simultaneous" }] };
    const groupLayout = numberMediaLayoutSignature(groupCue);
    expect(numberMediaLayoutSignature({ ...groupCue, children: [{ ...groupCue.children[0], group_mode: "sequential" }] })).not.toBe(groupLayout);
    expect(numberMediaLayoutSignature({ ...groupCue, children: [{ ...groupCue.children[0], loop_count: 2 }] })).not.toBe(groupLayout);
    expect(numberMediaLayoutSignature({ ...groupCue, children: [{ ...groupCue.children[0], slices: { markers: [500], play_counts: [1, 2] } }] })).not.toBe(groupLayout);
  });

  it("invalidates rapid trim, offset, and reorder layouts while reusing unchanged waveform data", () => {
    const waveform = { peaks: [0.4], rms: [0.2], file_duration_s: 1 };
    const asset = { cueId: "audio-a", filePath: "a.wav", sourceRevision: "r1", waveform };
    const cue = {
      id: "number-a", number_master_id: "audio-a", number_action_offsets_ms: { image: 100 },
      children: [
        { id: "audio-a", cue_type: "audio", file_path: "a.wav", media_source_revision: "r1", start_time_ms: 0, end_time_ms: 1000, duration_ms: 1000 },
        { id: "image", cue_type: "image", file_path: "still.png", display_duration_ms: 500 },
      ],
    } as any;
    const base = numberMediaLayoutSignature(cue);
    const trimmed = { ...cue, children: [{ ...cue.children[0], end_time_ms: 800 }, cue.children[1]] };
    const moved = { ...trimmed, number_action_offsets_ms: { image: 250 } };
    const reordered = { ...moved, children: [...moved.children].reverse() };
    expect([trimmed, moved, reordered].every((layout) => numberMediaLayoutSignature(layout) !== base)).toBe(true);
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "a.wav", "r1")).toBe(true);
  });

  it("bounds a resize to the available source span", () => {
    expect(numberDragRange("end", 1000, 3000, 9000, 10000, 2500)).toEqual({ startMs: 1000, endMs: 3500 });
    expect(numberDragRange("start", 1000, 5000, -1000, 10000, 2500)).toEqual({ startMs: 2500, endMs: 5000 });
  });

  it("resizes images against the Number clock and keeps a usable minimum span", () => {
    const master = child("master", "video", { duration_ms: 92_000, file_duration_ms: 92_000 });
    const image = child("image", "image", { duration_ms: null, file_duration_ms: null, display_duration_ms: null });
    const cue = { number_master_id: "master", number_action_offsets_ms: { image: 80_000 }, children: [master, image] } as any;
    const action = numberVisualActions(cue)[0];
    expect(action.timeline_end_ms).toBe(92_000); // null duration resets to master span

    const imageMaxSpan = numberActionMaxResizeSpan(action, numberMasterDuration(cue));
    expect(imageMaxSpan).toBe(92_000);
    expect(numberActionMaxResizeSpan(child("video", "video", { file_duration_ms: 5000, start_time_ms: 1000 }) as any, 92_000))
      .toBe(4000);
    const resizedEnd = numberDragRange("end", 80_000, 92_000, 90_000, 92_000, imageMaxSpan, 100);
    expect(resizedEnd).toEqual({ startMs: 80_000, endMs: 90_000 });
    expect(numberDragRange("end", 80_000, 90_000, 92_000, 92_000, imageMaxSpan, 100))
      .toEqual({ startMs: 80_000, endMs: 92_000 });
    expect(numberDragRange("start", 80_000, 92_000, 85_000, 92_000, imageMaxSpan, 100))
      .toEqual({ startMs: 85_000, endMs: 92_000 });
    expect(numberDragRange("move", 80_000, 92_000, 40_000, 92_000, imageMaxSpan, 100))
      .toEqual({ startMs: 40_000, endMs: 52_000 });

    // A finite duration can grow, and even a legacy zero duration can recover.
    expect(numberDragRange("end", 80_000, 85_000, 90_000, 92_000, imageMaxSpan, 100))
      .toEqual({ startMs: 80_000, endMs: 90_000 });
    expect(numberDragRange("end", 80_000, 80_000, 80_000, 92_000, imageMaxSpan, 100))
      .toEqual({ startMs: 80_000, endMs: 80_100 });
    expect(numberDragRange("end", 0, 0, 0, 50, 50, Math.min(100, 50)))
      .toEqual({ startMs: 0, endMs: 50 });

    // The live canvas snaps within 1.38s (9px / 600px) of the adjacent edge.
    // Its post-snap minimum clamp must survive commit without a second snap.
    const dragProposed = numberDragRange("end", 80_000, 80_100, 80_050, 92_000, imageMaxSpan, 100);
    const draggedSnap = snapNumberTime(dragProposed.endMs, 92_000, [80_000], 1380);
    const postSnap = applyNumberDragSnap("end", dragProposed, { startMs: 80_000, endMs: draggedSnap });
    const finalRange = numberDragRange("end", dragProposed.startMs, dragProposed.endMs, postSnap.endMs, 92_000, imageMaxSpan, 100);
    expect(finalRange).toEqual({ startMs: 80_000, endMs: 80_100 });
    // The commit handler stores this final range directly; it must not snap it again.
    expect(finalRange.endMs - finalRange.startMs).toBeGreaterThan(0);

    // Resize writes a finite duration; null remains the reset/infinite value.
    const saved = { ...image, display_duration_ms: resizedEnd.endMs - resizedEnd.startMs };
    const serverEcho = normalizeNumberCueData({ ...cue, children: [master, saved] } as any);
    expect(numberVisualActions(serverEcho as any)[0].timeline_end_ms).toBe(90_000);
    const resetEcho = normalizeNumberCueData({ ...cue, children: [master, { ...saved, display_duration_ms: null }] } as any);
    expect(numberVisualActions(resetEcho as any)[0].timeline_end_ms).toBe(92_000);
  });

  it("defaults omitted action offsets to zero", () => {
    const cue = { number_master_id: "master", children: [
      child("master", "video", { duration_ms: 10000, file_duration_ms: 10000 }),
      child("v", "video"),
    ] } as any;

    expect(numberVisualActions(cue).map((action) => [action.id, action.timeline_start_ms])).toEqual([["v", 0]]);
  });

  it("uses cached duration from raw get_cue child serialization", () => {
    const cue = { number_master_id: "master", children: [
      child("master", "video", { duration_ms: undefined, file_duration_ms: null, cached_duration_ms: 2500 }),
    ] } as any;
    expect(numberMasterDuration(cue)).toBe(2500);
  });

  it("uses the effective source range for a trimmed Audio master and restores full duration when trim is removed", () => {
    const audioMaster = (trim: Record<string, unknown> = {}) => ({
      id: "master", cue_type: "audio", name: "master", cached_duration_ms: 10_000, ...trim,
    });
    const numberWith = (master: ReturnType<typeof audioMaster>) => ({ number_master_id: "master", children: [master] } as any);

    // No trim, start only, end only, and both edges. The same source window
    // drives the timeline width and maps waveform/seek positions to the file.
    for (const [trim, duration, sourceStart, sourceEnd] of [
      [{}, 10_000, 0, 10_000],
      [{ start_time_ms: 2_000 }, 8_000, 2_000, 10_000],
      [{ end_time_ms: 7_000 }, 7_000, 0, 7_000],
      [{ start_time_ms: 2_000, end_time_ms: 7_000 }, 5_000, 2_000, 7_000],
    ] as const) {
      const master = audioMaster(trim);
      expect(numberMasterDuration(numberWith(master))).toBe(duration);
      expect(cueSourceWindow(master as any)).toEqual({ startMs: sourceStart, endMs: sourceEnd });
    }
    const trimmed = audioMaster({ start_time_ms: 2_000, end_time_ms: 7_000 });
    expect(numberMasterDuration(numberWith(audioMaster()))).toBe(10_000);
    expect(numberMasterDuration(numberWith(trimmed))).toBe(5_000);

    const repeatedMaster = {
      ...audioMaster({ start_time_ms: 30_000, end_time_ms: 130_000 }),
      cached_duration_ms: 180_000,
      loop_count: 2,
    };
    expect(numberMasterDuration(numberWith(repeatedMaster))).toBe(300_000);
    expect(cueSourceWindow(repeatedMaster as any)).toEqual({ startMs: 30_000, endMs: 130_000 });
    expect(numberActionLooped(repeatedMaster as any)).toBe(true);

    const serializedFullFileMaster = {
      id: "master", cue_type: "audio", name: "master", file_duration_ms: 10_000,
      duration_ms: 30_000, loop_count: 2,
    };
    expect(numberMasterDuration(numberWith(serializedFullFileMaster as any))).toBe(30_000);
    const effectiveSummaryMaster = {
      id: "master", cue_type: "audio", name: "master", duration_ms: 30_000,
      loop_count: 2,
    };
    expect(numberMasterDuration(numberWith(effectiveSummaryMaster as any))).toBe(30_000);
  });

  it("wraps the Number video master preview source at finite repeat boundaries", () => {
    const master = child("master", "video", {
      duration_ms: 300_000, file_duration_ms: 180_000,
      start_time_ms: 30_000, end_time_ms: 130_000, loop_count: 2,
    });
    const cue = { id: "number", number_master_id: "master", children: [master] } as any;
    const item = numberPreviewItem(cue, 0)!;

    expect(item.looped).toBe(true);
    expect(item.timeline_end_ms).toBe(300_000);
    expect(numberPreviewSourcePosition(item, 99_999)).toBe(129_999);
    expect(numberPreviewSourcePosition(item, 100_000)).toBe(30_000);
    expect(numberPreviewSourcePosition(item, 200_000)).toBe(30_000);
  });

  it("maps Number-clock playhead positions to the trimmed Audio master source range", () => {
    const master = {
      id: "master", cue_type: "audio", name: "master", cached_duration_ms: 10_000,
      start_time_ms: 2_000, end_time_ms: 7_000,
    } as any;
    const source = cueSourceWindow(master);
    const numberDuration = numberMasterDuration({ number_master_id: "master", children: [master] } as any);
    expect(numberDuration).toBe(5_000);
    expect([0, 500, 1000].map((x) => mediaSourceMsAtPixel(
      x, 1000, 0, numberDuration, 0, numberDuration, source.startMs, source.endMs,
    ))).toEqual([2_000, 4_500, 7_000]);
  });

  it("reuses full-file waveform assets across trim edits but invalidates them when cue or file changes", () => {
    const waveform = { peaks: [0.1, 0.2], rms: [0.05, 0.1], file_duration_s: 2 };
    const asset = { cueId: "audio-a", filePath: "media/a.wav", waveform };
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "media/a.wav")).toBe(true);
    expect(canReuseNumberWaveformAsset(asset, "audio-a", "media/replaced.wav")).toBe(false);
    expect(canReuseNumberWaveformAsset(asset, "audio-b", "media/a.wav")).toBe(false);
    expect(canReuseNumberWaveformAsset({ ...asset, waveform: null }, "audio-a", "media/a.wav")).toBe(false);
    expect(canReuseNumberWaveformAsset(asset, "audio-a", null)).toBe(false);
  });

  it("recomposes a Group waveform from the reused full-file asset after a trim edit", () => {
    const waveform = { peaks: [0.1, 0.2, 0.3, 0.4], rms: [0.01, 0.02, 0.03, 0.04], file_duration_s: 4 };
    const assets = { a: waveform };
    const makeGroup = (start: number, end: number) => ({
      id: "group", cue_type: "group", group_mode: "simultaneous", duration_ms: null,
      children: [{ id: "a", cue_type: "audio", name: "a", cached_duration_ms: 4_000, start_time_ms: start, end_time_ms: end }],
    } as any);
    const first = composeGroupWaveform(makeGroup(0, 2_000), assets, 2)!;
    const afterTrim = composeGroupWaveform(makeGroup(2_000, 4_000), assets, 2)!;
    expect(first.peaks).toEqual([0.1, 0.2]);
    expect(afterTrim.peaks).toEqual([0.3, 0.4]);
    expect(afterTrim.file_duration_s).toBe(2);
    const normalized = composeGroupWaveform(makeGroup(0, 2_000), assets, 2, { a: 0.5 })!;
    expect(normalized.peaks).toEqual([0.05, 0.1]);
    expect(assets.a.peaks).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it("repeats a trimmed Number action across the Number duration using only its source span", () => {
    const master = child("master", "video", { cue_type: "audio", duration_ms: 10_000, file_duration_ms: 10_000 });
    const loop = child("loop", "video", {
      cue_type: "audio", cached_duration_ms: 10_000, start_time_ms: 2_000,
      end_time_ms: 3_000, loop_count: 4294967295,
    });
    const cue = { number_master_id: "master", children: [master, loop] } as any;
    const action = numberVisualActions(cue)[0];
    expect(numberActionDuration(action, 10_000)).toBe(1_000);
    expect([action.timeline_start_ms, action.timeline_end_ms, action.looped]).toEqual([0, 10_000, true]);
    expect(numberPreviewSourceWindow(action)).toEqual({ startMs: 2_000, endMs: 3_000 });
  });

  it("moves a block without changing its duration", () => {
    expect(numberDragRange("move", 1000, 3000, 1500, 5000)).toEqual({ startMs: 1500, endMs: 3500 });
    expect(numberDragRange("move", 1000, 3000, -500, 5000)).toEqual({ startMs: 0, endMs: 2000 });
    expect(numberDragRange("move", 1000, 3000, 4900, 5000)).toEqual({ startMs: 3000, endMs: 5000 });
  });

  it("trims only the selected edge", () => {
    expect(numberDragRange("start", 1000, 3000, 1800, 5000)).toEqual({ startMs: 1800, endMs: 3000 });
    expect(numberDragRange("end", 1000, 3000, 2200, 5000)).toEqual({ startMs: 1000, endMs: 2200 });
  });

  it("does not let snapping move the opposite trim edge", () => {
    expect(applyNumberDragSnap("start", { startMs: 1800, endMs: 3000 }, { startMs: 2000, endMs: 2800 })).toEqual({ startMs: 2000, endMs: 3000 });
    expect(applyNumberDragSnap("end", { startMs: 1000, endMs: 2200 }, { startMs: 800, endMs: 2000 })).toEqual({ startMs: 1000, endMs: 2000 });
    expect(applyNumberDragSnap("move", { startMs: 1800, endMs: 3800 }, { startMs: 2000, endMs: 4000 })).toEqual({ startMs: 2000, endMs: 4000 });
  });

  it("uses the Number timeline offset as a nested child's displayed Pre-Wait", () => {
    const cue = { number_master_id: "master", number_action_offsets_ms: { action: 1250 }, children: [
      child("master", "video"), child("action", "image"),
    ] } as any;
    expect(numberChildTimelineStartMs(cue, "master")).toBe(0);
    expect(numberChildTimelineStartMs(cue, "action")).toBe(1250);
    expect(numberChildTimelineStartMs(cue, "missing")).toBeNull();
  });

  it("chooses the last active visual action and falls back to a visual master", () => {
    const cue = { number_master_id: "master", number_action_offsets_ms: { first: 500, second: 800 }, children: [
      child("master", "video", { duration_ms: 5000, file_duration_ms: 5000 }),
      child("first", "video", { start_time_ms: 100, end_time_ms: 2100 }),
      child("second", "image", { display_duration_ms: 1600 }),
    ] } as any;
    expect(numberPreviewItem(cue, 100)).toMatchObject({ id: "master" });
    expect(numberPreviewItem(cue, 900)).toMatchObject({ id: "second" });
    expect(numberPreviewItem(cue, 3000)).toMatchObject({ id: "master" });
    expect(numberPreviewSourcePosition(numberPreviewItem(cue, 900)!, 900)).toBe(100);
    const video = numberPreviewItem(cue, 600);
    expect(video?.id).toBe("first");
    expect(numberPreviewSourcePosition(video!, 1600)).toBe(1200);
  });

  it("does not invent a visual preview for an audio-only Number", () => {
    const cue = { number_master_id: "master", children: [
      { ...child("master", "video"), cue_type: "audio" },
    ] } as any;
    expect(numberPreviewItem(cue, 0)).toBeNull();
  });

  it("lays out Group audio children on a sequential Number track", () => {
    const group = {
      id: "group", cue_type: "group", group_mode: "sequential", pre_wait_ms: 100, post_wait_ms: 200,
      duration_ms: 3500, children: [
        { ...child("a", "video", { cue_type: "audio", duration_ms: 1000, file_duration_ms: 1000, pre_wait_ms: 50, post_wait_ms: 25 }) },
        { ...child("b", "video", { cue_type: "audio", duration_ms: 2000, file_duration_ms: 2000, pre_wait_ms: 75, post_wait_ms: 0 }) },
      ],
    } as any;
    expect(groupAudioSegments(group)).toMatchObject([
      { cueId: "a", startMs: 150, endMs: 1150 },
      { cueId: "b", startMs: 1250, endMs: 3250 },
    ]);
  });

  it("uses trim bounds from raw Number children for Group timing", () => {
    // get_cue(Number) returns nested media in its serialized form: there is
    // cached_duration_ms, not CueSummary.duration_ms. This is the exact data
    // shape used by the Number timeline after an individual Cue trim.
    const group = {
      id: "group", cue_type: "group", group_mode: "sequential", duration_ms: null,
      children: [
        { id: "a", cue_type: "audio", name: "a", cached_duration_ms: 10_000, start_time_ms: 1_000, end_time_ms: 3_000, pre_wait_ms: 0, post_wait_ms: 0 },
        { id: "b", cue_type: "audio", name: "b", cached_duration_ms: 8_000, start_time_ms: 2_000, end_time_ms: 5_000, pre_wait_ms: 0, post_wait_ms: 0 },
      ],
    } as any;
    expect(groupDurationMs(group)).toBe(5_000);
    expect(groupAudioSegments(group)).toMatchObject([
      { cueId: "a", startMs: 0, endMs: 2_000, sourceStartMs: 1_000, sourceEndMs: 3_000 },
      { cueId: "b", startMs: 2_000, endMs: 5_000, sourceStartMs: 2_000, sourceEndMs: 5_000 },
    ]);
  });

  it("derives a Group master duration when its summary omits duration", () => {
    const group = {
      id: "group", cue_type: "group", group_mode: "sequential", pre_wait_ms: 100, post_wait_ms: 200,
      duration_ms: null, children: [
        child("a", "video", { cue_type: "audio", duration_ms: 1000, file_duration_ms: 1000, pre_wait_ms: 50, post_wait_ms: 25 }),
        child("b", "video", { cue_type: "audio", duration_ms: 2000, file_duration_ms: 2000, pre_wait_ms: 75, post_wait_ms: 0 }),
      ],
    } as any;
    expect(groupDurationMs(group)).toBe(3450);
    expect(numberMasterDuration({ number_master_id: "group", children: [group] } as any)).toBe(3450);
  });

  it("combines overlapping Group waveforms without losing silent gaps", () => {
    const group = {
      id: "group", cue_type: "group", group_mode: "simultaneous", pre_wait_ms: 0, post_wait_ms: 0,
      duration_ms: 1000, children: [child("a", "video", { cue_type: "audio", duration_ms: 1000, file_duration_ms: 1000 })],
    } as any;
    const waveform = { peaks: [0.5, 0.25], rms: [0.2, 0.1], file_duration_s: 1 };
    const combined = composeGroupWaveform(group, { a: waveform }, 4)!;
    expect(combined.peaks).toEqual([0.5, 0.5, 0.25, 0.25]);
    expect(combined.rms).toEqual([0.2, 0.2, 0.1, 0.1]);
  });

  it("samples the trimmed source range in a raw Number Group waveform", () => {
    const group = {
      id: "group", cue_type: "group", group_mode: "simultaneous", duration_ms: null,
      children: [{ id: "a", cue_type: "audio", name: "a", cached_duration_ms: 4000, start_time_ms: 1000, end_time_ms: 3000 }],
    } as any;
    const combined = composeGroupWaveform(group, {
      a: { peaks: [0.1, 0.2, 0.3, 0.4], rms: [0.01, 0.02, 0.03, 0.04], file_duration_s: 4 },
    }, 2)!;
    expect(combined.file_duration_s).toBe(2);
    expect(combined.peaks).toEqual([0.2, 0.3]);
    expect(combined.rms).toEqual([0.02, 0.03]);
  });

  it("composes a Group waveform when its stored duration is absent", () => {
    const group = {
      id: "group", cue_type: "group", group_mode: "simultaneous", duration_ms: null,
      children: [child("a", "video", { cue_type: "audio", duration_ms: 1000, file_duration_ms: 1000 })],
    } as any;
    const combined = composeGroupWaveform(group, {
      a: { peaks: [0.75], rms: [0.4], file_duration_s: 1 },
    }, 2)!;
    expect(combined.file_duration_s).toBe(1);
    expect(combined.peaks).toEqual([0.75, 0.75]);
  });

});
