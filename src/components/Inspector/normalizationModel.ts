import type { CueSummary, CueType, NormalizationOptions, NormalizationProfile } from "../../lib/types";

export type NormalizationCue = Pick<CueSummary,
  "id" | "name" | "cue_type" | "file_path" | "media_source_revision" | "start_time_ms" | "end_time_ms" | "normalization"
> & { rate?: unknown };

export function normalizationSource(cue: NormalizationCue) {
  return {
    media_source_revision: cue.media_source_revision,
    start_time_ms: cue.start_time_ms ?? null,
    end_time_ms: cue.end_time_ms ?? null,
    rate: typeof cue.rate === "number" && cue.rate > 0 ? cue.rate : 1,
  };
}

export function normalizationSourceKey(cue: NormalizationCue): string {
  return JSON.stringify([cue.id, cue.file_path, normalizationSource(cue)]);
}

export const DEFAULT_NORMALIZATION_OPTIONS: NormalizationOptions = {
  mode: "peak", target_db: 20 * Math.log10(0.99), peak_limit_db: -1,
};

/** Keep the operator's draft when the same cue loses its stored profile. */
export function normalizationOptionsAfterChange(profile: NormalizationProfile | null, cueChanged: boolean): NormalizationOptions | null {
  if (profile) return { mode: profile.mode, target_db: profile.target_db, peak_limit_db: profile.peak_limit_db };
  return cueChanged ? { ...DEFAULT_NORMALIZATION_OPTIONS } : null;
}

export const canNormalizeCue = (cueType: CueType): boolean => cueType === "audio" || cueType === "video";

export type PeakDisplayUnit = "db" | "percent";
export function peakDisplayToDb(value: number, unit: PeakDisplayUnit): number {
  return unit === "percent" ? 20 * Math.log10(value / 100) : value;
}
export function peakDbToDisplay(db: number, unit: PeakDisplayUnit): number {
  return unit === "percent" ? 100 * Math.pow(10, db / 20) : db;
}
export function formatPrecise(value: number): string {
  return Number.isFinite(value) ? Number(value.toPrecision(15)).toString() : "";
}
export function formatPeakTarget(db: number, unit: PeakDisplayUnit): string {
  const value = peakDbToDisplay(db, unit);
  return unit === "percent" ? String(Number(value.toFixed(3))) : formatPrecise(value);
}
export function peakTargetUnitView(targetDb: number, unit: PeakDisplayUnit): { targetDb: number; draft: string } {
  return { targetDb, draft: formatPeakTarget(targetDb, unit) };
}

export function parseNormalizationNumber(text: string, min: number, max: number): number | null {
  const normalized = text.trim().replace(",", ".");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return null;
  const value = Number(normalized);
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

export async function runNormalizationTransaction<T>(args: {
  analyze: () => Promise<T>;
  isCurrent: () => boolean;
  save: (result: T) => void | Promise<void>;
}): Promise<"saved" | "stale"> {
  const result = await args.analyze();
  if (!args.isCurrent()) return "stale";
  await args.save(result);
  return args.isCurrent() ? "saved" : "stale";
}

export function profileMatchesSource(
  profile: NormalizationProfile,
  source: { media_source_revision?: string; start_time_ms: number | null; end_time_ms: number | null; rate: number },
): boolean {
  return profile.source_revision === (source.media_source_revision ?? "")
    && profile.start_time_ms === source.start_time_ms
    && profile.end_time_ms === source.end_time_ms
    && profile.rate === source.rate;
}

/** Linear multiplier used by waveform views. Keep the cue engine's -60 dB floor. */
export function activeNormalizationMultiplier(
  profile: NormalizationProfile | null | undefined,
  source: { media_source_revision?: string; start_time_ms: number | null; end_time_ms: number | null; rate: number },
): number | null {
  if (!profile?.enabled || !profileMatchesSource(profile, source) || !Number.isFinite(profile.gain_db)) return null;
  return profile.gain_db <= -60 ? 0 : Math.pow(10, profile.gain_db / 20);
}

export function normalizationResult(profile: NormalizationProfile) {
  const peakDb = profile.measured_peak_db + profile.gain_db;
  const truePeakDb = profile.measured_true_peak_db + profile.gain_db;
  const loudness = profile.measured_lufs === null ? null : profile.measured_lufs + profile.gain_db;
  return { peakDb, truePeakDb, loudness };
}

export function previewNormalizationProfile(measured: NormalizationProfile, options: NormalizationOptions): NormalizationProfile {
  const loudnessGain = measured.measured_lufs === null ? null : options.target_db - measured.measured_lufs;
  const peakGain = options.mode === "peak"
    ? options.target_db - measured.measured_peak_db
    : options.peak_limit_db - measured.measured_true_peak_db;
  const gain = options.mode === "peak" ? peakGain : loudnessGain === null ? NaN : Math.min(loudnessGain, peakGain);
  return { ...measured, ...options, enabled: true, gain_db: gain, limited: options.mode === "lufs" && loudnessGain !== null && peakGain < loudnessGain };
}

export function normalizationPreviewIssue(candidate: NormalizationProfile, options: NormalizationOptions): string | null {
  if (options.mode === "lufs" && candidate.measured_lufs === null) return "LOUDNESS_UNAVAILABLE";
  if (!Number.isFinite(candidate.gain_db) || candidate.gain_db < -120 || candidate.gain_db > 60) return "GAIN_OUT_OF_RANGE";
  return null;
}

export function normalizationErrorKey(error: unknown): string {
  const raw = typeof error === "string" ? error : (error && typeof error === "object" && "code" in error ? String(error.code) : error instanceof Error ? error.message : "");
  const code = raw.replace(/^Error:\s*/, "").split(":", 1)[0].trim();
  const known = ["NO_AUDIO_TRACK", "NO_VIDEO_TRACK", "SILENT_AUDIO", "LOUDNESS_UNAVAILABLE", "GAIN_OUT_OF_RANGE", "STALE_SOURCE", "CANCELLED", "MISSING_RUNTIME", "ANALYSIS_FAILED", "RENDER_FAILED", "INVALID_SETTINGS", "ANALYSIS_BUSY", "FRAGMENT_REQUIRES_SAVE_AS", "OVERWRITE_CONFIRMATION_REQUIRED", "ACTIVE_ALIAS", "UNSUPPORTED_CONTAINER", "VALIDATION_FAILED", "OUTPUT_FAILED", "TARGET_SAME_SOURCE", "TARGET_REFERENCED"];
  return known.includes(code) ? `normalization.errors.${code}` : "normalization.errors.ANALYSIS_FAILED";
}

export function normalizationBackupPath(error: unknown): string | null {
  const raw = typeof error === "string" ? error : (error && typeof error === "object" && "message" in error ? String(error.message) : "");
  const match = raw.match(/(?:original remains in backup |original backup was preserved at )(.+?)(?: because recovery failed: .*)?$/i);
  return match?.[1]?.trim() || null;
}

export function normalizationRequestIsCurrent(request: { id: string; generation: number; sourceKey: string }, current: { id: string | null; generation: number; sourceKey: string }): boolean {
  return request.id === current.id && request.generation === current.generation && request.sourceKey === current.sourceKey;
}

export function disableNormalization(profile: NormalizationProfile): NormalizationProfile {
  return { ...profile, enabled: false };
}
