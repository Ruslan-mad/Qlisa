import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ClockCounterClockwise, X } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useLocale } from "../../i18n";
import { cancelMediaConversion, getMediaConversionStatus } from "../../lib/commands";
import type { MediaConversionJob } from "../../lib/types";
import { useMediaConversionStore } from "../../stores/mediaConversionStore";
import { useNormalizationQueue } from "../../stores/normalizationQueue";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { normalizationErrorKey } from "../Inspector/normalizationModel";
import { DetachedMediaConversionDialog, MediaConverterDialog } from "../MediaConversion/MediaConverterDialog";
import { conversionProgress, findMediaConversionCue, requestMediaConversionDialog, resolveMediaConversionDialog, subscribeToMediaConversionDialogs } from "../MediaConversion/mediaConversionModel";
import { useMediaConversionEvents } from "../Transport/useMediaConversionEvents";
import { historyChangeLabels, historyPopoverPosition, historyUndoSelection, visibleNormalizationJobs, type CueHistoryEntry } from "./historyModel";
import "./HistoryButton.css";

const historyText = {
  ru: {
    title: "История", edits: "Действия с кью", jobs: "Фоновые задачи",
    empty: "В этом списке пока нет изменений.", noJobs: "Фоновых задач пока нет.",
    active: "В работе", errors: "Ошибки", results: "Завершённые конвертации", queued: "В очереди", running: "Обработка…",
    normalization: "Нормализация", conversion: "Конвертация",
    conversionError: "Не удалось конвертировать файл.",
    conversionInput: "Не удалось прочитать исходный файл.",
    conversionOutput: "Не удалось записать результат.",
    undo: "Отменить действие",
    readFailed: "Не удалось загрузить историю.",
    undoFailed: "Не удалось отменить действие.",
    undoStale: "История обновилась. Выберите действие снова.",
    undoConflict: "Более позднее действие меняет связанные настройки или положение кью.",
    undoReference: "Отмена нарушит ссылку между кью.",
    undoActive: "Поставьте затронутые кью в режим ожидания и дождитесь окончания загрузки.",
    cancelFailed: "Не удалось отменить конвертацию.",
  },
  en: {
    title: "History", edits: "Cue edits", jobs: "Background tasks",
    empty: "No changes in this cue list yet.", noJobs: "No background tasks yet.",
    active: "Active", errors: "Errors", results: "Finished conversions", queued: "Queued", running: "Processing…",
    normalization: "Normalization", conversion: "Conversion",
    conversionError: "Could not convert the file.",
    conversionInput: "Could not read the source file.",
    conversionOutput: "Could not write the output file.",
    undo: "Undo action",
    readFailed: "Could not load history.",
    undoFailed: "Could not undo the action.",
    undoStale: "History changed. Select the action again.",
    undoConflict: "A later action changes related settings or cue order.",
    undoReference: "Undoing this action would break a cue reference.",
    undoActive: "Stop the affected cues and wait for them to finish loading.",
    cancelFailed: "Could not cancel the conversion.",
  },
} as const;

const isActive = (status: string) => status === "queued" || status === "running";
const historyContext = ({ workspaceReplacementRevision, workspaceContextRevision, activeCueListId }: ReturnType<typeof useWorkspaceStore.getState>) => {
  return `${workspaceReplacementRevision}:${workspaceContextRevision}:${activeCueListId ?? ""}`;
};

function undoErrorKey(error: unknown) {
  switch (error) {
    case "stale":
    case "missing": return "undoStale";
    case "conflict": return "undoConflict";
    case "reference": return "undoReference";
    case "active": return "undoActive";
    default: return "undoFailed";
  }
}
export function HistoryButton({ onRefresh }: { onRefresh: () => Promise<void> }) {
  useMediaConversionEvents();
  const context = useWorkspaceStore(historyContext);
  const workspaceRevision = useWorkspaceStore((state) => state.workspaceReplacementRevision);
  const [dialog, setDialog] = useState<{
    content: ReturnType<typeof resolveMediaConversionDialog>;
    workspaceRevision: number;
    key: number;
  } | null>(null);
  const dialogKey = useRef(0);

  useEffect(() => subscribeToMediaConversionDialogs(window, (request) => {
    const workspace = useWorkspaceStore.getState();
    const conversion = useMediaConversionStore.getState();
    if (!("cueIds" in request) && !conversion.jobs.some((job) => job.id === request.id)) {
      conversion.upsert(request);
    }
    const content = resolveMediaConversionDialog(request, workspace.cues, conversion.jobs, conversion.batches);
    if (content.targets.length || content.job) {
      setDialog({ content, workspaceRevision: workspace.workspaceReplacementRevision, key: ++dialogKey.current });
    }
  }), []);

  const conversionDialog = dialog?.workspaceRevision === workspaceRevision ? dialog : null;
  const current = conversionDialog?.content;
  const onClose = () => setDialog(null);
  return <>
    <ScopedHistoryButton key={context} context={context} onRefresh={onRefresh} dialogOpen={!!conversionDialog} />
    {conversionDialog && current && createPortal(
      current.targets[0] ? <MediaConverterDialog
        key={conversionDialog.key}
        cue={current.targets[0]}
        cues={current.targets}
        infoOnly={current.infoOnly}
        initialJob={current.job}
        initialJobs={current.batch}
        onClose={onClose}
        onRefresh={() => void onRefresh()}
      /> : current.job && <DetachedMediaConversionDialog key={conversionDialog.key} initialJob={current.job} onClose={onClose} />,
      document.body,
    )}
  </>;
}

