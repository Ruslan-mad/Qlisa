import { useEffect, useMemo, useRef, useState } from "react";
import type { CueSummary, MediaConversionImageFormat, MediaConversionJob, MediaConversionMode, MediaConversionQuality, MediaConversionResolution, MediaConversionRequest, MediaInfo } from "../../lib/types";
import { cancelMediaConversion, getMediaInfo, openMediaOutputFolder, replaceCueMedia, restoreCueMedia, startMediaConversion } from "../../lib/commands";
import { useLocale } from "../../i18n";
import "./MediaConverterDialog.css";
import { dialogActionButtonStyle, dialogActionFooterStyle } from "../common/dialogActionStyles";
import { useMediaConversionStore } from "../../stores/mediaConversionStore";
import { buildMediaConversionRequest, conversionProgress, findCompletedMediaOutputJob, formatMediaBytes, formatMediaDuration, mediaConversionBatchState, mediaInfoFromCue, resolveMediaConversionEnqueueResults, type MediaConversionEnqueueFailure } from "./mediaConversionModel";

export function MediaConverterDialog({
  cue,
  cues,
  infoOnly = false,
  onClose,
  onRefresh,
  initialJob = null,
  initialJobs = [],
}: {
  cue: CueSummary;
  /** Additional selected media cues. The first cue remains the primary cue. */
  cues?: CueSummary[];
  infoOnly?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  initialJob?: MediaConversionJob | null;
  initialJobs?: MediaConversionJob[];
}) {
  const { t } = useLocale();
  const upsert = useMediaConversionStore((state) => state.upsert);
  const [info, setInfo] = useState<MediaInfo>(() => mediaInfoFromCue(cue));
  const [mode, setMode] = useState<MediaConversionMode>("optimize");
  const [quality, setQuality] = useState<MediaConversionQuality>("medium");
  const [resolution, setResolution] = useState<MediaConversionResolution>("original");
  const [sizeFps, setSizeFps] = useState<MediaConversionRequest["target_fps"]>("auto");
  const [imageFormat, setImageFormat] = useState<MediaConversionImageFormat>(() => {
    const extension = cue.file_path?.split(/[\\/.]/).pop()?.toLowerCase();
    return extension === "jpg" || extension === "jpeg" ? "jpg" : "png";
  });
  const selectedCues = useMemo(() => {
    const all = cues?.length ? cues : [cue];
    return all.filter((item, index) => all.findIndex((candidate) => candidate.id === item.id) === index);
  }, [cue, cues]);
  const isBatch = selectedCues.length > 1;
  const [singleJob, setJob] = useState<MediaConversionJob | null>(initialJob);
  const [batchJobs, setBatchJobs] = useState<MediaConversionJob[]>(() => initialJobs);
  const [loading, setLoading] = useState(!infoOnly);
  const [error, setError] = useState<string | null>(null);
  const [enqueueFailures, setEnqueueFailures] = useState<MediaConversionEnqueueFailure[]>([]);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const liveJobs = useMediaConversionStore((state) => state.jobs);
  const jobs = useMemo(() => {
    const openedJobs = isBatch ? batchJobs : singleJob ? [singleJob] : [];
    return openedJobs.map((item) => liveJobs.find((current) => current.id === item.id) ?? item);
  }, [batchJobs, isBatch, liveJobs, singleJob]);
  const job = isBatch ? undefined : jobs[0];
  const batchState = mediaConversionBatchState(selectedCues.length, jobs, enqueueFailures);
  const busy = batchState.busy;
  const completed = !isBatch && job?.status === "completed";
  const batchCompleted = isBatch && batchState.completed;
  const batchFinished = isBatch && batchState.finished;
  const batchHasCompleted = isBatch && jobs.some((item) => item.status === "completed" && !!item.output_path);
  const openableJob = findCompletedMediaOutputJob(jobs);
  const retryCueIds = [...new Set([
    ...enqueueFailures.map((failure) => failure.cue_id),
    ...jobs.filter((item) => item.status === "failed" || item.status === "cancelled").flatMap((item) => item.cue_id ? [item.cue_id] : []),
  ])];
  const title = infoOnly ? t("mediaConversion.infoTitle") : t("mediaConversion.title");
  const isImage = cue.cue_type === "image";
  const isAudio = cue.cue_type === "audio";
  const isVideo = cue.cue_type === "video";
  const hasVideo = selectedCues.some((item) => item.cue_type === "video");
  const hasAudio = selectedCues.some((item) => item.cue_type === "audio");
  const hasImage = selectedCues.some((item) => item.cue_type === "image");

  useEffect(() => {
    let active = true;
    if (!cue.file_path) {
      setLoading(false);
      return () => { active = false; };
    }
    getMediaInfo(cue.id)
      .then((next) => { if (active) setInfo({ ...next, source_size_bytes: cue.file_size_bytes ?? next.source_size_bytes }); })
      .catch(() => { /* cue summary remains useful when backend probing is unavailable */ })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [cue.id, infoOnly]);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [busy]);

  const resolutionOptions = useMemo(() => [
    ["original", t("mediaConversion.original")],
    ["1080p", t("mediaConversion.max1080")],
    ["720p", t("mediaConversion.max720")],
  ] as const, [t]);
  const compatibilityState = loading || !info.compatibility_known ? "unknown" : info.compatibility_status === "recommended" ? "recommended" : info.compatible ? "compatible" : "unsupported";
  const elapsedMs = startedAt == null ? 0 : Math.max(0, now - startedAt);
  const progress = isBatch
    ? (jobs.length ? jobs.reduce((sum, item) => sum + conversionProgress(item), 0) / selectedCues.length : 0)
    : conversionProgress(job ?? undefined);
  const displayElapsedMs = job?.processed != null ? job.processed * 1000 : elapsedMs;
  const displayTotalMs = job?.total != null ? job.total * 1000 : info.duration_ms;
  const sourceSize = job?.source_size ?? info.source_size_bytes;
  const speed = job?.speed != null ? `${job.speed.toFixed(1)}×` : elapsedMs > 0 && progress > 0 && info.duration_ms
    ? `${(progress * info.duration_ms / elapsedMs).toFixed(1)}×`
    : "—";

  const start = async (retryCueIds?: readonly string[]) => {
    setError(null);
    try {
      const qualityLevel = quality === "high" ? 1 : quality === "low" ? 3 : 2;
      const requestedCues = retryCueIds
        ? selectedCues.filter((item) => retryCueIds.includes(item.id))
        : selectedCues;
      const missingPathFailures: MediaConversionEnqueueFailure[] = requestedCues
        .filter((item) => !item.file_path)
        .map((item) => ({ cue_id: item.id, cue_name: item.name, error: "Media file path is missing." }));
      const requestCues = requestedCues.filter((item) => !!item.file_path);
      const requests = requestCues.map((item) => startMediaConversion(buildMediaConversionRequest(item, mode, qualityLevel, resolution, imageFormat, sizeFps)));
      const results = await Promise.allSettled(requests);
      const { jobs: nextJobs, failures: rejectedFailures } = resolveMediaConversionEnqueueResults(requestCues, results);
      const failures = [...missingPathFailures, ...rejectedFailures];
      nextJobs.forEach(upsert);
      if (isBatch) {
        const retriedIds = new Set(requestedCues.map((item) => item.id));
        const nextBatch = [
          ...jobs.filter((item) => item.cue_id == null || !retriedIds.has(item.cue_id)),
          ...nextJobs,
        ];
        setBatchJobs(nextBatch);
        useMediaConversionStore.getState().rememberBatch(nextBatch);
        setEnqueueFailures((current) => [
          ...current.filter((item) => !retriedIds.has(item.cue_id)),
          ...failures,
        ]);
      } else {
        setJob(nextJobs[0] ?? null);
        setEnqueueFailures(failures);
      }
      setStartedAt(Date.now());
      setNow(Date.now());
    } catch (reason) {
      setError(String(reason));
    }
  };

  const cancel = async () => {
    if (!jobs.length) return;
    try {
      await Promise.all(jobs.filter((item) => item.status === "queued" || item.status === "running").map((item) => cancelMediaConversion(item.id)));
    } catch (reason) {
      setError(String(reason));
    }
  };

  const replace = async () => {
    const replaceable = jobs.filter((item) => item.output_path && item.status === "completed");
    if (!replaceable.length) return;
    setError(null);
    try {
      await Promise.all(replaceable.map((item) => replaceCueMedia(item.id)));
      replaceable.forEach((item) => upsert({ ...item, applied_to_cue: true }));
      onRefresh();
      onClose();
    } catch (reason) {
      setError(String(reason));
    }
  };

  const restore = async () => {
    const restorable = jobs.filter((item) => item.status === "completed" && item.applied_to_cue);
    if (!restorable.length) return;
    setError(null);
    try {
      await Promise.all(restorable.map((item) => restoreCueMedia(item.id)));
      restorable.forEach((item) => upsert({ ...item, applied_to_cue: false }));
      onRefresh(); onClose();
    }
    catch (reason) { setError(String(reason)); }
  };

  return (
    <MediaConversionModal title={title} onClose={onClose}>
      <div style={header}>
        <div style={{ minWidth: 0 }}>
          <div style={titleStyle}>{title}</div>
          <div style={fileName} title={isBatch ? selectedCues.map((item) => item.name).join(", ") : info.path}>{isBatch ? t("mediaConversion.selectedCues", { count: selectedCues.length }) : info.path.split(/[\\/]/).pop() ?? info.path}</div>
          <div style={muted}>{isBatch ? selectedCues.map((item) => item.name || item.file_path?.split(/[\\/]/).pop()).filter(Boolean).join(", ") : cue.name}</div>
        </div>
        <button type="button" autoFocus onClick={onClose} style={closeButton} aria-label={t("common.close")}>×</button>
      </div>

      <section style={section}>
        <div style={sectionTitle}>{t("mediaConversion.metadata")}</div>
        {isBatch ? <div style={muted}>{t("mediaConversion.batchHint")}</div> : loading ? <div style={muted}>{t("status.loading")}</div> : (
          <div style={metaGrid}>
            <Meta label={t("mediaConversion.format")} value={info.format ?? "—"} />
            {isVideo && <Meta label={t("mediaConversion.videoCodec")} value={info.video_codec ?? "—"} />}
            {(isAudio || isVideo) && <Meta label={t("mediaConversion.audioCodec")} value={info.audio_codec ?? "—"} />}
            {(isAudio || isVideo) && <Meta label={t("cueList.duration")} value={formatMediaDuration(info.duration_ms)} />}
            {(isImage || isVideo) && <Meta label={t("mediaConversion.resolution")} value={info.width && info.height ? `${info.width}×${info.height}` : "—"} />}
            {isVideo && <Meta label={t("mediaConversion.fps")} value={info.frame_rate ? `${info.frame_rate.toFixed(2)} fps` : "—"} />}
            {(isImage || isAudio || isVideo) && <Meta label={t("mediaConversion.sourceSize")} value={formatMediaBytes(sourceSize)} />}
            {(isAudio || isVideo) && <Meta label={t("mediaConversion.channels")} value={info.audio_channels?.toString() ?? "—"} />}
          </div>
        )}
        <div style={{ marginTop: 9, color: compatibilityState === "compatible" ? "#86efac" : compatibilityState === "unknown" ? "var(--wc-text-muted)" : compatibilityState === "unsupported" ? "#fca5a5" : "#fbbf24", fontSize: 12 }}>
          {compatibilityState === "unknown" ? `? ${t("mediaConversion.compatibilityUnknown")}`
            : compatibilityState === "compatible" ? `✓ ${t("mediaConversion.compatible")}`
            : compatibilityState === "recommended" ? `⚠ ${t("mediaConversion.compatibilityRecommended")}`
            : `⛔ ${t("mediaConversion.compatibilityUnsupported")}`}
        </div>
      </section>

      {!infoOnly && !jobs.length && (
        <section style={section}>
          <div style={sectionTitle}>{t("mediaConversion.mode")}</div>
          <div style={{ display: "flex", gap: 6 }}>
            <ModeButton active={mode === "optimize"} onClick={() => setMode("optimize")}>{t("mediaConversion.optimize")}</ModeButton>
            <ModeButton active={mode === "size"} onClick={() => setMode("size")}>{t("mediaConversion.size")}</ModeButton>
          </div>
          {hasVideo && mode === "optimize" && <div style={{ ...muted, whiteSpace: "normal", marginTop: 6 }}>{t("mediaConversion.optimizeFpsHint")}</div>}
          {(hasImage || mode === "size") && <div style={formGrid}>
            {hasImage && <label style={label}>{t("mediaConversion.imageFormat")}
              <select value={imageFormat} onChange={(event) => setImageFormat(event.target.value as MediaConversionImageFormat)} style={input}>
                <option value="png">PNG</option>
                <option value="jpg">JPEG</option>
              </select>
            </label>}
            {(hasAudio || hasVideo) && mode === "size" && <label style={{ ...label, ...(!hasImage ? { gridColumn: "1 / -1" } : {}) }}>{t("mediaConversion.quality")}
              <select value={quality} onChange={(event) => setQuality(event.target.value as MediaConversionQuality)} style={input}>
                <option value="high">{t("mediaConversion.high")}</option>
                <option value="medium">{t("mediaConversion.optimal")}</option>
                <option value="low">{t("mediaConversion.compact")}</option>
              </select>
            </label>}
            {(hasImage || mode === "size" && hasVideo) && <label style={label}>{t("mediaConversion.resolution")}
              <select value={resolution} onChange={(event) => setResolution(event.target.value as MediaConversionResolution)} style={input}>
                {resolutionOptions.map(([value, labelText]) => <option key={value} value={value}>{labelText}</option>)}
              </select>
            </label>}
            {hasVideo && mode === "size" && <label style={label}>{t("mediaConversion.fps")}
              <select value={sizeFps ?? "auto"} onChange={(event) => setSizeFps(event.target.value as MediaConversionRequest["target_fps"])} style={input}>
                <option value="auto">{t("mediaConversion.fpsAuto")}</option>
                <option value="original">{t("mediaConversion.original")}</option>
                {(["25", "30", "50", "60"] as const).map((fps) => <option key={fps} value={fps}>{fps} FPS</option>)}
              </select>
            </label>}
          </div>}
        </section>
      )}

      {jobs.length > 0 && (
        <section style={section}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
            <span>{isBatch ? `${jobs.filter((item) => item.status === "completed").length}/${selectedCues.length} ${t("mediaConversion.completed").toLowerCase()}` : job?.status === "completed" ? t("mediaConversion.completed") : job?.status === "failed" ? t("mediaConversion.failed") : job?.status === "cancelled" ? t("mediaConversion.cancelled") : t("mediaConversion.inProgress")}</span>
            <span>{Math.round(progress * 100)}%</span>
          </div>
          <div style={progressTrack}><div style={{ ...progressFill, width: `${progress * 100}%` }} /></div>
          {isBatch && <div style={{ ...batchList, maxHeight: 160, overflowY: "auto" }}>{selectedCues.map((item) => {
            const itemJob = jobs.find((candidate) => candidate.cue_id === item.id);
            const enqueueFailure = enqueueFailures.find((failure) => failure.cue_id === item.id);
            return <div key={item.id} style={batchRow}>
              <span>{item.name || item.file_path?.split(/[\\/]/).pop() || item.id}{(itemJob?.error || enqueueFailure) && <div style={errorText}>{enqueueFailure?.error ?? itemJob?.error}</div>}</span>
              <span>{itemJob ? t(itemJob.status === "running" ? "mediaConversion.inProgress" : `mediaConversion.${itemJob.status}`)
                : enqueueFailure ? t("mediaConversion.failed") : "—"}</span>
            </div>;
          })}</div>}
          {busy && !isBatch && <div style={runStats}><span>{formatMediaDuration(displayElapsedMs)} / {formatMediaDuration(displayTotalMs)}</span><span>{t("mediaConversion.speed")}: {speed}</span></div>}
          {(completed || batchCompleted) && !isBatch && <div style={metaGrid}>
            <Meta label={t("mediaConversion.sourceSize")} value={formatMediaBytes(sourceSize)} />
            <Meta label={t("mediaConversion.newSize")} value={formatMediaBytes(job?.new_size)} />
            <Meta label={t("mediaConversion.saving")} value={sourceSize && job?.new_size ? `${Math.max(0, Math.round((1 - job.new_size / sourceSize) * 100))}%` : "—"} />
          </div>}
          {!isBatch && job?.error && <div style={errorText}>{job.error}</div>}
          {!isBatch && enqueueFailures.map((failure) => <div key={failure.cue_id} style={errorText}>{failure.cue_name}: {failure.error}</div>)}
        </section>
      )}

      {!jobs.length && enqueueFailures.map((failure) => <div key={failure.cue_id} role="alert" style={errorText}>{failure.cue_name}: {failure.error}</div>)}
      {error && <div role="alert" style={errorText}>{error}</div>}
      <div style={footer}>
        <button type="button" onClick={onClose} style={secondary}>{busy ? t("mediaConversion.background") : t("common.close")}</button>
        {!infoOnly && !jobs.length && <button type="button" onClick={() => void start()} style={primary}>{t("mediaConversion.start")}</button>}
        {!infoOnly && !busy && retryCueIds.length > 0 && jobs.length > 0 && <button type="button" onClick={() => void start(retryCueIds)} style={primary}>{t("common.retry")}</button>}
        {busy && <button type="button" onClick={() => void cancel()} style={danger}>{t("mediaConversion.cancel")}</button>}
        {(completed || batchFinished) && openableJob && <button type="button" onClick={() => void openMediaOutputFolder(openableJob.id).catch((reason) => setError(String(reason)))} style={secondary}>{t("mediaConversion.openFolder")}</button>}
        {jobs.some((item) => item.status === "completed" && item.applied_to_cue) && <button type="button" onClick={() => void restore()} style={secondary}>{t("mediaConversion.restoreOriginal")}{isBatch ? ` (${jobs.filter((item) => item.status === "completed" && item.applied_to_cue).length})` : ""}</button>}
        {(completed || (batchFinished && batchHasCompleted)) && <button type="button" onClick={() => void replace()} style={primary}>{isBatch ? `${t("mediaConversion.replace")} (${jobs.filter((item) => item.status === "completed" && item.output_path).length})` : t("mediaConversion.replace")}</button>}
      </div>
    </MediaConversionModal>
  );
}

