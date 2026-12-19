import { describe, expect, it } from "vitest";
import { activeNormalizationMultiplier, canNormalizeCue, disableNormalization, normalizationBackupPath, normalizationErrorKey, normalizationOptionsAfterChange, normalizationPreviewIssue, normalizationRequestIsCurrent, normalizationResult, parseNormalizationNumber, peakDisplayToDb, peakTargetUnitView, previewNormalizationProfile, profileMatchesSource, runNormalizationTransaction } from "./normalizationModel";
import type { NormalizationProfile } from "../../lib/types";

const profile: NormalizationProfile = {
  enabled: true, mode: "lufs", target_db: -18, peak_limit_db: -1, gain_db: 5,
  measured_peak_db: -8, measured_true_peak_db: -7, measured_lufs: -23,
  source_revision: "rev-1", start_time_ms: 100, end_time_ms: 900, rate: 1, limited: true,
};

describe("normalizationModel", () => {
  it("keeps the draft when a same-cue profile is cleared, and resets only for a new cue", () => {
    expect(normalizationOptionsAfterChange(null, false)).toBeNull();
    expect(normalizationOptionsAfterChange(null, true)).toEqual({ mode: "peak", target_db: 20 * Math.log10(0.99), peak_limit_db: -1 });
    expect(normalizationOptionsAfterChange(profile, false)).toEqual({ mode: "lufs", target_db: -18, peak_limit_db: -1 });
    // The effect skips all option/draft setters when the result is null.
    expect(normalizationOptionsAfterChange(null, false)).toBeNull();
  });
  it("switches peak dB and percent views without changing target gain", () => {
    expect(peakDisplayToDb(100, "percent")).toBe(0);
    expect(peakDisplayToDb(50, "percent")).toBeCloseTo(-6.0205999, 6);
    const percent = peakTargetUnitView(-1, "percent");
    const dbAgain = peakTargetUnitView(percent.targetDb, "db");
    const percentAgain = peakTargetUnitView(dbAgain.targetDb, "percent");
    expect(percent.draft).toBe("89.125");
    expect(dbAgain.targetDb).toBe(-1);
    expect(percentAgain.targetDb).toBe(-1);
    expect(peakDisplayToDb(50, "percent")).toBeCloseTo(-6.0205999, 6);
    const source = { ...profile, measured_peak_db: -10, measured_true_peak_db: -9 };
    const dbProfile = previewNormalizationProfile(source, { mode: "peak", target_db: -1, peak_limit_db: -1 });
    const percentProfile = previewNormalizationProfile(source, { mode: "peak", target_db: percentAgain.targetDb, peak_limit_db: -1 });
    expect(percentProfile).toEqual(dbProfile);
  });
  it("maps video and render errors and exposes only a preserved backup path", () => {
    expect(normalizationErrorKey("NO_VIDEO_TRACK: missing stream")).toBe("normalization.errors.NO_VIDEO_TRACK");
    expect(normalizationErrorKey("RENDER_FAILED: encoder exited")).toBe("normalization.errors.RENDER_FAILED");
    expect(normalizationBackupPath("OUTPUT_FAILED: recovery failed; original remains in backup C:\\Media Files\\source.wav because recovery failed: access denied"))
      .toBe("C:\\Media Files\\source.wav");
    expect(normalizationBackupPath("OUTPUT_FAILED: random ffmpeg stderr C:\\private\\noise")).toBeNull();
  });
  it("shows normalization for audio and video cues, but not cameras", () => {
    expect(canNormalizeCue("audio")).toBe(true);
    expect(canNormalizeCue("video")).toBe(true);
    expect(canNormalizeCue("camera")).toBe(false);
  });

  it("reports measured and calculated result levels", () => {
    expect(normalizationResult(profile)).toEqual({ peakDb: -3, truePeakDb: -2, loudness: -18 });
  });

  it("reports limited LUFS as the actual post-gain value", () => {
    const result = normalizationResult({ ...profile, gain_db: 2 });
    expect(result.loudness).toBe(-21);
  });

  it("parses editable signed decimals with dot or comma and enforces ranges", () => {
    expect(parseNormalizationNumber("-1,25", -60, 0)).toBe(-1.25);
    expect(parseNormalizationNumber("-1.", -60, 0)).toBe(-1);
    expect(parseNormalizationNumber("-", -60, 0)).toBeNull();
    expect(parseNormalizationNumber("1e3", -60, 0)).toBeNull();
    expect(parseNormalizationNumber("-61", -60, 0)).toBeNull();
  });

  it("recalculates candidate settings from measured statistics", () => {
    const options = { mode: "lufs" as const, target_db: -18, peak_limit_db: -3 };
    const candidate = previewNormalizationProfile(profile, options);
    expect(candidate).toMatchObject({ gain_db: 4, limited: true, target_db: -18 });
    expect(normalizationPreviewIssue(candidate, options)).toBeNull();
    expect(normalizationPreviewIssue(previewNormalizationProfile({ ...profile, measured_lufs: null }, options), options)).toBe("LOUDNESS_UNAVAILABLE");
    const excessive = previewNormalizationProfile({ ...profile, measured_peak_db: -100, measured_true_peak_db: -100, measured_lufs: -110 }, { ...options, peak_limit_db: 0 });
    expect(normalizationPreviewIssue(excessive, options)).toBe("GAIN_OUT_OF_RANGE");
  });

  it("rejects results for changed source, trim, or rate", () => {
    const source = { media_source_revision: "rev-1", start_time_ms: 100, end_time_ms: 900, rate: 1 };
    expect(profileMatchesSource(profile, source)).toBe(true);
    expect(profileMatchesSource(profile, { ...source, end_time_ms: 800 })).toBe(false);
    expect(profileMatchesSource(profile, { ...source, rate: 1.25 })).toBe(false);
    expect(profileMatchesSource(profile, { ...source, media_source_revision: "rev-2" })).toBe(false);
  });

  it("uses only a current enabled profile and follows the playback -60 dB floor", () => {
    const source = { media_source_revision: "rev-1", start_time_ms: 100, end_time_ms: 900, rate: 1 };
    expect(activeNormalizationMultiplier(profile, source)).toBeCloseTo(Math.pow(10, 5 / 20));
    expect(activeNormalizationMultiplier({ ...profile, enabled: false }, source)).toBeNull();
    expect(activeNormalizationMultiplier(profile, { ...source, end_time_ms: 800 })).toBeNull();
    expect(activeNormalizationMultiplier({ ...profile, gain_db: -60 }, source)).toBe(0);
    expect(activeNormalizationMultiplier({ ...profile, gain_db: -59.9 }, source)).toBeCloseTo(Math.pow(10, -59.9 / 20));
  });

  it("maps known backend errors and hides raw errors", () => {
    expect(normalizationErrorKey("SILENT_AUDIO")).toBe("normalization.errors.SILENT_AUDIO");
    expect(normalizationErrorKey("ANALYSIS_BUSY: request already active")).toBe("normalization.errors.ANALYSIS_BUSY");
    expect(normalizationErrorKey("ffmpeg stderr with local path")).toBe("normalization.errors.ANALYSIS_FAILED");
  });

  it("disables only the normalization correction and retains its measurements", () => {
    expect(disableNormalization(profile)).toEqual({ ...profile, enabled: false });
  });

  it("rejects an old request after cue, settings generation, or source changes", () => {
    const request = { id: "req-1", generation: 4, sourceKey: "cue-a|rev-1" };
    expect(normalizationRequestIsCurrent(request, { id: "req-1", generation: 4, sourceKey: "cue-a|rev-1" })).toBe(true);
    expect(normalizationRequestIsCurrent(request, { id: "req-2", generation: 4, sourceKey: "cue-a|rev-1" })).toBe(false);
    expect(normalizationRequestIsCurrent(request, { id: "req-1", generation: 5, sourceKey: "cue-a|rev-1" })).toBe(false);
    expect(normalizationRequestIsCurrent(request, { id: "req-1", generation: 4, sourceKey: "cue-b|rev-1" })).toBe(false);
  });

  it("does not apply a cancelled analysis that resolves later", async () => {
    let resolve!: (value: string) => void;
    const analysis = new Promise<string>((done) => { resolve = done; });
    let generation = 7;
    let saved = false;
    const transaction = runNormalizationTransaction({
      analyze: () => analysis,
      isCurrent: () => generation === 7,
      save: () => { saved = true; },
    });
    generation += 1; // Cancel/reset while the analysis is pending.
    resolve("stale result");
    await expect(transaction).resolves.toBe("stale");
    expect(saved).toBe(false);
  });

  it("keeps a normalization transaction pending until save finishes", async () => {
    let finishSave!: () => void;
    const save = new Promise<void>((done) => { finishSave = done; });
    let finished = false;
    const transaction = runNormalizationTransaction({ analyze: async () => "candidate", isCurrent: () => true, save: async () => save });
    void transaction.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    finishSave();
    await transaction;
    expect(finished).toBe(true);
  });

  it("maps short or quiet LUFS measurement and excessive gain errors", () => {
    expect(normalizationErrorKey("LOUDNESS_UNAVAILABLE: short clip")).toBe("normalization.errors.LOUDNESS_UNAVAILABLE");
    expect(normalizationErrorKey("GAIN_OUT_OF_RANGE: gain limit")).toBe("normalization.errors.GAIN_OUT_OF_RANGE");
    expect(normalizationErrorKey("TARGET_SAME_SOURCE: same path")).toBe("normalization.errors.TARGET_SAME_SOURCE");
    expect(normalizationErrorKey("TARGET_REFERENCED: used by cue")).toBe("normalization.errors.TARGET_REFERENCED");
  });
});
