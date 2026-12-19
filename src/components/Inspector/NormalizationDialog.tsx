import { useCallback, useEffect, useRef, useState } from "react";
import { confirm, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { NormalizationOptions, NormalizationProfile } from "../../lib/types";
import { analyzeAudioNormalization, cancelAudioNormalization, exportAudioNormalization } from "../../lib/commands";
import { useLocale } from "../../i18n";
import { dialogActionButtonStyle, dialogActionFooterStyle } from "../common/dialogActionStyles";
import { Section, inputStyle } from "./Field";
import { DEFAULT_NORMALIZATION_OPTIONS, disableNormalization, formatPeakTarget, formatPrecise, normalizationBackupPath, normalizationErrorKey, normalizationOptionsAfterChange, normalizationPreviewIssue, normalizationRequestIsCurrent, normalizationResult, normalizationSource, normalizationSourceKey, parseNormalizationNumber, peakDisplayToDb, peakTargetUnitView, previewNormalizationProfile, profileMatchesSource, runNormalizationTransaction, type NormalizationCue, type PeakDisplayUnit } from "./normalizationModel";
import { NormalizationWaveform } from "./WaveformViewer";
import "./NormalizationDialog.css";

type SingleProps = {
  cue: NormalizationCue;
  profile: NormalizationProfile | null;
  onSave: (patch: { normalization: NormalizationProfile }) => boolean | Promise<boolean>;
  onSourceExported: () => Promise<void>;
};
type BatchProps = {
  batch: {
    cues: readonly [NormalizationCue, ...NormalizationCue[]];
    onApply: (options: NormalizationOptions) => void;
  };
};
type Props = (SingleProps | BatchProps) & { onClose: () => void };
type PendingCommit = { kind: "apply" | "remove"; beforeProfileKey: string; expected?: NormalizationProfile };

const dialogStyle: React.CSSProperties = {
  width: "min(900px, calc(100vw - 28px))", maxHeight: "min(94vh, 900px)", minHeight: 0, overflow: "hidden",
  display: "flex", flexDirection: "column", padding: 16, borderRadius: 8,
  background: "var(--wc-bg-surface)", border: "1px solid var(--wc-border-strong)",
  boxShadow: "0 12px 36px rgba(0,0,0,.5)", color: "var(--wc-text)",
};
const buttonStyle: React.CSSProperties = { ...dialogActionButtonStyle, background: "var(--wc-bg-app)", border: "1px solid var(--wc-border-strong)", borderRadius: 4, color: "var(--wc-text)", cursor: "pointer", fontSize: 12 };

export function NormalizationDialog(props: Props) {
  const single = "cue" in props ? props : null;
  const batch = "batch" in props ? props.batch : null;
  const { onClose } = props;
  const { t } = useLocale();
  const [previewCueId, setPreviewCueId] = useState(batch?.cues[0].id);
  const cue = "batch" in props
    ? props.batch.cues.find((item) => item.id === previewCueId) ?? props.batch.cues[0]
    : props.cue;
  const profile = single?.profile ?? null;
  const dialogRef = useRef<HTMLElement>(null);
  const scopeChoiceRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<{ id: string; generation: number; kind: "analysis" | "export" } | null>(null);
  const generationRef = useRef(0);
  const source = normalizationSource(cue);
  const sourceKey = normalizationSourceKey(cue);
  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;
  const cueIdRef = useRef(cue.id);
  cueIdRef.current = cue.id;
  const profileKey = JSON.stringify(profile);
  const profileKeyRef = useRef(profileKey);
  profileKeyRef.current = profileKey;
  const pendingCommitRef = useRef<PendingCommit | null>(null);
  const settingsCueIdRef = useRef(cue.id);
  const [options, setOptions] = useState(() => normalizationOptionsAfterChange(profile, true) ?? DEFAULT_NORMALIZATION_OPTIONS);
  const [peakUnit, setPeakUnit] = useState<PeakDisplayUnit>("percent");
  const [targetDraft, setTargetDraft] = useState(() => options.mode === "peak" ? formatPeakTarget(options.target_db, peakUnit) : formatPrecise(options.target_db));
  const [limitDraft, setLimitDraft] = useState(() => String(options.peak_limit_db));
  const canonicalPeakTargetRef = useRef(options.target_db);
  const targetDraftEditedRef = useRef(false);
  const [candidate, setCandidate] = useState<{ sourceKey: string; profile: NormalizationProfile } | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [scopeChoice, setScopeChoice] = useState<"overwrite" | "save_as" | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportCancelRequested, setExportCancelRequested] = useState(false);
  const exportOperationRef = useRef<{ id: string; cueId: string } | null>(null);
  const mountedRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [errorBackupPath, setErrorBackupPath] = useState<string | null>(null);
  const [lastAppliedCandidate, setLastAppliedCandidate] = useState<NormalizationProfile | null>(null);
  const targetDraftRef = useRef(targetDraft);
  const limitDraftRef = useRef(limitDraft);
  targetDraftRef.current = targetDraft;
  limitDraftRef.current = limitDraft;

  const invalidateAnalysis = useCallback(() => {
    const active = requestRef.current;
    if (active?.kind === "export") return;
    generationRef.current += 1;
    requestRef.current = null;
    if (active) void cancelAudioNormalization(active.id).catch(() => undefined);
    setAnalyzing(false);
  }, []);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const active = requestRef.current;
      requestRef.current = null;
      exportOperationRef.current = null;
      if (active) void cancelAudioNormalization(active.id).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const cueChanged = settingsCueIdRef.current !== cue.id;
    settingsCueIdRef.current = cue.id;
    const pending = pendingCommitRef.current;
    let commitError: string | null = null;
    if (pending && profileKey !== pending.beforeProfileKey) {
      if (pending.kind === "apply" && pending.expected && profile?.enabled && profileMatchesSource(profile, source)
        && profile.mode === pending.expected.mode && profile.target_db === pending.expected.target_db
        && profile.peak_limit_db === pending.expected.peak_limit_db && profile.gain_db === pending.expected.gain_db) {
        setLastAppliedCandidate(pending.expected);
        setError(null);
      } else if (pending.kind === "remove" && profile?.enabled === false) {
        setError(null);
      } else {
        commitError = "normalization.errors.SAVE_FAILED";
      }
      pendingCommitRef.current = null;
    } else {
      setLastAppliedCandidate(null);
    }
    invalidateAnalysis();
    setCandidate(profile?.enabled && profileMatchesSource(profile, source) ? { sourceKey, profile } : null);
    setError(commitError);
    const nextOptions = batch ? null : normalizationOptionsAfterChange(profile, cueChanged);
    if (nextOptions) {
      setOptions(nextOptions);
      canonicalPeakTargetRef.current = nextOptions.target_db;
      targetDraftEditedRef.current = false;
      const nextUnit = cueChanged ? "percent" : peakUnit;
      setPeakUnit(nextUnit);
      const nextTargetDraft = nextOptions.mode === "peak" ? formatPeakTarget(nextOptions.target_db, nextUnit) : formatPrecise(nextOptions.target_db);
      setTargetDraft(nextTargetDraft);
      targetDraftRef.current = nextTargetDraft;
      setLimitDraft(String(nextOptions.peak_limit_db));
      limitDraftRef.current = String(nextOptions.peak_limit_db);
    }
  }, [sourceKey, profileKey, invalidateAnalysis]);

  useEffect(() => { setLastAppliedCandidate(null); }, [sourceKey]);

  useEffect(() => {
    if (!scopeChoice) return;
    const section = scopeChoiceRef.current;
    if (!section) return;
    section.scrollIntoView({ block: "nearest" });
    section.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [scopeChoice]);

  const isRequestCurrent = (id: string, generation: number, requestKey: string, requestProfileKey: string) =>
    normalizationRequestIsCurrent({ id, generation, sourceKey: requestKey }, { id: requestRef.current?.id ?? null, generation: generationRef.current, sourceKey: sourceKeyRef.current })
    && profileKeyRef.current === requestProfileKey;

  const currentOptions = (): NormalizationOptions | null => {
    const targetValue = parseNormalizationNumber(targetDraftRef.current, options.mode === "peak" && peakUnit === "percent" ? 0.1 : options.mode === "peak" ? -60 : -70, options.mode === "peak" && peakUnit === "percent" ? 100 : options.mode === "peak" ? 0 : -5);
    const target = options.mode === "peak" && !targetDraftEditedRef.current
      ? canonicalPeakTargetRef.current
      : targetValue === null ? null : options.mode === "peak" ? peakDisplayToDb(targetValue, peakUnit) : targetValue;
    const peakLimit = options.mode === "lufs" ? parseNormalizationNumber(limitDraftRef.current, -9, 0) : options.peak_limit_db;
    if (target === null || peakLimit === null) return null;
    return { ...options, target_db: target, peak_limit_db: peakLimit };
  };

  const updateDraft = (field: "target" | "limit", value: string) => {
    if (requestRef.current) invalidateAnalysis();
    setError(null);
    if (field === "target") { targetDraftRef.current = value; targetDraftEditedRef.current = true; setTargetDraft(value); }
    else { limitDraftRef.current = value; setLimitDraft(value); }
  };

  const commitDraft = () => {
    const next = currentOptions();
    if (next) {
      setOptions(next);
      canonicalPeakTargetRef.current = next.target_db;
      targetDraftEditedRef.current = false;
      setTargetDraft(options.mode === "peak" ? formatPeakTarget(next.target_db, peakUnit) : formatPrecise(next.target_db));
      setLimitDraft(String(next.peak_limit_db));
      targetDraftRef.current = options.mode === "peak" ? formatPeakTarget(next.target_db, peakUnit) : formatPrecise(next.target_db);
      limitDraftRef.current = String(next.peak_limit_db);
    }
  };

  const changePeakUnit = (nextUnit: PeakDisplayUnit) => {
    if (peakUnit === nextUnit) return;
    const current = currentOptions();
    if (!current) { setError("normalization.errors.INVALID_SETTINGS"); return; }
    const view = peakTargetUnitView(current.target_db, nextUnit);
    const nextDraft = view.draft;
    canonicalPeakTargetRef.current = view.targetDb;
    targetDraftEditedRef.current = false;
    setPeakUnit(nextUnit);
    setOptions({ ...options, target_db: view.targetDb });
    setTargetDraft(nextDraft);
    targetDraftRef.current = nextDraft;
    setError(null);
  };

  const calculate = async () => {
    const requestedOptions = currentOptions();
    if (!requestedOptions) { setError("normalization.errors.INVALID_SETTINGS"); return; }
    setOptions(requestedOptions);
    canonicalPeakTargetRef.current = requestedOptions.target_db;
    targetDraftEditedRef.current = false;
    const nextTargetDraft = requestedOptions.mode === "peak" ? formatPeakTarget(requestedOptions.target_db, peakUnit) : formatPrecise(requestedOptions.target_db);
    setTargetDraft(nextTargetDraft);
    targetDraftRef.current = nextTargetDraft;
    setLimitDraft(String(requestedOptions.peak_limit_db));
    invalidateAnalysis();
    const generation = generationRef.current;
    const requestKey = sourceKey;
    const requestProfileKey = profileKey;
    const requestId = crypto.randomUUID();
    requestRef.current = { id: requestId, generation, kind: "analysis" };
    setAnalyzing(true);
    setError(null);
    try {
      await runNormalizationTransaction({
        analyze: () => analyzeAudioNormalization(cue.id, requestedOptions, requestId),
        isCurrent: () => isRequestCurrent(requestId, generation, requestKey, requestProfileKey),
        save: (result) => {
          if (!profileMatchesSource(result, source)) throw "STALE_SOURCE";
          setCandidate({ sourceKey: requestKey, profile: result });
        },
      });
    } catch (e) {
      if (isRequestCurrent(requestId, generation, requestKey, requestProfileKey)) setError(normalizationErrorKey(e));
    } finally {
      if (requestRef.current?.id === requestId) {
        requestRef.current = null;
        setAnalyzing(false);
      }
    }
  };

  const requestedPreviewOptions = currentOptions();
  const previewProfile = candidate?.sourceKey === sourceKey && requestedPreviewOptions
    ? previewNormalizationProfile(candidate.profile, requestedPreviewOptions) : null;
  const candidateIssue = previewProfile && requestedPreviewOptions ? normalizationPreviewIssue(previewProfile, requestedPreviewOptions) : null;
  const effectiveCandidate = candidateIssue ? null : previewProfile;

  const apply = async () => {
    if (batch) {
      const requestedOptions = currentOptions();
      if (!requestedOptions) { setError("normalization.errors.INVALID_SETTINGS"); return; }
      invalidateAnalysis();
      batch.onApply(requestedOptions);
      onClose();
      return;
    }
    if (!single || !effectiveCandidate) return;
    invalidateAnalysis();
    setApplying(true);
    setError(null);
    const pending: PendingCommit = { kind: "apply", beforeProfileKey: profileKey, expected: effectiveCandidate };
    pendingCommitRef.current = pending;
    try {
      const saved = await single.onSave({ normalization: effectiveCandidate });
      if (!saved) throw "SAVE_FAILED";
    } catch (e) {
      pendingCommitRef.current = null;
      setError(normalizationErrorKey(e));
    } finally {
      setApplying(false);
    }
  };

  const remove = async () => {
    if (!single || !profile?.enabled) return;
    invalidateAnalysis();
    setApplying(true);
    setError(null);
    const pending: PendingCommit = { kind: "remove", beforeProfileKey: profileKey };
    pendingCommitRef.current = pending;
    try {
      const saved = await single.onSave({ normalization: disableNormalization(profile) });
      if (!saved) throw "SAVE_FAILED";
    } catch (e) {
      pendingCommitRef.current = null;
      setError(normalizationErrorKey(e));
    } finally {
      setApplying(false);
    }
  };

  const hasTrim = source.start_time_ms !== null || source.end_time_ms !== null;
  const exportFile = async (scope: "whole" | "trimmed", saveAs: boolean) => {
    const requestedOptions = currentOptions();
    if (!requestedOptions) { setError("normalization.errors.INVALID_SETTINGS"); return; }
    if (!single || !cue.file_path || exporting || applying || analyzing) return;
    const initiatedCueId = cue.id;
    const initiatedSourceKey = sourceKey;
    setScopeChoice(null);
    setError(null);
    setExportStatus(null);
    setExportCancelRequested(false);
    let destinationPath: string | null = null;
    let allowOverwrite = false;
    try {
      if (saveAs || scope === "trimmed") {
        const video = cue.cue_type === "video";
        const filters = video
          ? [{ name: t("normalization.videoFiles"), extensions: ["mkv", "mp4", "mov", "webm"] }]
          : [{ name: t("normalization.audioFiles"), extensions: ["wav", "flac", "aiff", "mp3", "m4a", "aac", "ogg"] }];
        const sourceName = cue.file_path.split(/[\\/]/).pop() ?? cue.name;
        const dot = sourceName.lastIndexOf(".");
        const basename = dot > 0 ? sourceName.slice(0, dot) : sourceName;
        destinationPath = await saveDialog({ filters, defaultPath: `${basename}_normalized.${video ? "mkv" : "wav"}` });
        if (typeof destinationPath !== "string") return;
        // The native save dialog asks before replacing an existing destination.
        allowOverwrite = true;
      } else {
        const sourceExt = cue.file_path.split(".").pop()?.toLowerCase();
        const warning = [t("normalization.replaceSourceWarning"), ["mp3", "aac", "m4a", "ogg", "opus"].includes(sourceExt ?? "") ? t("normalization.lossyOverwriteWarning") : ""].filter(Boolean).join("\n\n");
        const approved = await confirm(warning, { title: t("normalization.replaceSourceTitle"), kind: "warning" });
        if (!approved) return;
        allowOverwrite = true;
      }
    } catch (e) {
      setError("normalization.errors.OUTPUT_FAILED");
      return;
    }
    if (!mountedRef.current || sourceKeyRef.current !== initiatedSourceKey || cueIdRef.current !== initiatedCueId) return;

    invalidateAnalysis();
    const generation = generationRef.current;
    const requestId = crypto.randomUUID();
    requestRef.current = { id: requestId, generation, kind: "export" };
    exportOperationRef.current = { id: requestId, cueId: initiatedCueId };
    setExporting(true);
    try {
      const result = await exportAudioNormalization(cue.id, requestedOptions, scope, destinationPath, allowOverwrite, requestId);
      if (exportOperationRef.current?.id !== requestId || cueIdRef.current !== initiatedCueId) return;
      const gainText = `${result.gainDb >= 0 ? "+" : ""}${result.gainDb.toFixed(1)}`;
      setExportStatus(`${t("normalization.exportWritten", { path: result.outputPath, gain: gainText })}${result.limited ? ` · ${t("normalization.exportLimited")}` : ""}`);
      if (result.replacedSource) {
        try { await single.onSourceExported(); }
        catch { setError("normalization.errors.REFRESH_FAILED"); }
      }
    } catch (e) {
      if (exportOperationRef.current?.id === requestId && cueIdRef.current === initiatedCueId) {
        const key = normalizationErrorKey(e);
        const backupPath = key === "normalization.errors.OUTPUT_FAILED" ? normalizationBackupPath(e) : null;
        setErrorBackupPath(backupPath);
        setError(backupPath ? "normalization.errors.OUTPUT_FAILED_BACKUP" : key);
      }
    } finally {
      if (exportOperationRef.current?.id === requestId) {
        if (requestRef.current?.id === requestId) requestRef.current = null;
        exportOperationRef.current = null;
        setExporting(false);
      }
    }
  };
  const beginFileSave = (saveAs: boolean) => {
    if (hasTrim) { setScopeChoice(saveAs ? "save_as" : "overwrite"); return; }
    void exportFile("whole", saveAs);
  };
  const cancelExport = () => {
    const active = exportOperationRef.current;
    if (!active) return;
    setExportCancelRequested(true);
    void cancelAudioNormalization(active.id).catch(() => {
      setExportCancelRequested(false);
      setError("normalization.errors.OUTPUT_FAILED");
    });
  };

  const close = () => { if (applying || exporting) return; invalidateAnalysis(); onClose(); };
  const onDialogKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); if (!applying && !exporting) { if (scopeChoice) setScopeChoice(null); else close(); } return; }
    if (event.key === "Tab") {
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [])];
      if (focusable.length === 0) { event.preventDefault(); dialogRef.current?.focus(); }
      else if (event.shiftKey && (document.activeElement === focusable[0] || document.activeElement === dialogRef.current)) { event.preventDefault(); focusable[focusable.length - 1].focus(); }
      else if (!event.shiftKey && document.activeElement === focusable[focusable.length - 1]) { event.preventDefault(); focusable[0].focus(); }
    }
  };
  const differentDraft = Boolean(profile?.enabled && (!requestedPreviewOptions || options.mode !== profile.mode || requestedPreviewOptions.mode !== profile.mode || requestedPreviewOptions.target_db !== profile.target_db || requestedPreviewOptions.peak_limit_db !== profile.peak_limit_db));
  const profileCurrent = profile ? profileMatchesSource(profile, source) : false;
  const appliedCandidate = lastAppliedCandidate ?? effectiveCandidate;
  const applied = Boolean(profile?.enabled && profileCurrent && appliedCandidate && profile.mode === appliedCandidate.mode && profile.target_db === appliedCandidate.target_db && profile.peak_limit_db === appliedCandidate.peak_limit_db && profile.gain_db === appliedCandidate.gain_db);
  const mediaName = cue.file_path?.split(/[\\/]/).pop() || "";

  return <div role="presentation" onClick={(e) => e.stopPropagation()} style={{ position: "fixed", inset: 0, zIndex: 12000, display: "grid", placeItems: "center", background: "rgba(0,0,0,.62)" }}>
    <section className="normalization-dialog" ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="normalization-title" tabIndex={-1} onKeyDown={onDialogKeyDown} onKeyUp={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} style={dialogStyle}>
      <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 8 }}>
        <div style={{ minWidth: 0 }}><h2 id="normalization-title" style={{ margin: 0, fontSize: 16 }}>{t("normalization.title")}</h2><div title={cue.file_path ?? undefined} style={{ marginTop: 3, fontSize: 11, color: "var(--wc-text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cue.name} · {mediaName}</div></div>
        <button type="button" onClick={close} disabled={applying || exporting} className="normalization-action" style={buttonStyle}>{t("common.close")}</button>
      </header>
      <div style={{ overflowY: "auto", minHeight: 0, paddingRight: 3, display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, color: "var(--wc-text-secondary)" }}>{t("normalization.mode")}</span>
          <select value={options.mode} disabled={analyzing || applying || exporting} onChange={(e) => {
            const mode = e.target.value as NormalizationOptions["mode"];
            invalidateAnalysis(); setError(null);
            const defaultTarget = mode === "peak" ? DEFAULT_NORMALIZATION_OPTIONS.target_db : -18;
            if (mode === "peak") setPeakUnit("percent");
            setOptions({ ...options, mode, target_db: defaultTarget });
            canonicalPeakTargetRef.current = defaultTarget;
            targetDraftEditedRef.current = false;
            const defaultDraft = mode === "peak" ? formatPeakTarget(defaultTarget, "percent") : String(defaultTarget);
            setTargetDraft(defaultDraft);
            targetDraftRef.current = defaultDraft;
            setLimitDraft(String(options.peak_limit_db));
            limitDraftRef.current = String(options.peak_limit_db);
          }} style={{ ...inputStyle, cursor: "pointer", fontSize: 12, minWidth: 260, maxWidth: "100%" }}>
            <option value="peak">{t("normalization.modePeak")}</option><option value="lufs">{t("normalization.modeLufs")}</option>
          </select>
          <span style={{ fontSize: 11, color: "var(--wc-text-secondary)" }}>{t("normalization.channelsLinked")}</span>
        </div>
        {batch && <label style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12 }}>
          {t("normalization.previewCue")}
          <select value={cue.id} onChange={(e) => {
            invalidateAnalysis();
            setCandidate(null);
            setPreviewCueId(e.target.value);
          }} style={{ ...inputStyle, maxWidth: "100%" }}>
            {batch.cues.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>}
        <div className="normalization-wave-panel">
          <div className="normalization-wave-toolbar">
            <strong>{t("normalization.waveformTitle")}</strong>
            <div className="normalization-wave-legend" aria-label={t("normalization.waveformLegend")}>
              <span><i className="normalization-wave-before" />{t("normalization.before")}</span>
              <span className={effectiveCandidate ? "" : "normalization-wave-legend-inactive"}><i className="normalization-wave-after" />{t("normalization.after")}</span>
            </div>
          </div>
          <NormalizationWaveform key={cue.id} cue={cue} previewGainDb={effectiveCandidate?.gain_db ?? null} title={t("normalization.waveformTitle")} />
          <div className="normalization-wave-hint">{t(batch ? "normalization.waveformHint" : "normalization.trimWaveformHint")}</div>
        </div>
        {profile?.enabled && !profileCurrent && <div role="status" style={{ fontSize: 12, color: "#fbbf24" }}>{t("normalization.staleProfile")}</div>}
        {profile && !profile.enabled && <div role="status" style={{ fontSize: 12, color: "var(--wc-text-secondary)" }}>{t("normalization.disabled")}</div>}
        <div className="normalization-parameters">
          {options.mode === "peak" ? <div className="normalization-parameter-row">
            <NormalizationNumber disabled={analyzing || applying || exporting} label={t("normalization.normalizeTo")} draft={targetDraft} unit="" min={peakUnit === "db" ? -60 : 0.1} max={peakUnit === "db" ? 0 : 100}
              onChange={(v) => updateDraft("target", v)} onCommit={commitDraft} />
            <div className="normalization-unit-toggle" role="radiogroup" aria-label={t("normalization.targetUnit")}>
              {(["db", "percent"] as const).map((unit) => <label key={unit}><input type="radio" name="normalization-peak-unit" value={unit} checked={peakUnit === unit} disabled={analyzing || applying || exporting} onChange={() => changePeakUnit(unit)} /><span>{unit === "db" ? "dB" : "%"}</span></label>)}
            </div>
          </div> : <>
            <NormalizationNumber disabled={analyzing || applying || exporting} label={t("normalization.targetLufs")} draft={targetDraft} unit="LUFS" min={-70} max={-5}
              onChange={(v) => updateDraft("target", v)} onCommit={commitDraft} />
            <NormalizationNumber disabled={analyzing || applying || exporting} label={t("normalization.peakLimit")} draft={limitDraft} unit="dBTP" min={-9} max={0}
              onChange={(v) => updateDraft("limit", v)} onCommit={commitDraft} />
          </>}
          <div className="normalization-method-hint">{t(options.mode === "peak" ? "normalization.peakHint" : "normalization.lufsHint")}</div>
        </div>
        {effectiveCandidate && <NormalizationResultSummary candidate={effectiveCandidate} t={t} />}
        {single && <div className="normalization-file-hint">{t("normalization.fileOnlyHint")}</div>}
        {exporting && <div role="status" className="normalization-export-progress">{exportCancelRequested ? t("normalization.exportCancelling") : <><progress aria-label={t("normalization.exporting")} />{t("normalization.exporting")}</>} {!exportCancelRequested && <button type="button" onClick={cancelExport} className="normalization-action" style={buttonStyle}>{t("normalization.cancel")}</button>}</div>}
        {exportStatus && <div role="status" style={{ fontSize: 12, color: "var(--wc-accent)", overflowWrap: "anywhere" }}>{exportStatus}</div>}
        {candidateIssue && <div role="alert" style={{ color: "#fbbf24", fontSize: 12 }}>{t(normalizationErrorKey(candidateIssue))}</div>}
        {applied && <div role="status" style={{ color: "var(--wc-accent)", fontSize: 12 }}>{t("normalization.statusApplied")}</div>}
        {differentDraft && <div style={{ fontSize: 11, color: "var(--wc-text-secondary)" }}>{t("normalization.draftPending")}</div>}
        {scopeChoice && <div ref={scopeChoiceRef} role="group" aria-label={t("normalization.scopeTitle")} style={{ border: "1px solid var(--wc-border-strong)", borderRadius: 5, padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: 12 }}>{t("normalization.scopeTitle")}</strong>
          <div style={{ fontSize: 11, color: "var(--wc-text-secondary)" }}>{t("normalization.scopeHint")}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
            <button type="button" onClick={() => void exportFile("whole", scopeChoice === "save_as")} className="normalization-action" style={buttonStyle}>{t("normalization.wholeFile")}</button>
            <button type="button" onClick={() => void exportFile("trimmed", true)} className="normalization-action" style={buttonStyle}>{t("normalization.trimmedFile")}</button>
            <button type="button" onClick={() => setScopeChoice(null)} className="normalization-action" style={buttonStyle}>{t("common.cancel")}</button>
          </div>
        </div>}
        {error && <div role="alert" style={{ color: "#f87171", fontSize: 12, overflowWrap: "anywhere" }}>{t(error, errorBackupPath ? { path: errorBackupPath } : undefined)}</div>}
      </div>
      <footer className="normalization-dialog-footer" style={{ ...dialogActionFooterStyle, flex: "0 0 auto", marginTop: 12, alignItems: "center", justifyContent: batch ? "flex-end" : "space-between" }}>
        {single && <div className="normalization-footer-file">
          <div className="normalization-footer-actions">
            <button type="button" disabled={analyzing || applying || exporting || !cue.file_path || !requestedPreviewOptions} onClick={() => beginFileSave(false)} className="normalization-action" style={buttonStyle}>{t("normalization.saveFile")}</button>
            <button type="button" disabled={analyzing || applying || exporting || !cue.file_path || !requestedPreviewOptions} onClick={() => beginFileSave(true)} className="normalization-action" style={buttonStyle}>{t("normalization.saveFileAs")}</button>
          </div>
        </div>}
        <div className="normalization-footer-apply">
          {profile?.enabled && <button type="button" disabled={analyzing || applying || exporting} onClick={() => void remove()} className="normalization-action" style={buttonStyle}>{t("normalization.remove")}</button>}
          <button type="button" disabled={analyzing || applying || exporting || !cue.file_path} onClick={() => void calculate()} className="normalization-action" style={buttonStyle}>{analyzing ? t("normalization.analyzing") : t("normalization.calculate")}</button>
          {analyzing && <button type="button" onClick={invalidateAnalysis} className="normalization-action" style={buttonStyle}>{t("normalization.cancel")}</button>}
          <button type="button" disabled={applying || exporting || (batch ? !requestedPreviewOptions : !effectiveCandidate || applied)} onClick={() => void apply()} className="normalization-action" style={{ ...buttonStyle, background: "var(--wc-accent)", color: "var(--wc-accent-fg)" }}>{t(applying ? "normalization.applying" : batch ? "normalization.applyAll" : "normalization.applyResult")}</button>
        </div>
      </footer>
    </section>
  </div>;
}