export function DetachedMediaConversionDialog({ initialJob, onClose }: { initialJob: MediaConversionJob; onClose: () => void }) {
  const { t } = useLocale();
  const job = useMediaConversionStore((state) => state.jobs.find((item) => item.id === initialJob.id)) ?? initialJob;
  const [error, setError] = useState<string | null>(null);
  const busy = job.status === "queued" || job.status === "running";
  const title = t("mediaConversion.title");
  const status = busy ? t("mediaConversion.inProgress") : t(`mediaConversion.${job.status}`);
  const progress = conversionProgress(job);
  return (
    <MediaConversionModal title={title} onClose={onClose}>
      <div style={header}>
        <div style={titleStyle}>{title}</div>
        <button type="button" autoFocus onClick={onClose} style={closeButton} aria-label={t("common.close")}>×</button>
      </div>
      <section style={section}>
        <div style={fileName} title={job.input_path}>{job.input_path.split(/[\\/]/).pop() || job.input_path}</div>
        <div style={muted}>{status}</div>
        {busy && <progress max={1} value={progress} aria-label={status} />}
        {job.error && <div style={errorText}>{job.error}</div>}
      </section>
      {error && <div role="alert" style={errorText}>{error}</div>}
      <div style={footer}>
        <button type="button" onClick={onClose} style={secondary}>{busy ? t("mediaConversion.background") : t("common.close")}</button>
        {busy && <button type="button" onClick={() => void cancelMediaConversion(job.id).catch((reason) => setError(String(reason)))} style={danger}>{t("mediaConversion.cancel")}</button>}
        {job.status === "completed" && job.output_path && <button type="button" onClick={() => void openMediaOutputFolder(job.id).catch((reason) => setError(String(reason)))} style={secondary}>{t("mediaConversion.openFolder")}</button>}
      </div>
    </MediaConversionModal>
  );
}