function ScopedHistoryButton({ context, onRefresh, dialogOpen }: {
  context: string;
  onRefresh: () => Promise<void>;
  dialogOpen: boolean;
}) {
  const { locale, t } = useLocale();
  const copy = historyText[locale];
  const conversions = useMediaConversionStore((state) => state.jobs);
  const normalizations = useNormalizationQueue((state) => state.jobs);
  const cues = useWorkspaceStore((state) => state.cues);
  const normalizationJobs = visibleNormalizationJobs(normalizations);
  const isCurrent = () => context === historyContext(useWorkspaceStore.getState());
  const active = conversions.filter((job) => isActive(job.status)).length + normalizationJobs.filter((job) => isActive(job.status)).length;
  const errors = conversions.filter((job) => job.status === "failed").length + normalizationJobs.filter((job) => job.status === "error").length;
  const [requestedOpen, setOpen] = useState(false);
  const open = requestedOpen && !dialogOpen;
  const [entries, setEntries] = useState<CueHistoryEntry[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<ReturnType<typeof undoErrorKey> | "cancelFailed" | null>(null);
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState<ReturnType<typeof historyPopoverPosition>>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);

  function close(focusTrigger = false) {
    setOpen(false);
    setActionError(null);
    if (focusTrigger) trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (dialogOpen) setOpen(false);
  }, [dialogOpen]);
  useLayoutEffect(() => {
    if (!open) return;
    const element = trigger.current;
    if (!element) return;
    const update = () => setPosition(historyPopoverPosition(element.getBoundingClientRect(), {
      width: window.innerWidth, height: window.innerHeight,
    }));
    update();
    panel.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!element.contains(event.target as Node) && !panel.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer.disconnect();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let mounted = true;
    let request = 0;
    const isCurrent = () => context === historyContext(useWorkspaceStore.getState());
    async function read() {
      const currentRequest = ++request;
      try {
        const history = await invoke<CueHistoryEntry[]>("get_cue_history");
        if (mounted && isCurrent() && request === currentRequest) {
          setEntries(history);
          setLoadError(false);
        }
      } catch {
        if (mounted && isCurrent() && request === currentRequest) setLoadError(true);
      }
    }
    const subscriptions = ["workspace-modified", "cue-list-refresh"].map((event) => listen(event, read));
    // Read again once the listeners are installed so edits during subscription are covered.
    void Promise.allSettled(subscriptions).then(() => { if (mounted) void read(); });
    return () => {
      mounted = false;
      for (const subscription of subscriptions) void subscription.then((stop) => stop()).catch(() => undefined);
    };
  }, [context, open]);

  async function undo(selected: NonNullable<ReturnType<typeof historyUndoSelection>>) {
    if (busy || !isCurrent()) return;
    setBusy(true);
    setActionError(null);
    try {
      await invoke<void>("undo_cue_history", { expectedHeadId: selected.expectedHeadId, targetId: selected.targetId });
      if (isCurrent()) await onRefresh();
    } catch (error) {
      console.error(error);
      if (isCurrent()) setActionError(undoErrorKey(error));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function cancelConversion(job: MediaConversionJob) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await cancelMediaConversion(job.id);
      const current = useMediaConversionStore.getState().jobs.find((item) => item.id === job.id);
      const next = await getMediaConversionStatus(job.id).catch(() => undefined);
      if (next && current === useMediaConversionStore.getState().jobs.find((item) => item.id === job.id)) {
        useMediaConversionStore.getState().upsert(next);
      }
    } catch (error) {
      console.error(error);
      if (isCurrent()) setActionError("cancelFailed");
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }
  const results = conversions.filter((job) => job.status === "completed" || job.status === "cancelled").length;
  const badgeCount = active || errors || results;
  const triggerLabel = [
    copy.title,
    active > 0 && `${copy.active} · ${active}`,
    errors > 0 && `${copy.errors} · ${errors}`,
    results > 0 && `${copy.results} · ${results}`,
  ].filter(Boolean).join(" · ");
  return <>
    <button
      ref={trigger}
      type="button"
      className="cue-history-trigger"
      aria-expanded={open}
      aria-controls={open ? "cue-history-panel" : undefined}
      aria-label={triggerLabel}
      title={triggerLabel}
      onClick={() => {
        if (open) close();
        else { setEntries(null); setLoadError(false); setOpen(true); }
      }}
      data-history-keys={open || undefined}
    >
      <ClockCounterClockwise size={17} aria-hidden="true" />
      <span className="cue-history-trigger-label">{copy.title}</span>
      <span className="cue-history-badge" aria-hidden="true" data-error={active === 0 && errors > 0} data-finished={active === 0 && errors === 0 && results > 0}>
        {badgeCount > 99 ? "99+" : badgeCount || null}
      </span>
    </button>
    {open && createPortal(
      <section
        ref={panel}
        id="cue-history-panel"
        role="region"
        aria-label={copy.title}
        tabIndex={-1}
        className="cue-history-panel"
        style={position}
        data-history-keys
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); close(true); }
        }}
      >
        <header><strong>{copy.title}</strong><button type="button" onClick={() => close(true)} aria-label={t("common.close")}><X size={15} /></button></header>
        <div className="cue-history-body">
          {actionError && <p role="alert" className="cue-history-error">{copy[actionError]}</p>}
          <div className="cue-history-jobs-heading">
            <h3>{copy.jobs}</h3>
            {(conversions.some((job) => !isActive(job.status)) || normalizationJobs.some((job) => !isActive(job.status)))
              && <button type="button" disabled={busy} onClick={() => {
                useMediaConversionStore.getState().clearFinished();
                useNormalizationQueue.getState().clearFinished();
              }}>{t("mediaConversion.clear")}</button>}
          </div>
          {!normalizationJobs.length && !conversions.length && <p>{copy.noJobs}</p>}
          {normalizationJobs.slice().reverse().map((job) => {
            const status = job.status === "queued" ? copy.queued : job.status === "running" ? copy.running
              : job.status === "cancelled" ? t("mediaConversion.cancelled") : t("mediaConversion.failed");
            return <div key={job.id} className="cue-history-row">
              <div><strong>{job.name}</strong><small>{copy.normalization} · {status}</small>
                {job.status === "error" && <small className="cue-history-error">{t(normalizationErrorKey(job.error))}</small>}
              </div>
              {isActive(job.status) && <button type="button" onClick={() => useNormalizationQueue.getState().cancel(job.id)}>{t("common.cancel")}</button>}
            </div>;
          })}
          {conversions.slice().reverse().map((job) => (
            <HistoryConversionRow
              key={job.id}
              job={job}
              cueName={findMediaConversionCue(cues, job.cue_id)?.name}
              disabled={busy}
              onOpen={() => { close(); requestMediaConversionDialog(job); }}
              onCancel={() => void cancelConversion(job)}
            />
          ))}
          <h3>{copy.edits}</h3>
          {loadError ? <p role="alert">{copy.readFailed}</p> : entries === null ? <p>{t("status.loading")}</p> : !entries.length && <p>{copy.empty}</p>}
          {entries?.map((entry) => <div key={entry.id} className="cue-history-row">
            <div>
              {entry.cues.map((cue) => <div key={cue.id}>
                <strong title={cue.name}>{cue.name}</strong>
                <small>{historyChangeLabels(cue.changes, locale).join(", ")}</small>
              </div>)}
              <small>{new Date(entry.created_at_ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}</small>
            </div>
            <button type="button" disabled={busy || loadError} onClick={() => {
              const selected = historyUndoSelection(entries, entry);
              if (selected) void undo(selected);
            }}>{copy.undo}</button>
          </div>)}
        </div>
      </section>,
      document.body,
    )}
  </>;
}

