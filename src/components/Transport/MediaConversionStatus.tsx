import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { useLocale } from "../../i18n";
import { getMediaConversionStatus, listMediaConversions, replaceCueMedia } from "../../lib/commands";
import { useMediaConversionStore } from "../../stores/mediaConversionStore";
import { conversionProgress } from "../MediaConversion/mediaConversionModel";
import {
  handleMediaConversionJobUpdate,
  subscribeToMediaConversionEvents,
} from "./mediaConversionEvents";

export function MediaConversionStatus() {
  const { t } = useLocale();
  const jobs = useMediaConversionStore((state) => state.jobs);
  const clearFinished = useMediaConversionStore((state) => state.clearFinished);
  const upsert = useMediaConversionStore((state) => state.upsert);
  const handledCompletionIds = useRef(new Set<string>());
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [popoverPosition, setPopoverPosition] = useState<{ left: number; bottom: number; width: number; maxHeight: number } | null>(null);
  const active = jobs.filter((job) => job.status === "queued" || job.status === "running");
  const finished = jobs.filter((job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled");
  const activeIds = active.map((job) => job.id).join(",");
  const statusLabel = (status: string) => status === "completed" ? t("mediaConversion.completed") : status === "failed" ? t("mediaConversion.failed") : t("mediaConversion.cancelled");
  const acceptWorkerEvent = useCallback((event: Parameters<typeof handleMediaConversionJobUpdate>[0]) => {
    handleMediaConversionJobUpdate(
      event,
      upsert,
      replaceCueMedia,
      handledCompletionIds.current,
    );
  }, [upsert]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverPosition(null);
      return;
    }

    const updatePosition = () => {
      const trigger = triggerRef.current?.getBoundingClientRect();
      if (!trigger) return;

      const margin = 8;
      const width = Math.min(300, Math.max(1, window.innerWidth - margin * 2));
      const left = Math.max(margin, Math.min(trigger.right - width, window.innerWidth - width - margin));
      const maxHeight = Math.max(1, Math.min(400, trigger.top - margin * 2));
      const bottom = Math.max(margin, window.innerHeight - trigger.top + margin);
      setPopoverPosition({ left, bottom, width, maxHeight });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const resizeObserver = typeof ResizeObserver === "undefined" || !triggerRef.current
      ? null
      : new ResizeObserver(updatePosition);
    if (resizeObserver && triggerRef.current) resizeObserver.observe(triggerRef.current);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      resizeObserver?.disconnect();
    };
  }, [open, active.length, finished.length]);

  useEffect(() => {
    void listMediaConversions().then((items) => items.forEach((job) => {
      // Initial snapshots are history, not a worker completion transition.
      // Preserve jobs that already received a live event while this request ran.
      if (!useMediaConversionStore.getState().jobs.some((item) => item.id === job.id)) upsert(job);
    })).catch(() => undefined);
    return subscribeToMediaConversionEvents(
      (handler) => listen("media-conversion-event", (event) => handler({ payload: event.payload })),
      acceptWorkerEvent,
    );
  }, [acceptWorkerEvent, upsert]);

  useEffect(() => {
    if (!activeIds) return;
    const timer = window.setInterval(() => {
      for (const jobId of activeIds.split(",")) {
        void getMediaConversionStatus(jobId).then(upsert).catch(() => undefined);
      }
    }, 700);
    return () => window.clearInterval(timer);
  }, [activeIds, upsert]);

  if (jobs.length === 0) return null;

  return <div className="stage-transport-conversion-status" style={{ flexShrink: 0 }}>
    <button ref={triggerRef} type="button" onClick={() => setOpen((value) => !value)} style={statusButton} aria-expanded={open} title={active.length > 0 ? `${t("mediaConversion.active")}: ${active.length}` : `${t("mediaConversion.completed")}: ${finished.length}`}>
      <span className="stage-transport-conversion-glyph" aria-hidden="true">{active.length > 0 ? "⇄" : "✓"}</span>
      <span className="stage-transport-conversion-label">{active.length > 0 ? `${t("mediaConversion.active")}: ${active.length}` : `${t("mediaConversion.completed")}: ${finished.length}`}</span>
    </button>
    {open && popoverPosition && createPortal(<div
      style={{ ...popover, ...popoverPosition }}
    >
      <div style={popoverHeader}><span>{t("mediaConversion.jobs")}</span>{finished.length > 0 && <button type="button" onClick={clearFinished} style={clearButton}>{t("mediaConversion.clear")}</button>}</div>
      <div style={popoverList}>
      {jobs.map((job) => <div key={job.id} style={jobRow} onClick={() => { if ((job.status === "completed" || job.status === "failed" || job.status === "cancelled") && job.cue_id) { setOpen(false); window.dispatchEvent(new CustomEvent("media-conversion-open", { detail: job })); } }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><span style={jobName}>{job.input_path.split(/[\\/]/).pop() ?? job.input_path}</span><span style={jobStatus}>{job.status === "running" || job.status === "queued" ? `${Math.round(conversionProgress(job) * 100)}%` : statusLabel(job.status)}</span></div>
        {(job.status === "running" || job.status === "queued") && <div style={progressTrack}><div style={{ ...progressFill, width: `${conversionProgress(job) * 100}%` }} /></div>}
        {job.status === "completed" && job.cue_id && <button type="button" style={openJobButton} onClick={(event) => { event.stopPropagation(); setOpen(false); window.dispatchEvent(new CustomEvent("media-conversion-open", { detail: job })); }}>{job.applied_to_cue ? t("mediaConversion.restoreOriginal") : t("mediaConversion.openCompleted")}</button>}
        {(job.status === "failed" || job.status === "cancelled") && job.cue_id && <button type="button" style={openJobButton} onClick={(event) => { event.stopPropagation(); setOpen(false); window.dispatchEvent(new CustomEvent("media-conversion-open", { detail: job })); }}>{t("mediaConversion.details")}</button>}
      </div>)}
      </div>
    </div>, document.body)}
  </div>;
}

const statusButton: React.CSSProperties = { color: "var(--wc-text-muted)", background: "var(--wc-bg-surface)", border: "1px solid var(--wc-border-strong)", borderRadius: 4, padding: "5px 8px", cursor: "pointer", fontSize: 11, whiteSpace: "nowrap" };
const popover: React.CSSProperties = { position: "fixed", boxSizing: "border-box", display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--wc-bg-surface)", border: "1px solid var(--wc-border-strong)", borderRadius: 6, padding: 8, boxShadow: "0 8px 24px rgba(0,0,0,.55)", zIndex: 9999 };
const popoverHeader: React.CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "center", color: "var(--wc-text)", fontSize: 11, fontWeight: 600, marginBottom: 5, flexShrink: 0 };
const popoverList: React.CSSProperties = { minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" };
const clearButton: React.CSSProperties = { color: "var(--wc-text-muted)", background: "transparent", border: 0, cursor: "pointer", fontSize: 10 };
const jobRow: React.CSSProperties = { borderTop: "1px solid var(--wc-border)", padding: "6px 0" };
const jobName: React.CSSProperties = { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--wc-text)", fontSize: 11 };
const jobStatus: React.CSSProperties = { color: "var(--wc-text-muted)", fontSize: 10, flexShrink: 0 };
const progressTrack: React.CSSProperties = { height: 4, marginTop: 4, borderRadius: 3, background: "var(--wc-bg-deepest)", overflow: "hidden" };
const progressFill: React.CSSProperties = { height: "100%", background: "var(--wc-accent)", borderRadius: 3 };
const openJobButton: React.CSSProperties = { color: "var(--wc-accent)", background: "transparent", border: 0, padding: "3px 0 0", cursor: "pointer", fontSize: 10 };