function MediaConversionModal({ title, onClose, children }: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current;
    modal?.showModal();
    return () => { modal?.close(); };
  }, []);

  return <dialog
    ref={ref}
    className="media-conversion-modal"
    aria-label={title}
    aria-modal="true"
    data-history-keys
    style={dialog}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
  >{children}</dialog>;
}
function Meta({ label, value }: { label: string; value: string }) {
  return <div><div style={{ color: "var(--wc-text-faint)", fontSize: 10 }}>{label}</div><div style={{ color: "var(--wc-text)", fontSize: 12 }}>{value}</div></div>;
}

function ModeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} style={{ ...secondary, ...(active ? activeMode : {}) }}>{children}</button>;
}

const dialog: React.CSSProperties = { width: 430, maxWidth: "calc(100vw - 32px)", maxHeight: "calc(100vh - 32px)", overflowY: "auto", boxSizing: "border-box", background: "var(--wc-bg-surface)", color: "var(--wc-text)", border: "1px solid var(--wc-border-strong)", borderRadius: 8, boxShadow: "0 18px 60px rgba(0,0,0,.65)", padding: 14 };
const header: React.CSSProperties = { display: "flex", justifyContent: "space-between", gap: 12, marginBottom: 12 };
const titleStyle: React.CSSProperties = { color: "var(--wc-text-bright)", fontSize: 14, fontWeight: 600 };
const fileName: React.CSSProperties = { color: "var(--wc-text)", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const muted: React.CSSProperties = { color: "var(--wc-text-muted)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const closeButton: React.CSSProperties = { width: 26, height: 26, color: "var(--wc-text)", background: "transparent", border: "1px solid var(--wc-border-strong)", borderRadius: 4, cursor: "pointer", fontSize: 18 };
const section: React.CSSProperties = { borderTop: "1px solid var(--wc-border)", paddingTop: 10, marginTop: 10 };
const sectionTitle: React.CSSProperties = { color: "var(--wc-text)", fontSize: 11, fontWeight: 600, marginBottom: 8 };
const metaGrid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px 12px" };
const formGrid: React.CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 10 };
const runStats: React.CSSProperties = { display: "flex", justifyContent: "space-between", gap: 8, marginTop: 7, color: "var(--wc-text-muted)", fontSize: 10 };
const batchList: React.CSSProperties = { marginTop: 8, borderTop: "1px solid var(--wc-border)", color: "var(--wc-text-muted)", fontSize: 10 };
const batchRow: React.CSSProperties = { display: "flex", justifyContent: "space-between", gap: 8, padding: "4px 0", borderBottom: "1px solid var(--wc-border)" };
const label: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 4, color: "var(--wc-text-muted)", fontSize: 11 };
const input: React.CSSProperties = { width: "100%", boxSizing: "border-box", color: "var(--wc-text)", background: "var(--wc-bg-deepest)", border: "1px solid var(--wc-border-strong)", borderRadius: 4, padding: "5px 6px" };
const footer: React.CSSProperties = { ...dialogActionFooterStyle, gap: 6, marginTop: 14 };
const secondary: React.CSSProperties = { ...dialogActionButtonStyle, maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere", textAlign: "center", color: "var(--wc-text)", background: "var(--wc-bg-surface)", border: "1px solid var(--wc-border-strong)", borderRadius: 4, cursor: "pointer", fontSize: 12 };
const primary: React.CSSProperties = { ...secondary, background: "var(--wc-accent)", color: "var(--wc-accent-fg)", borderColor: "var(--wc-accent)" };
const danger: React.CSSProperties = { ...secondary, color: "#fecaca", borderColor: "#b91c1c" };
const activeMode: React.CSSProperties = { background: "var(--wc-accent)", color: "var(--wc-accent-fg)", borderColor: "var(--wc-accent)" };
const progressTrack: React.CSSProperties = { height: 7, marginTop: 7, borderRadius: 4, background: "var(--wc-bg-deepest)", overflow: "hidden" };
const progressFill: React.CSSProperties = { height: "100%", borderRadius: 4, background: "var(--wc-accent)", transition: "width .2s" };
const errorText: React.CSSProperties = { marginTop: 8, color: "#fca5a5", fontSize: 11, whiteSpace: "pre-wrap" };
