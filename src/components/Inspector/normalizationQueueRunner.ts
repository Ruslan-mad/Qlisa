import type { NormalizationOptions, NormalizationProfile } from "../../lib/types";
import { analyzeAudioNormalization, cancelAudioNormalization, getCue, updateCue } from "../../lib/commands";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { useNormalizationQueue, type NormalizationJob } from "../../stores/normalizationQueue";
import {
  canNormalizeCue,
  DEFAULT_NORMALIZATION_OPTIONS,
  normalizationErrorKey,
  normalizationSource,
  normalizationSourceKey,
  profileMatchesSource,
  type NormalizationCue,
} from "./normalizationModel";

type NormalizationRequest = NormalizationOptions | NormalizationProfile;
type NormalizationFinished = () => void | Promise<void>;
export type QuickNormalizationStatus = "on" | "off" | "partial" | "pending";

function currentProfile(cue: NormalizationCue) {
  const profile = cue.normalization;
  return profile && profileMatchesSource(profile, normalizationSource(cue)) ? profile : undefined;
}

function hasPendingJob(jobs: readonly NormalizationJob[], cueId: string) {
  return jobs.some((job) => job.cueId === cueId && (job.status === "queued" || job.status === "running"));
}

export function quickNormalizationStatus(
  cues: readonly NormalizationCue[],
  jobs: readonly NormalizationJob[],
): QuickNormalizationStatus {
  const eligible = cues.filter((cue) => canNormalizeCue(cue.cue_type));
  if (eligible.some((cue) => hasPendingJob(jobs, cue.id))) return "pending";
  const enabled = eligible.filter((cue) => currentProfile(cue)?.enabled).length;
  return enabled === 0 ? "off" : enabled === eligible.length ? "on" : "partial";
}

export function quickNormalizationRequests(cues: readonly NormalizationCue[]) {
  const eligible = cues.filter((cue) => canNormalizeCue(cue.cue_type));
  const disable = quickNormalizationStatus(eligible, []) === "on";
  return eligible.flatMap((cue): { cue: NormalizationCue; request: NormalizationRequest }[] => {
    const profile = currentProfile(cue);
    if (!disable && profile?.enabled) return [];
    return [{ cue, request: profile ? { ...profile, enabled: !disable } : DEFAULT_NORMALIZATION_OPTIONS }];
  });
}

export function toggleCueNormalization(cues: readonly NormalizationCue[], onFinished?: NormalizationFinished) {
  if (quickNormalizationStatus(cues, useNormalizationQueue.getState().jobs) === "pending") return;
  for (const { cue, request } of quickNormalizationRequests(cues)) {
    void enqueueCueNormalization(cue, request, onFinished);
  }
}

export function enqueueCueNormalization(cue: NormalizationCue, request: NormalizationRequest, onFinished?: NormalizationFinished) {
  const queue = useNormalizationQueue.getState();
  if (!canNormalizeCue(cue.cue_type) || hasPendingJob(queue.jobs, cue.id)) return;
  const id = crypto.randomUUID();
  const workspace = useWorkspaceStore.getState();
  const context = { replacement: workspace.workspaceReplacementRevision, workspace: workspace.workspaceContextRevision, path: workspace.workspaceInfo?.file_path ?? null };
  const sourceBefore = normalizationSourceKey(cue);
  const profileBefore = JSON.stringify(cue.normalization ?? null);
  return queue.enqueue({ id, cueId: cue.id, name: cue.name }, async (isCancelled, onCancel, onCommitStart) => {
    const ensureCurrent = () => {
      const current = useWorkspaceStore.getState();
      if (isCancelled() || current.workspaceReplacementRevision !== context.replacement
        || current.workspaceContextRevision !== context.workspace || (current.workspaceInfo?.file_path ?? null) !== context.path) throw "CANCELLED";
    };
    const checkCue = async () => {
      ensureCurrent();
      const live = await getCue(cue.id);
      ensureCurrent();
      if (normalizationSourceKey(live) !== sourceBefore || JSON.stringify(live.normalization ?? null) !== profileBefore) throw "STALE_SOURCE";
    };
    const analyze = async (options: NormalizationOptions) => {
      const requestId = crypto.randomUUID();
      onCancel(() => { void cancelAudioNormalization(requestId).catch(() => undefined); });
      while (true) {
        await checkCue();
        try {
          return await analyzeAudioNormalization(cue.id, options, requestId);
        } catch (error) {
          if (normalizationErrorKey(error) !== "normalization.errors.ANALYSIS_BUSY") throw error;
          // A manual preview or export still holds the single analysis slot.
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
    };
    const candidate = "enabled" in request ? request : await analyze(request);
    await checkCue();
    ensureCurrent();
    onCommitStart();
    await updateCue(cue.id, { normalization: candidate });
    try { await onFinished?.(); }
    catch (error) { console.error("Could not refresh normalization controls", error); }
  });
}