function NormalizationNumber({ label, draft, unit, min, max, disabled = false, onChange, onCommit }: { label: string; draft: string; unit: string; min: number; max: number; disabled?: boolean; onChange: (value: string) => void; onCommit: () => void }) {
  return <label style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, fontSize: 12, color: "var(--wc-text-secondary)" }}>
    <span style={{ flex: 1, minWidth: 0 }}>{label}</span>
    <input type="text" inputMode="decimal" value={draft} disabled={disabled} onChange={(e) => onChange(e.target.value)} onBlur={onCommit} onKeyDown={(e) => { if (e.key === "Enter") { onCommit(); e.currentTarget.blur(); } }}
      aria-label={`${label} (${min}…${max}${unit ? ` ${unit}` : ""})`} style={{ ...inputStyle, width: 78, flexShrink: 0, padding: "5px 6px", fontSize: 12, textAlign: "right" }} />
    {unit && <span style={{ width: 38, fontSize: 11 }}>{unit}</span>}
  </label>;
}

export function NormalizationResultSummary({ candidate, t }: { candidate: NormalizationProfile; t: (key: string, vars?: Record<string, string | number>) => string }) {
  const result = normalizationResult(candidate);
  const rows = [
    [t("normalization.samplePeak"), `${candidate.measured_peak_db.toFixed(1)} dBFS`, `${result.peakDb.toFixed(1)} dBFS`],
    [t("normalization.truePeak"), `${candidate.measured_true_peak_db.toFixed(1)} dBTP`, `${result.truePeakDb.toFixed(1)} dBTP`],
    [t("normalization.measuredLoudness"), candidate.measured_lufs === null ? "—" : `${candidate.measured_lufs.toFixed(1)} LUFS`, result.loudness === null ? "—" : `${result.loudness.toFixed(1)} LUFS`],
  ];
  return <Section title={t("normalization.preview")}>
    <table className="normalization-result-table"><thead><tr><th></th><th>{t("normalization.before")}</th><th>{t("normalization.after")}</th></tr></thead><tbody>
      {rows.map(([label, before, after]) => <tr key={label}><th scope="row">{label}</th><td>{before}</td><td>{after}</td></tr>)}
    </tbody></table>
    <div style={{ marginTop: 7, fontSize: 12 }}>{t("normalization.gain")}: {candidate.gain_db >= 0 ? "+" : ""}{candidate.gain_db.toFixed(1)} {t("normalization.dbUnit")}</div>
    <div style={{ marginTop: 5, fontSize: 11, color: "var(--wc-text-secondary)" }}>{t("normalization.beforeManualLevel")}</div>
    {candidate.limited && result.loudness !== null && <div role="status" style={{ marginTop: 5, fontSize: 11 }}>{t("normalization.limited", { value: result.loudness.toFixed(1) })}</div>}
  </Section>;
}