export function HistoryConversionRow({ job, cueName, disabled, onOpen, onCancel }: {
  job: MediaConversionJob;
  cueName?: string;
  disabled: boolean;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const { locale, t } = useLocale();
  const copy = historyText[locale];
  const filename = job.input_path.split(/[\\/]/).pop() || job.input_path;
  const progress = isActive(job.status) ? conversionProgress(job) : null;
  const status = job.status === "queued" ? copy.queued
    : job.status === "running" ? `${copy.running} ${Math.round((progress ?? 0) * 100)}%`
    : t(`mediaConversion.${job.status}`);
  const error = job.error_category === "input" ? copy.conversionInput : job.error_category === "output" ? copy.conversionOutput
    : job.error_category === "runtime_missing" ? t("normalization.errors.MISSING_RUNTIME") : copy.conversionError;
  const openLabel = job.status === "completed" ? t("mediaConversion.openCompleted") : t("mediaConversion.details");
  return <div className="cue-history-row">
    <button type="button" className="cue-history-job-summary" aria-haspopup="dialog" disabled={disabled} onClick={onOpen} title={job.input_path}>
      <strong>{cueName || filename}</strong>
      <small>{copy.conversion} · {status}</small>
      {progress !== null && <progress aria-label={status} max={1} value={progress} />}
      {job.status === "failed" && <small title={job.error ?? undefined} className="cue-history-error">{error}</small>}
    </button>
    {isActive(job.status)
      ? <button type="button" disabled={disabled} onClick={onCancel}>{t("common.cancel")}</button>
      : <button type="button" aria-haspopup="dialog" disabled={disabled} onClick={onOpen}>{openLabel}</button>}
  </div>;
}
