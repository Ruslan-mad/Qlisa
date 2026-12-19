import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as commands from "../../lib/commands";
import type { NormalizationProfile } from "../../lib/types";
import { useNormalizationQueue } from "../../stores/normalizationQueue";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { DEFAULT_NORMALIZATION_OPTIONS, type NormalizationCue } from "./normalizationModel";
import { quickNormalizationRequests, quickNormalizationStatus, toggleCueNormalization } from "./normalizationQueueRunner";

vi.mock("../../lib/commands", () => ({
  analyzeAudioNormalization: vi.fn(),
  cancelAudioNormalization: vi.fn(),
  getCue: vi.fn(),
  updateCue: vi.fn(),
}));

const profile: NormalizationProfile = {
  enabled: true, mode: "lufs", target_db: -18, peak_limit_db: -1, gain_db: 5,
  measured_peak_db: -8, measured_true_peak_db: -7, measured_lufs: -23,
  source_revision: "rev", start_time_ms: null, end_time_ms: null, rate: 1, limited: true,
};

function cue(id: string, normalization?: NormalizationProfile): NormalizationCue {
  return { id, cue_type: "audio", name: id, file_path: id + ".wav", media_source_revision: "rev", normalization };
}

describe("normalization quick action", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    let nextId = 0;
    vi.stubGlobal("crypto", { randomUUID: () => String(++nextId) });
    useNormalizationQueue.setState({ jobs: [] });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("restores only missing profiles and uses peak 99% when the profile is absent or stale", () => {
    const active = cue("active", profile);
    const disabled = cue("disabled", { ...profile, enabled: false });
    const stale = cue("stale", { ...profile, rate: 1.25 });
    const absent = cue("absent");
    expect(quickNormalizationStatus([active, disabled, stale, absent], [])).toBe("partial");
    expect(quickNormalizationRequests([active, disabled, stale, absent])).toEqual([
      { cue: disabled, request: profile },
      { cue: stale, request: DEFAULT_NORMALIZATION_OPTIONS },
      { cue: absent, request: DEFAULT_NORMALIZATION_OPTIONS },
    ]);
  });

  it("disables all active profiles and preserves their saved measurements and settings", () => {
    const first = cue("first", profile);
    const second = cue("second", { ...profile, mode: "peak", target_db: -3 });
    expect(quickNormalizationStatus([first, second], [])).toBe("on");
    expect(quickNormalizationRequests([first, second])).toEqual([
      { cue: first, request: { ...profile, enabled: false } },
      { cue: second, request: { ...second.normalization, enabled: false } },
    ]);
    const afterUndo = [first, { ...second, normalization: { ...second.normalization!, enabled: false } }];
    expect(quickNormalizationStatus(afterUndo, [])).toBe("partial");
  });

  it("coalesces repeated clicks, runs the refresh after selection changes, and skips analysis for a current saved profile", async () => {
    const disabled = cue("disabled", { ...profile, enabled: false });
    const other = cue("other");
    let live = disabled;
    vi.mocked(commands.getCue).mockImplementation(async () => live as Awaited<ReturnType<typeof commands.getCue>>);
    vi.mocked(commands.updateCue).mockImplementation(async (_, changes) => {
      live = { ...live, normalization: changes.normalization as NormalizationProfile };
    });
    let finishRefresh!: () => void;
    const refreshed = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const onChanged = vi.fn(() => refreshed);
    const savedSelection = useWorkspaceStore.getState().selectedCueId;
    try {
      toggleCueNormalization([disabled], onChanged);
      toggleCueNormalization([disabled], onChanged);
      useWorkspaceStore.setState({ selectedCueId: other.id });
      await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
      const jobs = useNormalizationQueue.getState().jobs;
      expect(quickNormalizationStatus([other], jobs)).toBe("off");
      expect(quickNormalizationStatus([live], jobs)).toBe("pending");
      expect(commands.analyzeAudioNormalization).not.toHaveBeenCalled();
      expect(commands.updateCue).toHaveBeenCalledExactlyOnceWith(disabled.id, { normalization: profile });
      finishRefresh();
      await vi.waitFor(() => expect(quickNormalizationStatus([live], useNormalizationQueue.getState().jobs)).toBe("on"));
    } finally {
      finishRefresh();
      useWorkspaceStore.setState({ selectedCueId: savedSelection });
    }
  });
});
