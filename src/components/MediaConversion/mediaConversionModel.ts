import type { CueSummary, MediaConversionJob, MediaConversionMode, MediaConversionRequest, MediaConversionResolution, MediaConversionStatus, MediaInfo } from "../../lib/types";

const MEDIA_CONVERSION_OPEN = "media-conversion-open";

export type MediaConversionDialogRequest = MediaConversionJob | { cueIds: readonly string[]; infoOnly: boolean };

export function requestMediaConversionDialog(request: MediaConversionDialogRequest, target: EventTarget = window) {
  target.dispatchEvent(new CustomEvent(MEDIA_CONVERSION_OPEN, { detail: request }));
}

export function buildMediaConversionRequest(item: CueSummary, mode: MediaConversionMode, quality: number, resolution: MediaConversionResolution, imageFormat: "png" | "jpg", sizeFps: MediaConversionRequest["target_fps"]): MediaConversionRequest {
  const isImage = item.cue_type === "image";
  const isVideo = item.cue_type === "video";
  return {
    cue_id: item.id,
    input_path: item.file_path ?? "",
    mode,
    quality: mode === "size" ? quality : null,
    max_resolution: isImage || isVideo && mode === "size" ? (resolution === "original" ? null : Number.parseInt(resolution, 10)) : null,
    image_format: isImage ? imageFormat : null,
    target_fps: isVideo ? (mode === "optimize" ? "auto" : sizeFps) : null,
  };
}

export function subscribeToMediaConversionDialogs(target: EventTarget, open: (request: MediaConversionDialogRequest) => void) {
  const receive = (event: Event) => {
    const request = (event as CustomEvent<MediaConversionDialogRequest>).detail;
    if (request && typeof request === "object" && ("cueIds" in request ? Array.isArray(request.cueIds) && request.cueIds.length > 0 : Boolean(request.id))) {
      open(request);
    }
  };
  target.addEventListener(MEDIA_CONVERSION_OPEN, receive);
  return () => target.removeEventListener(MEDIA_CONVERSION_OPEN, receive);
}

export function findMediaConversionCue(cues: readonly CueSummary[], id: string | null): CueSummary | undefined {
  if (!id) return;
  for (const cue of cues) {
    if (cue.id === id) return cue;
    const match = cue.children && findMediaConversionCue(cue.children, id);
    if (match) return match;
  }
}

export function resolveMediaConversionDialog(
  request: MediaConversionDialogRequest,
  cues: readonly CueSummary[],
  jobs: readonly MediaConversionJob[],
  batches: readonly (readonly string[])[],
) {
  if ("cueIds" in request) {
    const targets = request.cueIds.map((id) => findMediaConversionCue(cues, id))
      .filter((cue): cue is CueSummary => isConvertibleMediaCue(cue));
    // Keep reopening a running or applied conversion from the cue menu.
    const newestJobs = [...jobs].reverse();
    const latest = request.infoOnly ? [] : targets.map((cue) => newestJobs.find((job) => job.cue_id === cue.id));
    const batch = latest.filter((job): job is MediaConversionJob => Boolean(job));
    const complete = batch.length === request.cueIds.length
      && batch.every((job) => job.status === "queued" || job.status === "running" || job.applied_to_cue);
    return { targets, job: targets.length === 1 && complete ? batch[0] : undefined, batch: complete ? batch : [], infoOnly: request.infoOnly };
  }

  const job = jobs.find((item) => item.id === request.id) ?? request;
  const group = batches.find((ids) => ids.includes(job.id)) ?? [job.id];
  const items = group.map((id) => jobs.find((item) => item.id === id)).filter((item): item is MediaConversionJob => Boolean(item));
  const targets = items.map((item) => findMediaConversionCue(cues, item.cue_id));
  if (items.length > 1 && targets.every((cue): cue is CueSummary => Boolean(cue))) {
    return { targets, job: undefined, batch: items, infoOnly: false };
  }
  const cue = findMediaConversionCue(cues, job.cue_id);
  return { targets: cue ? [cue] : [], job, batch: [], infoOnly: false };
}
export type MediaConversionEnqueueFailure = { cue_id: string; cue_name: string; error: string };

export function resolveMediaConversionEnqueueResults<T>(
  cues: readonly { id: string; name: string }[],
  results: readonly PromiseSettledResult<T>[],
): { jobs: T[]; failures: MediaConversionEnqueueFailure[] } {
  const jobs: T[] = [];
  const failures: MediaConversionEnqueueFailure[] = [];
  results.forEach((result, index) => {
    const cue = cues[index];
    if (!cue) return;
    if (result.status === "fulfilled") {
      jobs.push(result.value);
      return;
    }
    const { reason } = result;
    let error: string;
    if (reason instanceof Error) error = reason.message;
    else if (typeof reason === "string") error = reason;
    else {
      try { error = JSON.stringify(reason) ?? String(reason); }
      catch { error = String(reason); }
    }
    failures.push({ cue_id: cue.id, cue_name: cue.name, error });
  });
  return { jobs, failures };
}

export function mediaConversionBatchState(
  expectedCount: number,
  jobs: readonly { status: MediaConversionStatus }[],
  enqueueFailures: readonly MediaConversionEnqueueFailure[],
): { busy: boolean; finished: boolean; completed: boolean } {
  const busy = jobs.some((job) => job.status === "queued" || job.status === "running");
  const accountedFor = jobs.length + enqueueFailures.length === expectedCount;
  const finished = accountedFor && !busy;
  const completed = finished && enqueueFailures.length === 0 && jobs.length === expectedCount
    && jobs.every((job) => job.status === "completed");
  return { busy, finished, completed };
}

export function findCompletedMediaOutputJob<T extends { status: MediaConversionStatus; output_path?: string | null }>(jobs: readonly T[]): T | undefined {
  return jobs.find((job) => job.status === "completed" && !!job.output_path);
}

export function isConvertibleMediaCue(cue: CueSummary | null | undefined): boolean {
  return !!cue && (cue.cue_type === "audio" || cue.cue_type === "video" || cue.cue_type === "image") && !!cue.file_path;
}

export function mediaInfoFromCue(cue: CueSummary): MediaInfo {
  return {
    cue_id: cue.id,
    path: cue.file_path ?? "",
    format: cue.file_path?.split(/[\\/.]/).pop()?.toUpperCase() ?? null,
    codec: null,
    duration_ms: cue.file_duration_ms ?? cue.duration_ms,
    width: cue.media_width,
    height: cue.media_height,
    bitrate_kbps: null,
    audio_channels: null,
    frame_rate: null,
    source_size_bytes: cue.file_size_bytes,
    video_codec: null,
    audio_codec: null,
    compatibility_known: false,
    compatibility_status: null,
    compatible: !cue.media_file_missing && !cue.is_broken,
    compatibility_note: cue.media_file_missing ? "Media file is missing." : cue.is_broken ? (cue.error_message ?? "Media needs attention.") : null,
  };
}

export function formatMediaBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function conversionProgress(job: { progress?: number | null } | null | undefined): number {
  const progress = Number(job?.progress ?? 0);
  return Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
}

export function formatMediaDuration(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs)) return "—";
  const total = Math.max(0, Math.round(durationMs / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
