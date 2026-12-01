// Clip editor dock: a second inspector under the cue list for precise trim +
// slice editing on Audio and Video cues. Opened by the ⤢ button next to the
// inline waveform / filmstrip; audio cues can be auditioned in place.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AudioCueData, CueSummary, ImageCueData, NumberCueData, SliceList, VideoCueData, WaveformData } from "../../lib/types";
import { PLAY_COUNT_INFINITE } from "../../lib/types";
import { getCue, getMediaThumbnail, getVideoFilmstrip, getVideoFilmstripRange, getWaveformPeaks, previewCueOnHeadphones, stopCuePreview, stopPreview, controlCuePreview, seekCue, seekCueMedia, updateCue, setNumberActionOffset } from "../../lib/commands";
import { SliceTimeline } from "./SliceTimeline";
import { LiveTimeline, type NumberTimelineTrack } from "./LiveTimeline";
import type { TrimPainter, TrimView } from "../Inspector/TrimStrip";
import { useLocale } from "../../i18n";
import { useTimingStore } from "../../stores/timingStore";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { activeLiveMediaCandidates, canSeekProgramFromClipEditor, createManualLiveMediaSelection, previewPlayheadForCue, resolveLiveMediaSelection, type ClipEditorTab, type ManualLiveMediaSelection } from "../../lib/clipEditorPrefs";
import { findCueIsLoading, isCurrentClipLoad, previewUiForCue, shouldRetainCueDataForTarget, shouldRetryWaveform, type CueBoundPreviewUi } from "../../lib/clipEditorLoadGuards";
import { formatInspectorSaveError, isCurrentCueRequest, persistThenCommit } from "../Inspector/singleCueSave";
import { normalizeNumberCueData } from "../Inspector/numberModel";
import { CueTypeIcon } from "../common/CueTypeIcon";
import { EditorErrorBoundary } from "../common/EditorErrorBoundary";
import { createMediaPreviewIdentity, hasBlockingPreviewOverlay, shouldStepPreviewFrame } from "../Inspector/mediaPreviewModel";
import { VideoPreviewControls } from "../Inspector/VideoPreviewControls";
import { NumberPreviewControls } from "../Inspector/NumberPreview";
import { MediaPreview } from "../Inspector/MediaThumbnail";
import { resolveMediaPreviewKind } from "../Inspector/mediaPreviewModel";
import { useVideoPreviewTransport } from "../Inspector/mediaPreviewTransport";
import { applyNumberDragSnap, canReuseNumberWaveformAsset, composeGroupWaveform, cuePlaybackRate, cueSourceWindow, numberActionDuration, numberActionLooped, numberActionMaxResizeSpan, numberActionTimelineDeltaToSource, numberGroupTimelineActions, numberMasterDuration, numberMediaLayoutSignature, numberMediaSourceSignature, numberSourceSlicesToAction, numberVisualActions, snapNumberTime, type NumberVisualAction } from "./numberTimelineModel";
import { useNumberPreviewStore } from "../../stores/numberPreviewStore";
import { formatDurationMs } from "../CueList/formatDuration";
import { activeNormalizationMultiplier } from "../Inspector/normalizationModel";
import { liveTimingLabels as getLiveTimingLabels } from "./liveTimingLabels";
import { PresentationControls } from "../Presentation/PresentationControls";
import { resolveLivePresentationOwner } from "../Presentation/presentationNavigation";
import type { AudioFadeOverlay } from "./audioFadeModel";
import { useShallow } from "zustand/react/shallow";
import { editorPreviewCursorPosition, headphonePreviewStartPosition, PreviewSessionController, stepPreviewAndSyncHeadphones } from "./headphonePreviewTransport";
import {
  CLIP_EDITOR_BODY_PADDING_BOTTOM,
  CLIP_EDITOR_BODY_PADDING_TOP,
  CLIP_EDITOR_DOCK_BORDER_HEIGHT,
  CLIP_EDITOR_DOCK_HEIGHT,
  CLIP_EDITOR_DOCK_HEADER_HEIGHT,
  CLIP_EDITOR_LIVE_HEADER_COMPACT_HEIGHT,
  CLIP_EDITOR_PREVIEW_TIMELINE_HEIGHT,
  liveTimelineCanvasHeight,
  splitVideoTimelineHeight,
  usesCompactLiveHeader,
} from "./clipEditorLayout";
import { drawVideoFilmstripWindows, filmstripFrameAtSourceTime, videoFilmstripRequest, visibleFilmstripSourceWindows, type VideoFilmstripWindow } from "./videoFilmstripModel";

const FILMSTRIP_TILES = 16;
const FILMSTRIP_TILE_WIDTH = 160;
const VIDEO_CONTROLS_SLOT_WIDTH = 98;
const HEADER_CONTROLS_SLOT_WIDTH = 138;

// Number data is loaded through the same dock, but its child-media fields are
// intentionally optional here because the ordinary clip editor does not use them.
type ClipCue = AudioCueData | VideoCueData
  | (ImageCueData & Partial<Pick<VideoCueData, "start_time_ms" | "end_time_ms" | "slices" | "gain_envelope">>)
  | (NumberCueData & Partial<VideoCueData>);

type NumberEditableChild = NumberCueData["children"][number] & {
  start_time_ms?: number | null;
  end_time_ms?: number | null;
  display_duration_ms?: number | null;
};

type NumberMediaAsset = {
  cueId: string;
  filePath: string | null;
  sourceRevision?: string;
  filmstripKey: string | null;
  waveform: WaveformData | null;
  tiles: HTMLImageElement[] | null;
  filmstrips?: VideoFilmstripWindow[];
};

type NumberRangeAsset = {
  filePath: string;
  sourceRevision: string | null;
  windows: VideoFilmstripWindow[];
};

function cueNormalizationMultiplier(cue: CueSummary): number | null {
  if (cue.cue_type !== "audio" && cue.cue_type !== "video") return null;
  return activeNormalizationMultiplier(cue.normalization, {
    media_source_revision: cue.media_source_revision,
    start_time_ms: cue.start_time_ms ?? null,
    end_time_ms: cue.end_time_ms ?? null,
    rate: cue.cue_type === "audio" || cue.cue_type === "video" ? cuePlaybackRate(cue) : 1,
  });
}

function numberNormalizationMultipliers(children: CueSummary[]): Record<string, number> {
  const multipliers: Record<string, number> = {};
  const visit = (items: CueSummary[]) => {
    for (const child of items) {
      const multiplier = cueNormalizationMultiplier(child);
      if (multiplier !== null) multipliers[child.id] = multiplier;
      if (child.children) visit(child.children);
    }
  };
  visit(children);
  return multipliers;
}

function buildNumberTimelineTracks(
  numberCue: NumberCueData,
  numberAssets: Record<string, NumberMediaAsset>,
  timelineDurationMs: number,
  numberRangeStrips: Record<string, NumberRangeAsset> = {},
): NumberTimelineTrack[] {
  const mediaFor = (id: string) => {
    const media = numberAssets[id];
    if (!media) return undefined;
    const ownedDetail = numberRangeStrips[id];
    const detail = ownedDetail
      && ownedDetail.filePath === media.filePath
      && ownedDetail.sourceRevision === (media.sourceRevision ?? null)
      ? ownedDetail.windows
      : [];
    return detail.length ? { ...media, filmstrips: [...(media.filmstrips ?? []), ...detail] } : media;
  };
  const master = numberCue.children.find((child) => child.id === numberCue.number_master_id);
  const actions = numberVisualActions(numberCue);
  const groupTracks = (group: typeof numberCue.children[number], baseMs: number, limitMs: number, prefix: string): NumberTimelineTrack[] => {
    if (group.cue_type !== "group") return [];
    const segments = numberGroupTimelineActions(group, baseMs, limitMs, prefix).map((action) => ({
      id: action.id,
      name: action.name,
      startMs: action.timeline_start_ms ?? baseMs,
      endMs: action.timeline_end_ms ?? baseMs,
      cueType: action.cue_type as NumberTimelineTrack["cueType"],
      media: mediaFor(action.id),
      sourcePath: action.file_path ?? null,
      sourceRevision: action.media_source_revision ?? null,
      sourceStartMs: Math.max(0, action.start_time_ms ?? 0),
      sourceEndMs: Math.max(0, action.end_time_ms ?? action.file_duration_ms ?? action.duration_ms ?? action.cached_duration_ms ?? 0),
      maxDurationMs: numberActionDuration(action, limitMs),
      looped: action.looped,
      rate: action.cue_type === "audio" || action.cue_type === "video" ? action.rate ?? 1 : 1,
      normalizationMultiplier: cueNormalizationMultiplier(action) ?? undefined,
      readonly: true,
    }));
    return [{ id: group.id, name: `Group · ${group.name}`, startMs: baseMs, endMs: limitMs, cueType: "group", readonly: true, segments }];
  };
  const masterTracks = master?.cue_type === "group"
    ? groupTracks(master, 0, timelineDurationMs, master.name)
    : master
      ? [{ id: master.id, name: master.name, startMs: 0, endMs: numberMasterDuration(numberCue), sourceStartMs: cueSourceWindow(master).startMs, sourceEndMs: cueSourceWindow(master).endMs, master: true, looped: numberActionLooped(master as NumberVisualAction), rate: master.cue_type === "audio" || master.cue_type === "video" ? cuePlaybackRate(master) : 1, cueType: master.cue_type as NumberTimelineTrack["cueType"], media: mediaFor(master.id), sourcePath: master.file_path ?? null, sourceRevision: master.media_source_revision ?? null, normalizationMultiplier: cueNormalizationMultiplier(master) ?? undefined }]
      : [];
  const actionTracks: NumberTimelineTrack[] = [];
  for (const action of actions) {
    if (action.cue_type === "group") {
      actionTracks.push(...groupTracks(action, action.timeline_start_ms ?? 0, action.timeline_end_ms ?? timelineDurationMs, action.name));
      continue;
    }
    const sourceStartMs = Math.max(0, action.start_time_ms ?? 0);
    const sourceDurationMs = Math.max(0, action.file_duration_ms ?? action.duration_ms ?? action.cached_duration_ms ?? 0);
    actionTracks.push({
      id: action.id, name: action.name, startMs: action.timeline_start_ms ?? 0, endMs: action.timeline_end_ms ?? 0,
      cueType: action.cue_type as NumberTimelineTrack["cueType"], media: mediaFor(action.id), sourceStartMs,
      sourcePath: action.file_path ?? null,
      sourceRevision: action.media_source_revision ?? null,
      sourceEndMs: Math.max(sourceStartMs, action.end_time_ms ?? sourceDurationMs),
      maxDurationMs: numberActionMaxResizeSpan(action, timelineDurationMs), looped: action.looped,
      rate: action.cue_type === "audio" || action.cue_type === "video" ? action.rate ?? 1 : 1,
      normalizationMultiplier: cueNormalizationMultiplier(action) ?? undefined,
    });
  }
  return [...masterTracks, ...actionTracks];
}

function normalizeSlices(s: SliceList | undefined): SliceList {
  return { markers: s?.markers ?? [], play_counts: s?.play_counts ?? [1] };
}

function findCueSummary(cues: CueSummary[], id: string): CueSummary | null {
  for (const cue of cues) {
    if (cue.id === id) return cue;
    if (cue.children) {
      const child = findCueSummary(cue.children, id);
      if (child) return child;
    }
  }
  return null;
}

function audioFadeForCue(cue: AudioCueData | VideoCueData | ImageCueData | null, fileDurationMs: number): AudioFadeOverlay | null {
  if (!cue || (cue.cue_type !== "audio" && cue.cue_type !== "video")) return null;
  const mediaCue = cue as AudioCueData | VideoCueData;
  return {
    fadeInMs: mediaCue.fade_in_ms,
    fadeInCurve: mediaCue.fade_in_curve,
    fadeOutMs: mediaCue.fade_out_ms,
    fadeOutCurve: mediaCue.fade_out_curve,
    trimStartMs: mediaCue.start_time_ms ?? 0,
    trimEndMs: mediaCue.end_time_ms ?? fileDurationMs,
    rate: "rate" in mediaCue ? mediaCue.rate : 1,
    loopCount: mediaCue.loop_count,
    sliced: (mediaCue.slices?.markers.length ?? 0) > 0,
  };
}

function isAudioMediaCue(cue: ClipCue | null): cue is AudioCueData | VideoCueData {
  return cue?.cue_type === "audio" || cue?.cue_type === "video";
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUrl;
  });
}

export function ClipEditorDock({
  cueId,
  presentationPreview = false,
  presentationOwner,
  presentationPreviewChildId,
  onPresentationPreviewStep,
  onClose,
  onSaved,
  reloadToken,
  showLivePanel = true,
  activeTab: controlledActiveTab,
  onActiveTabChange,
}: {
  cueId: string | null;
  /** Render a single media child chosen from its Presentation parent. */
  presentationPreview?: boolean;
  presentationOwner?: CueSummary | null;
  presentationPreviewChildId?: string | null;
  onPresentationPreviewStep?: (direction: "previous" | "next") => void;
  onClose: () => void;
  /** Called after every save so the cue list + inspector refresh. */
  onSaved: () => void;
  /** Bump to re-fetch the cue (the inspector edited it). */
  reloadToken?: number;
  /** View-menu visibility controls, persisted by the owning workspace. */
  showLivePanel?: boolean;
  activeTab?: ClipEditorTab;
  onActiveTabChange?: (tab: ClipEditorTab) => void;
}) {
  const { t } = useLocale();
  const [cue, setCue] = useState<ClipCue | null>(null);
  const cueEndMsRef = useRef<number | null | undefined>(undefined);
  cueEndMsRef.current = cue?.end_time_ms;
  const [waveform, setWaveform] = useState<WaveformData | null>(null);
  const [tiles, setTiles] = useState<HTMLImageElement[] | null>(null);
  const [numberAssets, setNumberAssets] = useState<Record<string, NumberMediaAsset>>({});
  const [numberRangeStrips, setNumberRangeStrips] = useState<Record<string, NumberRangeAsset>>({});
  const [previewUi, setPreviewUi] = useState<CueBoundPreviewUi | null>(null);
  /** Set on first zoom ≥ 2× — swaps in high-resolution media data. */
  const [wantDetail, setWantDetail] = useState(false);
  /** Visible window while zoomed (video: drives the range filmstrip). */
  const [zoomView, setZoomView] = useState<TrimView | null>(null);
  /** Window-matched frames streamed in while zoomed. */
  const [rangeStrip, setRangeStrip] = useState<VideoFilmstripWindow | null>(null);
  const [filmstripViewportRef, filmstripViewportWidth] = useMeasuredWidth();
  const [localActiveTab, setLocalActiveTab] = useState<ClipEditorTab>("Live");
  const [manualLiveSelection, setManualLiveSelection] = useState<ManualLiveMediaSelection | null>(null);
  const [pinnedLiveNumberId, setPinnedLiveNumberId] = useState<string | null>(null);
  const [presentationNavigationRef, presentationNavigationHeight] = useMeasuredHeight(!!presentationPreview && !!presentationOwner);
  const previewActiveRef = useRef(false);
  const previewPlayingIntentRef = useRef(false);
  const [previewSoundEnabled, setPreviewSoundEnabled] = useState(false);
  const previewSoundEnabledRef = useRef(false);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const previewCursorRef = useRef(0);
  const cueLoadGenerationRef = useRef(0);
  const cueDataTargetRef = useRef<string | null>(null);
  const assetGenerationRef = useRef(0);
  const numberAssetGenerationRef = useRef(0);
  const waveformRequestRef = useRef(0);
  const previousLoadingRef = useRef<{ cueId: string | null; isLoading: boolean | undefined }>({ cueId: null, isLoading: undefined });
  const saveGenerationRef = useRef(0);
  const saveCueIdRef = useRef(cueId);
  const [saveError, setSaveError] = useState<string | null>(null);
  const displayedCueIdRef = useRef(cueId);
  const seekAuditionHandlerRef = useRef<(positionMs: number, pauseBeforeSeek?: boolean) => void>(() => {});
  const previewStoreEvent = useTimingStore((state) => state.previewPlayhead);
  const previewStoreGeneration = useTimingStore((state) => state.previewPlayheadGeneration);
  const previewPlayhead = previewPlayheadForCue(previewStoreEvent, cueId);
  const displayedPreviewUi = previewUiForCue(previewUi, cueId, previewStoreEvent, previewStoreGeneration);
  const previewVoice = displayedPreviewUi?.voiceId ?? null;
  const previewPosition = displayedPreviewUi?.positionMs ?? null;
  const previewError = displayedPreviewUi?.error ?? null;
  const cueIsLoading = useWorkspaceStore((state) => cueId ? findCueIsLoading(state.cues, cueId) : undefined);
  const cueRuntimeSummary = useWorkspaceStore((state) => cueId ? findCueSummary(state.cues, cueId) : null);
  const cueNumberSourceKey = cueRuntimeSummary?.cue_type === "number" ? numberMediaSourceSignature(cueRuntimeSummary.children ?? []) : "";
  const cueNumberLayoutKey = cueRuntimeSummary?.cue_type === "number" ? numberMediaLayoutSignature(cueRuntimeSummary as NumberCueData) : "";
  const liveCueCatalog = useWorkspaceStore((state) => state.cueCatalog);
  const cueStartOrder = useWorkspaceStore((state) => state.cueStartOrder);
  const preWaitCueIds = useTimingStore(useShallow((state) => Object.keys(state.timings)
    .filter((id) => state.timings[id]?.wait_phase === "pre_wait")
    .sort()));
  const preWaitTimings = useMemo(() => Object.fromEntries(preWaitCueIds.map((id) => [id, { wait_phase: "pre_wait" as const }])), [preWaitCueIds]);
  const liveCandidates = useMemo(() => activeLiveMediaCandidates(
    liveCueCatalog.flatMap((list) => list.cues),
    cueStartOrder,
    preWaitTimings,
  ), [liveCueCatalog, cueStartOrder, preWaitTimings]);
  const selectedLiveCue = resolveLiveMediaSelection(liveCandidates, manualLiveSelection, pinnedLiveNumberId);
  const livePresentationOwner = resolveLivePresentationOwner(selectedLiveCue?.id, liveCueCatalog, cueStartOrder);
  useEffect(() => {
    const activeNumbers = liveCandidates.filter((candidate) => candidate.cue_type === "number"
      && (candidate.state === "running" || candidate.state === "paused"));
    if (pinnedLiveNumberId && activeNumbers.some((candidate) => candidate.id === pinnedLiveNumberId)) return;
    const nextPinnedNumber = activeNumbers.reduce<typeof activeNumbers[number] | null>((latest, candidate) =>
      !latest || candidate.startOrder > latest.startOrder ? candidate : latest, null);
    if (nextPinnedNumber?.id !== pinnedLiveNumberId) setPinnedLiveNumberId(nextPinnedNumber?.id ?? null);
  }, [liveCandidates, pinnedLiveNumberId]);
  useEffect(() => {
    const manualStillActive = manualLiveSelection && liveCandidates.some((candidate) => candidate.id === manualLiveSelection.cueId);
    if (manualLiveSelection && !manualStillActive) {
      setManualLiveSelection(null);
    }
  }, [liveCandidates, manualLiveSelection]);
  const isVideo = cue?.cue_type === "video";
  const isImage = cue?.cue_type === "image";
  const previewMediaOnly = isImage || (presentationPreview && isVideo);
  const isNumber = cue?.cue_type === "number";
  const numberPreviewPositionMs = useNumberPreviewStore((state) =>
    isNumber && state.numberId === cueId ? state.positionMs : 0,
  );
  const numberPreviewPlaying = useNumberPreviewStore((state) =>
    isNumber && state.numberId === cueId && state.playing,
  );
  const numberClockManagedByInspector = useNumberPreviewStore((state) => state.clockManagedNumberId === cueId);
  const mediaIdentity = isVideo && cue?.file_path
    ? createMediaPreviewIdentity(cueId ?? "", cue.file_path)
    : null;
  const previewClockRef = useRef({ isNumber: false, mediaIdentity: null as string | null });
  previewClockRef.current = { isNumber, mediaIdentity };
  const videoTransport = useVideoPreviewTransport((state) => state.identity === mediaIdentity ? state : null);
  const activeTab = controlledActiveTab ?? localActiveTab;
  const previewController = useMemo(() => new PreviewSessionController({
    start: async (positionMs, soundEnabled) => {
      if (!cueId) throw new Error("Preview cue is unavailable");
      return previewCueOnHeadphones(cueId, positionMs, cueEndMsRef.current ?? undefined, true, soundEnabled);
    },
    control: async (action, positionMs, soundEnabled) => {
      if (!cueId) throw new Error("Preview cue is unavailable");
      return controlCuePreview(cueId, action, positionMs, cueEndMsRef.current ?? undefined, soundEnabled);
    },
    onSession: (active, result) => {
      previewActiveRef.current = active;
      if (!active) {
        previewPlayingIntentRef.current = false;
        setPreviewPlaying(false);
        setPreviewUi((prev) => prev?.cueId === cueId ? { ...prev, voiceId: null } : prev);
      }
      else if (result && typeof result === "object") {
        const session = result as { voice_id?: string; generation?: number };
        if (session.voice_id) setPreviewUi((prev) => prev?.cueId === cueId
          ? { ...prev, voiceId: session.voice_id!, generation: session.generation ?? prev.generation }
          : { cueId: cueId!, voiceId: session.voice_id!, generation: session.generation ?? null, positionMs: previewCursorRef.current, error: null });
      }
    },
    onError: (error) => {
      if (displayedCueIdRef.current === cueId) setPreviewUi((prev) => prev?.cueId === cueId ? { ...prev, error: String(error) } : prev);
    },
    currentPosition: () => previewClockRef.current.isNumber
      ? useNumberPreviewStore.getState().positionMs
      : previewClockRef.current.mediaIdentity ? useVideoPreviewTransport.getState().positionMs : previewCursorRef.current,
    cancelStart: (result) => {
      const session = result as { voice_id?: string };
      if (session?.voice_id) void stopPreview(session.voice_id).catch(() => {});
    },
  }), [cueId]);

  useLayoutEffect(() => {
    previewController.activate();
    return () => previewController.dispose();
  }, [previewController]);
  const setActiveTab = (tab: ClipEditorTab) => {
    setLocalActiveTab(tab);
    onActiveTabChange?.(tab);
  };

  useEffect(() => {
    if (!mediaIdentity || activeTab !== "Preview" || !showLivePanel) {
      if (mediaIdentity) useVideoPreviewTransport.getState().stop(mediaIdentity);
    }
    return () => {
      if (mediaIdentity) useVideoPreviewTransport.getState().stop(mediaIdentity);
    };
  }, [activeTab, mediaIdentity, showLivePanel]);

  useEffect(() => {
    if (!mediaIdentity || !isVideo || activeTab !== "Preview" || !showLivePanel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        event.defaultPrevented
        || event.isComposing
        || hasBlockingPreviewOverlay((selector) => document.querySelector(selector))
        || !target
        || !shouldStepPreviewFrame(event.key, target, event)
      ) return;
      const state = useVideoPreviewTransport.getState();
      if (state.identity !== mediaIdentity || !state.mounted || !state.ready) return;
      event.preventDefault();
      stepPreviewAndSyncHeadphones(() => {
        state.stepFrame(mediaIdentity, event.key === "ArrowLeft" ? -1 : 1, state.frameRate);
        return useVideoPreviewTransport.getState().positionMs;
      }, (steppedPosition) => {
        seekAuditionHandlerRef.current(steppedPosition, true);
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, isVideo, mediaIdentity, showLivePanel]);

  // The event/store, not a local promise result, owns whether the headphone
  // voice is still alive. A terminal event makes the button actionable before
  // another React effect runs; this effect then removes the stale local voice.
  useEffect(() => {
    const ui = previewUi;
    if (!ui || ui.cueId !== cueId || !ui.voiceId) return;
    if (previewStoreEvent?.active && previewStoreEvent.cue_id === cueId) {
      if (ui.generation != null && previewStoreEvent.generation !== ui.generation) return;
      if (previewStoreEvent.media_position_ms != null) previewCursorRef.current = previewStoreEvent.media_position_ms;
      // A start command now provides this exact generation. Only bridge the
      // tiny pre-response interval; never let another session's event rewrite
      // an already-authoritative local session.
      if (ui.generation == null) {
        setPreviewUi((current) => current?.cueId === cueId && current.voiceId === ui.voiceId
          ? { ...current, generation: previewStoreEvent.generation }
          : current);
      }
      return;
    }
    // A terminal event can be the *first* event for a short file. The start
    // response already seeded its generation, so equality is both sufficient
    // and safe: an old terminal must never clear a newer preview.
    const endedUi = ui.generation != null && previewStoreGeneration === ui.generation;
    if (!endedUi) return;
    if (previewStoreEvent?.media_position_ms != null) previewCursorRef.current = previewStoreEvent.media_position_ms;
    previewController.end();
    previewActiveRef.current = false;
    previewPlayingIntentRef.current = false;
    setPreviewPlaying(false);
    setPreviewUi((current) => current?.cueId === ui.cueId
      && current.generation === ui.generation
      && current.voiceId === ui.voiceId
      ? { ...current, voiceId: null }
      : current);
  }, [cueId, previewUi, previewStoreEvent, previewStoreGeneration]);

  // Invalidate pending saves as soon as the dock target or authoritative
  // reload changes. The monotonic ticket also guards A→B→A selection races.
  useLayoutEffect(() => {
    saveCueIdRef.current = cueId;
    ++saveGenerationRef.current;
    setSaveError(null);
    return () => { ++saveGenerationRef.current; };
  }, [cueId, reloadToken]);

  useLayoutEffect(() => {
    if (!shouldRetainCueDataForTarget(cueDataTargetRef.current, cueId)) setCue(null);
    cueDataTargetRef.current = cueId;
  }, [cueId]);

  // Fetch the cue JSON — again whenever the inspector saved it (reloadToken).
  useEffect(() => {
    const generation = ++cueLoadGenerationRef.current;
    let cancelled = false;
    if (!cueId) return () => { cancelled = true; };
    getCue(cueId)
      .then((data) => {
        if (!cancelled && isCurrentClipLoad(generation, cueLoadGenerationRef.current) && data.id === cueId) {
          // get_cue returns the persisted Rust field names for Numbers
          // (master_child_id/action_offsets_ms), while the timeline consumes
          // the frontend summary names. Normalize at this boundary so the
          // native Number timeline receives the selected master as well.
          const normalized = data.cue_type === "number"
            ? normalizeNumberCueData(data as NumberCueData & { master_child_id?: string | null; action_offsets_ms?: Record<string, number> })
            : data;
          setCue(normalized as ClipCue);
        }
      })
      .catch(() => {
        if (!cancelled && isCurrentClipLoad(generation, cueLoadGenerationRef.current)) onClose();
      }); // cue deleted — close the dock
    return () => { cancelled = true; };
  }, [cueId, reloadToken, cueNumberSourceKey, cueNumberLayoutKey]);

  const mediaSourceIdentity = cue?.id === cueId && cue.file_path
    ? JSON.stringify([cue.id, cue.cue_type, cue.file_path, cue.media_source_revision ?? null])
    : null;
  const previousMediaSourceIdentityRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (previousMediaSourceIdentityRef.current === mediaSourceIdentity) return;
    previousMediaSourceIdentityRef.current = mediaSourceIdentity;
    // Invalidate requests before paint when selection or source revision changes.
    ++assetGenerationRef.current;
    ++waveformRequestRef.current;
    setWaveform(null);
    setTiles(null);
    setWantDetail(false);
    setZoomView(null);
    setRangeStrip(null);
  }, [mediaSourceIdentity]);

  // (Re)load the media preview when the target's source changes — not on every
  // cue re-fetch, so inspector edits don't re-decode the waveform/filmstrip.
  useEffect(() => {
    const generation = ++assetGenerationRef.current;
    let cancelled = false;
    if (!cueId || !cue?.file_path || cue.id !== cueId) {
      setWaveform(null);
      setTiles(null);
      setWantDetail(false);
      setZoomView(null);
      setRangeStrip(null);
      return;
    }
    setWaveform(null);
    setTiles(null);
    setWantDetail(false);
    setZoomView(null);
    setRangeStrip(null);
    const waveformRequest = ++waveformRequestRef.current;
    if (cue.cue_type === "video") {
      getWaveformPeaks(cueId, 2000)
        .then((data) => {
          if (!cancelled && waveformRequest === waveformRequestRef.current
            && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform(data);
        })
        .catch(() => {
          if (!cancelled && waveformRequest === waveformRequestRef.current
            && isCurrentClipLoad(generation, assetGenerationRef.current)) {
            setWaveform({ peaks: [], rms: [], file_duration_s: 0 });
          }
        });
      getVideoFilmstrip(cue.file_path, FILMSTRIP_TILES, FILMSTRIP_TILE_WIDTH)
        .then((urls) => Promise.all(urls.map(loadImage)))
        .then((images) => {
          if (!cancelled && isCurrentClipLoad(generation, assetGenerationRef.current)) setTiles(images);
        })
        .catch(() => {
          if (!cancelled && isCurrentClipLoad(generation, assetGenerationRef.current)) setTiles([]);
        });
    } else if (cue.cue_type !== "image") {
      getWaveformPeaks(cueId, 2000)
        .then((data) => {
          if (!cancelled && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform(data);
        })
        .catch(() => {
          if (!cancelled && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform({ peaks: [], rms: [], file_duration_s: 0 });
        });
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaSourceIdentity]);

  // Number tracks use the same decoded media primitives as the ordinary
  // timeline, but each child owns its waveform/filmstrip.
  // Track only fields that affect decoded media or composed Group waveforms.
  // Name, mute, and other inspector edits must not rerun this asset effect.
  const numberCueForMedia = cue?.cue_type === "number" ? cue as NumberCueData : null;
  const numberMediaSourceKey = numberCueForMedia ? numberMediaSourceSignature(numberCueForMedia.children) : "";
  const numberMediaLayoutKey = numberCueForMedia ? numberMediaLayoutSignature(numberCueForMedia) : "";
  useLayoutEffect(() => {
    ++numberAssetGenerationRef.current;
    setNumberRangeStrips({});
  }, [cue?.id, cue?.cue_type, numberMediaSourceKey, numberMediaLayoutKey]);
  useEffect(() => {
    const generation = ++numberAssetGenerationRef.current;
    let cancelled = false;
    if (!cue || cue.cue_type !== "number") { setNumberAssets({}); return () => { cancelled = true; }; }
    const numberCue = cue as NumberCueData;
    const mediaChildren: typeof numberCue.children = [];
    const collectMediaChildren = (children: typeof numberCue.children) => {
      for (const child of children) {
        if (child.cue_type === "audio" || child.cue_type === "video") mediaChildren.push(child);
        else if (child.cue_type === "group") collectMediaChildren(child.children ?? []);
      }
    };
    collectMediaChildren(numberCue.children);
    const filmstripKey = (child: typeof numberCue.children[number]) => {
      if (child.cue_type !== "video" || !child.file_path) return null;
      const source = cueSourceWindow(child);
      return JSON.stringify([child.file_path, source.startMs, source.endMs]);
    };
    // Keep full-file waveform peaks when a trim changes. The source window is
    // applied by the timeline painter; only Video's range filmstrip depends on
    // trim bounds and must be refreshed.
    const pendingAssets = Object.fromEntries(mediaChildren.map((child) => {
      const cached = numberAssets[child.id];
      const path = child.file_path ?? null;
      const sourceRevision = child.media_source_revision;
      const canReuseWaveform = canReuseNumberWaveformAsset(cached, child.id, path, sourceRevision);
      const nextFilmstripKey = filmstripKey(child);
      const sameSource = cached?.cueId === child.id && cached.filePath === path;
      const canReuseTiles = sameSource && cached.sourceRevision === sourceRevision && cached.filmstripKey === nextFilmstripKey;
      return [child.id, {
        cueId: child.id,
        filePath: path,
        sourceRevision,
        filmstripKey: nextFilmstripKey,
        waveform: canReuseWaveform ? cached.waveform : null,
        tiles: canReuseTiles ? cached.tiles : null,
        filmstrips: canReuseTiles && cached.tiles?.length
          ? [{ sourceStartMs: cueSourceWindow(child).startMs, sourceEndMs: cueSourceWindow(child).endMs, tiles: cached.tiles }]
          : undefined,
      } satisfies NumberMediaAsset];
    })) as Record<string, NumberMediaAsset>;
    setNumberAssets(pendingAssets);
    Promise.all(mediaChildren.map(async (child) => {
        const cached = numberAssets[child.id];
        const path = child.file_path ?? null;
        const sourceRevision = child.media_source_revision;
        const waveform = canReuseNumberWaveformAsset(cached, child.id, path, sourceRevision)
          ? cached!.waveform!
          : await getWaveformPeaks(child.id, 1200).catch(() => null);
        const source = cueSourceWindow(child);
        const sourceStartMs = source.startMs;
        const sourceEndMs = source.endMs;
        const key = filmstripKey(child);
        const canReuseTiles = cached?.cueId === child.id && cached.filePath === path
          && cached.sourceRevision === sourceRevision && cached.filmstripKey === key;
        const tiles = child.cue_type === "video" && child.file_path
          ? canReuseTiles
            ? cached.tiles
            : await (sourceEndMs > sourceStartMs
              ? getVideoFilmstripRange(child.file_path, sourceStartMs / 1000, sourceEndMs / 1000, FILMSTRIP_TILES, FILMSTRIP_TILE_WIDTH)
              : getVideoFilmstrip(child.file_path, FILMSTRIP_TILES, FILMSTRIP_TILE_WIDTH))
              .then((urls) => Promise.all(urls.map(loadImage))).catch(() => null)
          : null;
        return [child.id, {
          cueId: child.id, filePath: path, sourceRevision, filmstripKey: key, waveform, tiles,
          filmstrips: tiles?.length ? [{ sourceStartMs, sourceEndMs, tiles }] : [],
        }] as const;
      }))
      .then((entries) => {
        if (cancelled || generation !== numberAssetGenerationRef.current) return;
        const assets = Object.fromEntries(entries) as Record<string, NumberMediaAsset>;
        const normalizationMultipliers = numberNormalizationMultipliers(numberCue.children);
        const addGroupAssets = (children: typeof numberCue.children) => {
          for (const child of children) {
            if (child.cue_type === "group") {
              addGroupAssets(child.children ?? []);
              // Compose after descendants so nested Group waveforms are
              // available in the asset map. The group's derived duration is
              // calculated by composeGroupWaveform when no stored duration
              // exists in the serialized summary.
              assets[child.id] = { cueId: child.id, filePath: null, filmstripKey: null, waveform: composeGroupWaveform(child, Object.fromEntries(Object.entries(assets).map(([id, asset]) => [id, asset.waveform])), 1200, normalizationMultipliers), tiles: null };
            }
          }
        };
        addGroupAssets(numberCue.children);
        setNumberAssets(assets);
      });
    return () => { cancelled = true; };
  }, [cue?.id, cue?.cue_type, numberMediaSourceKey, numberMediaLayoutKey]);

  // A background media decode can still be running when the first waveform
  // request arrives. The workspace summary is the authoritative completion
  // signal; retry only for the selected cue's true → false edge, without
  // reloading its already decoded filmstrip or reacting to runtime state.
  useEffect(() => {
    const previous = previousLoadingRef.current;
    const retry = shouldRetryWaveform(previous.cueId, previous.isLoading, cueId, cueIsLoading);
    previousLoadingRef.current = { cueId, isLoading: cueIsLoading };
    if (!retry || !isVideo || !cue?.file_path || !cueId) return;

    const generation = assetGenerationRef.current;
    const request = ++waveformRequestRef.current;
    let cancelled = false;
    setWaveform(null);
    getWaveformPeaks(cueId, wantDetail ? 16000 : 2000)
      .then((data) => {
        if (!cancelled && request === waveformRequestRef.current
          && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform(data);
      })
      .catch(() => {
        if (!cancelled && request === waveformRequestRef.current
          && isCurrentClipLoad(generation, assetGenerationRef.current)) {
          setWaveform({ peaks: [], rms: [], file_duration_s: 0 });
        }
      });
    return () => { cancelled = true; };
  }, [cueId, cueIsLoading, cue?.file_path, isVideo, wantDetail]);

  // Cue identity is a hard preview boundary. Clear the old local intent before
  // asking the backend to stop its session.
  useEffect(() => {
    return () => {
      previewActiveRef.current = false;
      void stopCuePreview().catch(() => {});
    };
  }, []);

  useLayoutEffect(() => {
    if (displayedCueIdRef.current === cueId) return;
    displayedCueIdRef.current = cueId;
    previewController.end();
    previewActiveRef.current = false;
    previewPlayingIntentRef.current = false;
    previewCursorRef.current = 0;
    setPreviewPlaying(false);
    setPreviewUi(null);
    void stopCuePreview().catch(() => {});
  }, [cueId]);

  // Hiding Live or switching to Slice is a lifecycle boundary for the
  // operator-only preview. It can never leak into the next selected cue.
  useEffect(() => {
    if (activeTab !== "Preview" || !showLivePanel) {
      previewController.end();
      previewActiveRef.current = false;
      previewPlayingIntentRef.current = false;
      setPreviewPlaying(false);
      setPreviewUi(null);
      void stopCuePreview().catch(() => {});
    }
  }, [activeTab, showLivePanel]);

  // Repair the active tab when the View menu hides Preview.
  useEffect(() => {
    if (activeTab === "Preview" && !showLivePanel) setActiveTab("Live");
  }, [activeTab, showLivePanel]);

  // High-resolution waveform swap once the operator zooms in. Video frames
  // are requested only for the visible window below, not decoded for the
  // entire file.
  useEffect(() => {
    if (!cueId || !wantDetail || !cue?.file_path) return;
    const generation = assetGenerationRef.current;
    let cancelled = false;
    if (cue.cue_type === "video") {
      const waveformRequest = ++waveformRequestRef.current;
      getWaveformPeaks(cueId, 16000)
        .then((data) => {
          if (!cancelled && waveformRequest === waveformRequestRef.current
            && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform(data);
        })
        .catch(() => {});
    } else {
      getWaveformPeaks(cueId, 16000)
        .then((data) => {
          if (!cancelled && isCurrentClipLoad(generation, assetGenerationRef.current)) setWaveform(data);
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cueId, cue?.file_path, cue?.cue_type, wantDetail]);

  // Zoomed video: request source frames for the visible window. The backend
  // cache keys exact millisecond ranges, so the request uses finer rounding at
  // high zoom and sizes its frame count to the actual canvas width.
  useEffect(() => {
    if (!isVideo || !zoomView || !cue?.file_path) return;
    const path = cue.file_path;
    const generation = assetGenerationRef.current;
    const fileDurationMs = [
      (cue as VideoCueData).cached_duration_ms,
      cue.file_duration_ms,
      cue.duration_ms,
      (waveform?.file_duration_s ?? 0) * 1000,
    ].find((value) => Number.isFinite(value) && (value ?? 0) > 0) ?? 0;
    const request = videoFilmstripRequest(
      zoomView.startMs,
      zoomView.endMs,
      fileDurationMs,
      filmstripViewportWidth,
    );
    if (!request) return;
    let stale = false;
    const timer = setTimeout(() => {
      getVideoFilmstripRange(path, request.startMs / 1000, request.endMs / 1000, request.tiles, FILMSTRIP_TILE_WIDTH)
        .then((urls) => Promise.all(urls.map(loadImage)))
        .then((images) => {
          if (!stale && isCurrentClipLoad(generation, assetGenerationRef.current)) {
            setRangeStrip({ sourceStartMs: request.startMs, sourceEndMs: request.endMs, tiles: images });
          }
        })
        .catch(() => {});
    }, 300);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [isVideo, zoomView, cue?.file_path, cue?.media_source_revision, cue?.cached_duration_ms, cue?.file_duration_ms, cue?.duration_ms, waveform?.file_duration_s, filmstripViewportWidth]);

  const save = async (partial: Partial<ClipCue>, fadeEdit = false) => {
    if (!cueId) return;
    const ticket = { cueId, generation: ++saveGenerationRef.current };
    const isCurrent = () => isCurrentCueRequest(ticket, saveGenerationRef.current, saveCueIdRef.current);
    await persistThenCommit(
      () => updateCue(ticket.cueId, partial),
      () => {
        if (!isCurrent()) return;
        setCue((prev) => (prev?.id === ticket.cueId ? ({ ...prev, ...partial } as ClipCue) : prev));
        setSaveError(null);
        onSaved();
      },
      (error) => {
        if (!isCurrent()) return;
        setSaveError(formatInspectorSaveError(error, fadeEdit, t));
        // Keep the displayed cue authoritative after a rejection.
        void getCue(ticket.cueId).then((data) => {
          if (isCurrent() && data.id === ticket.cueId) setCue(data as ClipCue);
        }).catch(() => {});
      },
    );
  };

  // getCue returns the *serialized* cue: video duration lives in
  // cached_duration_ms there (file_duration_ms only exists on summaries).
  // If it is not populated yet, the inline preview's decoded metadata can supply it.
  const durationMs = isImage
    ? (cue as ImageCueData | null)?.display_duration_ms ?? cue?.duration_ms ?? 0
    : isVideo
    ? (cue as VideoCueData | null)?.cached_duration_ms ??
      cue?.file_duration_ms ?? cue?.duration_ms ?? videoTransport?.durationMs ??
      ((waveform?.file_duration_s ?? 0) * 1000)
    : ((waveform?.file_duration_s ?? 0) * 1000 || cue?.file_duration_ms || cue?.duration_ms || 0);

  // Stable identity: a fresh object every render would retrigger the
  // timeline's reset effect and cancel drags / close the badge editor.
  const slices = useMemo(() => normalizeSlices(cue?.slices), [cue?.slices]);
  const videoPaintKey = useMemo(() => ({ tiles, waveform }), [tiles, waveform]);

  // ── Painters ─────────────────────────────────────────────────────────────
  const fileDurationS = waveform?.file_duration_s ?? 0;
  const appliedNormalizationMultiplier = cue && (cue.cue_type === "audio" || cue.cue_type === "video")
    ? cueNormalizationMultiplier(cue)
    : null;
  const paintWaveform = useCallback<TrimPainter>(
    (ctx, W, H, startX, endX, view) => {
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, W, H);
      const peaks = waveform?.peaks ?? [];
      const rms = waveform?.rms ?? [];
      if (peaks.length === 0) {
        // Number timelines paint each child (including composed Group media)
        // inside LiveTimeline. The selected Number itself has no source PCM,
        // so its root waveform must never claim that it is still loading.
        if (isNumber) return;
        ctx.fillStyle = "#475569";
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(waveform === null ? t("sweepUi.loadingWaveform") : t("sweepUi.noAudioData"), W / 2, H / 2);
        return;
      }
      ctx.fillStyle = "#0d2818";
      ctx.fillRect(startX, 0, endX - startX, H);
      const mid = H / 2;
      const amp = H * 0.46;
      const fileMs = fileDurationS * 1000;
      const viewSpan = view.endMs - view.startMs;
      // Bin index for a time (ms) — bins always cover the whole file.
      const binAt = (ms: number) =>
        fileMs > 0 ? Math.floor((ms / fileMs) * peaks.length) : 0;
      const rangeMax = (v: number[], a: number, b: number) => {
        let m = 0;
        for (let i = Math.max(0, a); i < b && i < v.length; i++) if (v[i] > m) m = v[i];
        return m;
      };
      for (let x = 0; x < W; x++) {
        const t0 = view.startMs + (x / W) * viewSpan;
        const t1 = view.startMs + ((x + 1) / W) * viewSpan;
        const from = binAt(t0);
        const to = Math.max(from + 1, binAt(t1));
        const peak = rangeMax(peaks, from, to);
        const body = rangeMax(rms, from, to);
        const inRegion = x >= startX && x <= endX;
        const multiplier = inRegion && appliedNormalizationMultiplier !== null ? appliedNormalizationMultiplier : 1;
        const peakValue = Math.min(1, peak * multiplier);
        const peakH = peakValue > 0 ? Math.max(1, peakValue * amp) : 0;
        ctx.fillStyle = inRegion ? "#15803d" : "#14532d";
        ctx.fillRect(x, mid - peakH, 1, peakH * 2);
        if (body > 0) {
          const bodyValue = Math.min(1, body * multiplier);
          const bodyH = bodyValue > 0 ? Math.max(1, bodyValue * amp) : 0;
          ctx.fillStyle = inRegion ? "#4ade80" : "#166534";
          ctx.fillRect(x, mid - bodyH, 1, bodyH * 2);
        }
      }
      ctx.fillStyle = "rgba(74, 222, 128, 0.35)";
      ctx.fillRect(0, mid - 0.5, W, 1);
    },
    [waveform, fileDurationS, isNumber, appliedNormalizationMultiplier],
  );

  const paintFilmstrip = useCallback<TrimPainter>(
    (ctx, W, H, startX, endX, view) => {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, W, H);
      if (!tiles || tiles.length === 0) {
        ctx.fillStyle = "#475569";
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(tiles === null ? t("sweepUi.generatingPreview") : t("sweepUi.noPreview"), W / 2, H / 2);
        return;
      }
      const windows: VideoFilmstripWindow[] = [{
        sourceStartMs: 0,
        sourceEndMs: durationMs,
        tiles,
      }];
      if (rangeStrip && rangeStrip.tiles.length > 0) windows.push(rangeStrip);
      drawVideoFilmstripWindows(ctx, windows, {
        timelineStartMs: 0,
        timelineEndMs: durationMs,
        sourceStartMs: 0,
        sourceEndMs: durationMs,
        viewStartMs: view.startMs,
        viewEndMs: view.endMs,
        width: W,
        top: 0,
        height: H,
      });
      ctx.fillStyle = "rgba(0, 0, 0, 0.65)";
      ctx.fillRect(0, 0, startX, H);
      ctx.fillRect(endX, 0, W - endX, H);
    },
    [tiles, durationMs, rangeStrip],
  );

  const paintVideoTimeline = useCallback<TrimPainter>(
    (ctx, W, H, startX, endX, view) => {
      const { filmstripHeight, waveformHeight } = splitVideoTimelineHeight(H);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, filmstripHeight);
      ctx.clip();
      paintFilmstrip(ctx, W, filmstripHeight, startX, endX, view);
      ctx.restore();

      ctx.save();
      ctx.translate(0, filmstripHeight);
      paintWaveform(ctx, W, waveformHeight, startX, endX, view);
      ctx.restore();

      // Keep the two media bands visually distinct without consuming any
      // additional canvas height or affecting the shared overlay geometry.
      ctx.fillStyle = "#334155";
      ctx.fillRect(0, filmstripHeight - 1, W, 1);
    },
    [paintFilmstrip, paintWaveform],
  );

  const dragPreview = useCallback(
    (ms: number) => {
      if (!tiles || tiles.length === 0 || durationMs <= 0) return null;
      const windows: VideoFilmstripWindow[] = [{ sourceStartMs: 0, sourceEndMs: durationMs, tiles }];
      if (rangeStrip) windows.push(rangeStrip);
      const image = filmstripFrameAtSourceTime(windows, ms);
      if (!image) return null;
      return (
        <div style={{ background: "#000", border: "1px solid var(--wc-border-strong)", borderRadius: 4, overflow: "hidden", boxShadow: "0 4px 16px rgba(0,0,0,0.6)" }}>
          <img src={image.src} alt="" style={{ display: "block", width: 200 }} />
          <div style={{ textAlign: "center", fontSize: 11, padding: "2px 0", color: "var(--wc-text)", fontVariantNumeric: "tabular-nums", background: "var(--wc-bg-deepest)" }}>
            {(ms / 1000).toFixed(3)}s
          </div>
        </div>
      );
    },
    [tiles, durationMs, rangeStrip],
  );

  // ── Dedicated headphone preview (never the main program output) ───────────
  const previewAt = (positionMs: number, pauseBeforeSeek = false) => {
    if (!cueId || !cue) return;
    const clamped = Math.max(0, Math.min(durationMs || Number.MAX_SAFE_INTEGER, Math.round(positionMs)));
    previewCursorRef.current = clamped;
    if (pauseBeforeSeek) {
      previewPlayingIntentRef.current = false;
      setPreviewPlaying(false);
      previewController.setIntent(false, previewSoundEnabledRef.current, clamped);
    }
    previewController.seek(clamped, pauseBeforeSeek);
    setPreviewUi((prev) => ({ ...(prev?.cueId === cueId ? prev : { cueId, voiceId: null, positionMs: null, error: null }), positionMs: clamped, error: null }));
  };

  const toggleAudition = async () => {
    if (!cueId || !cue) return;
    const enabled = !previewSoundEnabledRef.current;
    previewSoundEnabledRef.current = enabled;
    setPreviewSoundEnabled(enabled);
    if (cue) previewController.setIntent(previewPlayingIntentRef.current, enabled, previewCursorRef.current);
  };

  const syncAuditionPlayback = (visualPlaying: boolean) => {
    if (!cueId) return;
    previewPlayingIntentRef.current = visualPlaying;
    setPreviewPlaying(visualPlaying);
    setPreviewUi((prev) => ({ ...(prev?.cueId === cueId ? prev : { cueId, voiceId: null, positionMs: previewCursorRef.current, error: null }), error: null }));
    if (cue) {
      const requestedStart = headphonePreviewStartPosition(
        isNumber, numberPreviewPositionMs,
        editorPreviewCursorPosition(isVideo, videoTransport?.positionMs ?? null, previewPosition),
        null,
        cue.start_time_ms,
      );
      const endPosition = isNumber ? timelineDurationMs : cue.end_time_ms ?? durationMs;
      const start = endPosition > 0 && requestedStart >= endPosition ? Math.max(0, cue.start_time_ms ?? 0) : requestedStart;
      previewCursorRef.current = start;
      previewController.setIntent(visualPlaying, previewSoundEnabledRef.current, start);
    }
  };

  const seekAuditionFromControl = (positionMs: number, pauseBeforeSeek = false) => {
    previewAt(positionMs, pauseBeforeSeek);
  };
  seekAuditionHandlerRef.current = seekAuditionFromControl;

  const tabControls = (
    <div role="tablist" aria-label="Clip editor view" style={{ display: "flex", gap: 2 }}>
      {showLivePanel && (
        <button
          type="button" role="tab" aria-selected={activeTab === "Preview"}
          onClick={() => setActiveTab("Preview")}
          style={tabButton(activeTab === "Preview")}
        >{t("editorUi.previewTab")}</button>
      )}
      <button
        type="button" role="tab" aria-selected={activeTab === "Live"}
        onClick={() => setActiveTab("Live")}
        style={tabButton(activeTab === "Live")}
      >{t("editorUi.liveTab")}</button>
    </div>
  );

  const numberCue = isNumber && cue ? cue as NumberCueData : null;
  const timelineDurationMs = numberCue ? numberMasterDuration(numberCue) : durationMs;
  const previewPlaybackRate = cue?.cue_type === "audio" ? (cue as AudioCueData).rate : 1;
  const numberMaster = numberCue?.children.find((child) => child.id === numberCue.number_master_id);
  const numberHasAudioPreview = !!numberMaster
    && (numberMaster.cue_type === "audio" || numberMaster.cue_type === "video")
    && !!numberMaster.file_path;
  const numberHasVisualPreview = !!numberCue?.children.some((child) =>
    (child.cue_type === "video" || child.cue_type === "image") && !!child.file_path,
  );
  useEffect(() => {
    if (!numberCue || !numberPreviewPlaying || numberClockManagedByInspector) return;
    const timer = window.setInterval(() => {
      const state = useNumberPreviewStore.getState();
      if (state.numberId !== numberCue.id || !state.playing) return;
      const next = state.positionMs + 33;
      if (next >= timelineDurationMs && timelineDurationMs > 0) {
        state.setPosition(numberCue.id, timelineDurationMs, timelineDurationMs);
        state.setPlaying(numberCue.id, false);
      } else {
        state.setPosition(numberCue.id, next, timelineDurationMs);
      }
    }, 33);
    return () => window.clearInterval(timer);
  }, [numberCue?.id, timelineDurationMs, numberPreviewPlaying, numberClockManagedByInspector]);

  useEffect(() => {
    if (isVideo || isNumber || !previewPlaying || previewActiveRef.current || !cueId) return;
    let lastTime = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const elapsed = Math.max(0, now - lastTime);
      lastTime = now;
      const next = previewCursorRef.current + elapsed * Math.max(0.01, previewPlaybackRate);
      const endMs = cue?.end_time_ms ?? durationMs;
      if (endMs > 0 && next >= endMs) {
        previewCursorRef.current = endMs;
        previewPlayingIntentRef.current = false;
        setPreviewPlaying(false);
        setPreviewUi((prev) => prev?.cueId === cueId ? { ...prev, positionMs: endMs } : prev);
      } else {
        previewCursorRef.current = next;
        setPreviewUi((prev) => prev?.cueId === cueId ? { ...prev, positionMs: next } : prev);
      }
    }, 33);
    return () => window.clearInterval(timer);
  }, [cueId, cue?.end_time_ms, durationMs, isNumber, isVideo, previewPlaybackRate, previewPlaying, previewSoundEnabled, previewVoice]);
  useEffect(() => {
    if (!numberCue) {
      if (cueId) useNumberPreviewStore.getState().clear(cueId);
      return;
    }
    useNumberPreviewStore.getState().select(numberCue.id, numberMasterDuration(numberCue));
  }, [numberCue?.id, timelineDurationMs]);

  const numberTracks = useMemo(() => numberCue
    ? buildNumberTimelineTracks(numberCue, numberAssets, timelineDurationMs, numberRangeStrips)
    : [], [numberCue, numberAssets, timelineDurationMs, numberRangeStrips]);

  // Number video tracks use the same window loader as a standalone video.
  // Convert each visible action/pass back to source time before requesting;
  // this keeps trims, rate changes, and loop boundaries aligned.
  useEffect(() => {
    if (!numberCue || !zoomView) {
      setNumberRangeStrips({});
      return;
    }
    const generation = numberAssetGenerationRef.current;
    const baseTracks = buildNumberTimelineTracks(numberCue, numberAssets, timelineDurationMs);
    const plans: Array<{ id: string; path: string; revision: string | null; request: NonNullable<ReturnType<typeof videoFilmstripRequest>> }> = [];
    const collect = (track: NumberTimelineTrack) => {
      if (track.cueType === "video" && track.sourcePath
        && typeof track.sourceEndMs === "number" && typeof track.sourceStartMs === "number") {
        const windows = visibleFilmstripSourceWindows({
          id: track.id,
          startMs: track.startMs,
          endMs: track.endMs,
          sourceStartMs: track.sourceStartMs,
          sourceEndMs: track.sourceEndMs,
          rate: track.rate,
          looped: track.looped,
        }, zoomView.startMs, zoomView.endMs);
        const fileDurationMs = Math.max(
          track.sourceEndMs,
          (track.media?.waveform?.file_duration_s ?? 0) * 1000,
        );
        for (const window of windows) {
          const request = videoFilmstripRequest(
            window.sourceStartMs,
            window.sourceEndMs,
            fileDurationMs,
            filmstripViewportWidth,
          );
          if (request) plans.push({ id: track.id, path: track.sourcePath, revision: track.sourceRevision ?? null, request });
        }
      }
      track.segments?.forEach(collect);
    };
    baseTracks.forEach(collect);
    if (plans.length === 0) {
      setNumberRangeStrips({});
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const loaded = new Array<VideoFilmstripWindow | null>(plans.length).fill(null);
      let cursor = 0;
      const worker = async () => {
        while (!cancelled) {
          const index = cursor++;
          if (index >= plans.length) return;
          const plan = plans[index];
          const urls = await getVideoFilmstripRange(
            plan.path,
            plan.request.startMs / 1000,
            plan.request.endMs / 1000,
            plan.request.tiles,
            FILMSTRIP_TILE_WIDTH,
          ).catch(() => null);
          if (!urls || cancelled) continue;
          const images = await Promise.all(urls.map(loadImage)).catch(() => null);
          if (images && !cancelled) loaded[index] = {
            sourceStartMs: plan.request.startMs,
            sourceEndMs: plan.request.endMs,
            tiles: images,
          };
        }
      };
      void Promise.all(Array.from({ length: Math.min(3, plans.length) }, worker)).then(() => {
        if (cancelled || generation !== numberAssetGenerationRef.current) return;
        const byCue: Record<string, NumberRangeAsset> = {};
        loaded.forEach((window, index) => {
          if (!window) return;
          const plan = plans[index];
          const asset = byCue[plan.id] ??= { filePath: plan.path, sourceRevision: plan.revision, windows: [] };
          asset.windows.push(window);
        });
        setNumberRangeStrips(byCue);
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [numberCue, numberMediaSourceKey, numberMediaLayoutKey, numberAssets, timelineDurationMs, zoomView, filmstripViewportWidth]);

  const applyNumberTrackEdit = useCallback((
    numberId: string,
    actionId: string,
    kind: "move" | "start" | "end",
    startMs: number,
    endMs: number,
    action: ReturnType<typeof numberVisualActions>[number],
  ) => {
    setCue((previous) => {
      if (!previous || previous.cue_type !== "number" || previous.id !== numberId) return previous;
      const sourceStart = Math.max(0, action.start_time_ms ?? 0);
      const timelineStart = action.timeline_start_ms ?? 0;
      const nextChildren = (previous.children ?? []).map((child) => {
        if (child.id !== actionId) return child;
        const next = { ...(child as NumberEditableChild) };
        if (kind === "start") next.start_time_ms = Math.max(0, Math.round(sourceStart + numberActionTimelineDeltaToSource(action, startMs - timelineStart)));
        if (kind === "end") next.end_time_ms = Math.max(0, Math.round(sourceStart + numberActionTimelineDeltaToSource(action, endMs - startMs)));
        if (action.cue_type === "image" && kind !== "move") next.display_duration_ms = Math.max(0, Math.round(endMs - startMs));
        return next;
      });
      const nextOffsets = { ...(previous.number_action_offsets_ms ?? {}) };
      if (kind === "move" || kind === "start") nextOffsets[actionId] = Math.round(startMs);
      return { ...previous, children: nextChildren, number_action_offsets_ms: nextOffsets };
    });
  }, []);

  if (activeTab === "Live") {
    return (
      <LiveMediaDock
        candidates={liveCandidates}
        selectedCue={selectedLiveCue}
        presentationOwner={livePresentationOwner as unknown as CueSummary | null}
        onSelectCue={(cueId) => setManualLiveSelection(createManualLiveMediaSelection(cueId))}
        onPresentationChanged={onSaved}
        showPreviewPanel={showLivePanel}
        reloadToken={reloadToken}
        onTabChange={setActiveTab}
        onClose={onClose}
      />
    );
  }

  if (!cue || cue.id !== cueId) {
    return (
      <div style={dockShell}>
        <div style={dockHeader}>
          <span aria-hidden="true" style={{ width: HEADER_CONTROLS_SLOT_WIDTH, flex: `0 0 ${HEADER_CONTROLS_SLOT_WIDTH}px` }} />
          <span style={{ color: "var(--wc-text-muted)", fontSize: 12 }}>{t("editorUi.emptyCueTitle")}</span>
          <span style={{ flex: 1 }} />
          {tabControls}
          <button onClick={onClose} style={headerBtn} title={t("editorUi.closeEditor")}>✕</button>
        </div>
        <div style={dockBody}>
          {t("editorUi.emptyCueMessage")}
        </div>
      </div>
    );
  }

  const hasVamp = slices.play_counts.some((c) => c === PLAY_COUNT_INFINITE);
  if (!cueId) return null;
  const previewFade = isAudioMediaCue(cue) ? audioFadeForCue(cue, durationMs) : null;
  // Runtime state comes from the workspace summary. getCue contains authored
  // fields and may carry a stale serialized state while transport is active.
  const previewFadeEditable = isAudioMediaCue(cue)
    && (cueRuntimeSummary?.state === "standby" || cueRuntimeSummary?.state === "completed")
    && !cueIsLoading;
  // Keep the silent inline-video cursor separate from both the main transport
  // playhead and the configured-headphone audition cursor.
  const previewPositionMs = isNumber
    ? numberPreviewPositionMs
    : isVideo ? videoTransport?.positionMs ?? null
      : previewPlayhead?.active ? previewPlayhead.media_position_ms : displayedPreviewUi?.positionMs ?? null;
  // Cue data fetched when the dock opened can be stale after GO/PAUSE. Timing
  // samples are the authoritative running/paused signal and remain present on
  // pause; the store state covers the short interval before the first sample.
  // A retained timing sample is enough for ordinary media, but it is not a
  // safe seek authority for a Number: after a stop the children may already
  // be gone while the last sample is still in the store. In that state a
  // timeline click is an inspector-preview seek, never a runtime seek.
  if (!showLivePanel && !presentationPreview) return null;

  return (
    <div style={dockShell}>
      {/* Header */}
      <div style={dockHeader}>
        <div style={controlsSlot}>
        {!isImage && (activeTab === "Preview" || isNumber) ? (
            <>
              {mediaIdentity
                ? <div style={videoControlsGroup}><VideoPreviewControls identity={mediaIdentity} buttonStyle={headerBtn} onTransportToggle={syncAuditionPlayback} onSeek={seekAuditionFromControl} /></div>
                : isNumber
                  ? <div style={videoControlsGroup}><NumberPreviewControls numberId={cueId} durationMs={timelineDurationMs} available={numberHasVisualPreview || numberHasAudioPreview} buttonStyle={headerBtn} onTransportToggle={syncAuditionPlayback} onSeek={seekAuditionFromControl} /></div>
                  : <button
                    type="button"
                    onClick={() => syncAuditionPlayback(!previewPlayingIntentRef.current)}
                    aria-label={previewPlaying ? t("editorUi.videoPreviewPause") : t("editorUi.videoPreviewPlay")}
                    title={previewPlaying ? t("editorUi.videoPreviewPause") : t("editorUi.videoPreviewPlay")}
                    style={headerBtn}
                  >{previewPlaying ? "❚❚" : "▶"}</button>}
              <button
                onClick={() => void toggleAudition()}
                style={{ ...headerBtn, color: previewSoundEnabled ? "#4ade80" : "var(--wc-text)" }}
                title={previewSoundEnabled ? t("editorUi.stopPreviewHeadphones") : t("editorUi.previewHeadphones")}
                aria-label={previewSoundEnabled ? t("editorUi.stopPreviewHeadphones") : t("editorUi.previewHeadphones")}
              >
                {previewSoundEnabled ? "🎧 ●" : "🎧"}
              </button>
            </>
          ) : null}
        </div>
        <div style={cueTitleGroup}>
          <CueTypeIcon type={isNumber ? "number" : isVideo ? "video" : isImage ? "image" : "audio"} size={16} tone="neutral" />
          <span title={cue.name} style={cueTitle}>{cue.name}</span>
          {cue.number && (
            <span style={{ flexShrink: 0, fontSize: 11, color: "var(--wc-text-muted)" }}>#{cue.number}</span>
          )}
          <span style={{ flexShrink: 0, fontSize: 11, color: "var(--wc-text-muted)" }}>
            {timelineDurationMs > 0 ? formatDurationMs(timelineDurationMs) : ""}
          </span>
        </div>
        {previewError && (
          <span style={headerMessage} title={previewError}>
            {previewError}
          </span>
        )}
        {hasVamp && (
          <span style={{ ...headerMessage, color: "#facc15" }} title={t("editorUi.vamps")}>
            ∞ vamp — release with a Devamp Cue
          </span>
        )}
        {saveError && (
          <span role="alert" style={headerMessage} title={saveError}>
            {saveError}
          </span>
        )}
        <span style={{ flex: 1 }} />
        {tabControls}
        <button onClick={onClose} style={headerBtn} title={t("editorUi.closeEditor")}>✕</button>
      </div>

      {/* Timeline */}
      {presentationPreview && presentationOwner && <div ref={presentationNavigationRef} style={{ flexShrink: 0 }}><PresentationControls owner={presentationOwner} mode="preview" currentChildId={presentationPreviewChildId} onStep={(direction) => onPresentationPreviewStep?.(direction)} /></div>}
      <div style={dockTimelineBody} ref={filmstripViewportRef}>
        {previewMediaOnly ? cue.file_path ? (
          <div style={{ height: "100%", display: "grid", placeItems: "center", overflow: "hidden" }}>
            <EditorErrorBoundary label={isVideo ? "Предпросмотр видео временно недоступен" : "Предпросмотр изображения временно недоступен"}>
              <MediaPreview
                cueId={cue.id}
                path={cue.file_path}
                sourceRevision={cue.media_source_revision}
                kind={resolveMediaPreviewKind(isVideo)}
                startMs={isVideo ? (cue as VideoCueData).start_time_ms ?? 0 : 0}
                durationMs={timelineDurationMs}
                playbackRate={isVideo ? (cue as VideoCueData).rate : 1}
                maxHeight={Math.max(0,
                  CLIP_EDITOR_DOCK_HEIGHT
                  - CLIP_EDITOR_DOCK_BORDER_HEIGHT
                  - CLIP_EDITOR_DOCK_HEADER_HEIGHT
                  - CLIP_EDITOR_BODY_PADDING_TOP
                  - CLIP_EDITOR_BODY_PADDING_BOTTOM
                  - 13
                  - presentationNavigationHeight,
                )}
              />
            </EditorErrorBoundary>
          </div>
        ) : (
          <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>{t("sweepUi.noFileAssigned")}</div>
        ) : timelineDurationMs > 0 ? (
          isNumber ? (
            <EditorErrorBoundary label="Таймлайн временно недоступен">
            <LiveTimeline
              durationMs={timelineDurationMs}
              startMs={cue.start_time_ms ?? null}
              endMs={cue.end_time_ms ?? null}
              slices={slices}
              height={liveTimelineCanvasHeight(CLIP_EDITOR_DOCK_HEADER_HEIGHT, {
                numberBands: isNumber,
                gainHint: cue.cue_type === "audio" || cue.cue_type === "video",
                reservedHeight: presentationNavigationHeight,
              })}
              paint={isVideo ? paintVideoTimeline : paintWaveform}
              paintKey={isVideo ? videoPaintKey : waveform}
              resetKey={isNumber ? `${cue.id}\u0000${numberMediaSourceKey}` : cue.file_path}
              mediaPositionMs={null}
              previewPositionMs={previewPositionMs}
              seekEnabled={canSeekProgramFromClipEditor(activeTab, cue.state, cue.cue_type)}
              numberPreWaitMs={isNumber ? cue.pre_wait_ms : 0}
              numberPostWaitMs={isNumber ? cue.post_wait_ms : 0}
              numberRuntimeElapsedMs={null}
              onSeekEnd={seekAuditionFromControl}
              onPreviewPosition={(ms) => {
                if (isNumber) {
                  useNumberPreviewStore.getState().setPosition(cueId, ms, timelineDurationMs);
                  return;
                }
                if (isVideo && mediaIdentity) {
                  useVideoPreviewTransport.getState().seek(mediaIdentity, ms);
                  return;
                }
                setPreviewUi((prev) => ({
                  ...(prev?.cueId === cueId ? prev : { cueId, voiceId: null, positionMs: null, error: null }),
                  positionMs: ms,
                }));
              }}
              onPreviewPositionEnd={(ms) => {
                if (isNumber) {
                  useNumberPreviewStore.getState().setPosition(cueId, ms, timelineDurationMs);
                  seekAuditionFromControl(ms);
                  return;
                }
                seekAuditionFromControl(ms);
              }}
              onZoomDetail={() => setWantDetail(true)}
              onViewChange={setZoomView}
              numberTracks={numberTracks}
              gainEnvelope={cue.cue_type === "audio" || cue.cue_type === "video" ? cue.gain_envelope : null}
              gainEnvelopeEditable={cue.cue_type === "audio" || cue.cue_type === "video"}
              audioFade={previewFade}
              audioFadeEditable={previewFadeEditable}
              audioFadeContextKey={cue.id}
              onAudioFadeDurationChange={(direction, ms) => {
                if (!previewFadeEditable) return;
                void save(direction === "in" ? { fade_in_ms: ms } : { fade_out_ms: ms }, true);
              }}
              onGainEnvelopeChange={(points) => void save({ gain_envelope: points })}
              onNumberTrackSnap={(track, _kind, rawStart, rawEnd) => {
                const edges = numberTracks.filter((item) => item.id !== track.id).flatMap((item) => [item.startMs, item.endMs]);
                const threshold = Math.max(1, timelineDurationMs * 9 / 600);
                const snappedStart = snapNumberTime(rawStart, timelineDurationMs, edges, threshold);
                const snappedEnd = snapNumberTime(rawEnd, timelineDurationMs, edges, threshold);
                return applyNumberDragSnap(_kind, { startMs: rawStart, endMs: rawEnd }, { startMs: snappedStart, endMs: snappedEnd });
              }}
              onNumberTrackChange={(track, kind, rawStart, rawEnd) => {
                if (!numberCue || track.master) return;
                // LiveTimeline already snaps and validates the final drag range.
                // Re-snapping here can collapse an image's minimum 100ms span.
                const start = Math.max(0, Math.min(timelineDurationMs, rawStart));
                const end = Math.max(start, Math.min(timelineDurationMs, rawEnd));
                const action = numberVisualActions(numberCue).find((item) => item.id === track.id);
                if (!action) return;
                const ticket = { cueId: numberCue.id, generation: ++saveGenerationRef.current };
                const isCurrent = () => isCurrentCueRequest(ticket, saveGenerationRef.current, saveCueIdRef.current);
                applyNumberTrackEdit(numberCue.id, action.id, kind, start, end, action);
                void (async () => {
                  try {
                    if (kind === "move" || kind === "start") await setNumberActionOffset(numberCue.id, action.id, start);
                    if (kind !== "move") {
                      if (action.cue_type === "image") await updateCue(action.id, { display_duration_ms: Math.max(0, end - start) });
                      else {
                        const sourceStart = Math.max(0, action.start_time_ms ?? 0);
                        const sourceDelta = start - (action.timeline_start_ms ?? 0);
                        await updateCue(action.id, kind === "start"
                          ? { start_time_ms: Math.max(0, Math.round(sourceStart + numberActionTimelineDeltaToSource(action, sourceDelta))) }
                          : { end_time_ms: Math.max(0, Math.round(sourceStart + numberActionTimelineDeltaToSource(action, end - start))) });
                      }
                    }
                    if (!isCurrent()) return;
                    const refreshed = await getCue(numberCue.id);
                    if (isCurrent() && displayedCueIdRef.current === numberCue.id && refreshed.id === numberCue.id) {
                      const normalized = normalizeNumberCueData(refreshed as NumberCueData & { master_child_id?: string | null; action_offsets_ms?: Record<string, number> });
                      setCue(normalized as ClipCue);
                    }
                    if (!isCurrent()) return;
                    setSaveError(null);
                    onSaved();
                  } catch (error) {
                    if (!isCurrent()) return;
                    setSaveError(formatInspectorSaveError(error, false, t));
                    const refreshed = await getCue(numberCue.id).catch(() => null);
                    if (refreshed && isCurrent() && displayedCueIdRef.current === numberCue.id) {
                      setCue(normalizeNumberCueData(refreshed as NumberCueData & { master_child_id?: string | null; action_offsets_ms?: Record<string, number> }) as ClipCue);
                    }
                  }
                })();
              }}
            />
            </EditorErrorBoundary>
          ) : (
            <EditorErrorBoundary label="Таймлайн временно недоступен">
              <SliceTimeline
                durationMs={durationMs}
                resetKey={`${cue.id}\u0000${cue.file_path ?? ""}`}
                startMs={cue.start_time_ms ?? null}
                endMs={cue.end_time_ms ?? null}
                slices={slices}
                height={CLIP_EDITOR_PREVIEW_TIMELINE_HEIGHT}
                paint={isVideo ? paintVideoTimeline : paintWaveform}
                paintKey={isVideo ? videoPaintKey : waveform}
                onCommitStart={(ms) => save({ start_time_ms: ms })}
                onCommitEnd={(ms) => save({ end_time_ms: ms })}
                onSlicesChange={(s) => save({ slices: s })}
                gainEnvelope={cue.cue_type === "audio" || cue.cue_type === "video" ? cue.gain_envelope : null}
                gainEnvelopeEditable={cue.cue_type === "audio" || cue.cue_type === "video"}
                audioFade={previewFade}
                audioFadeEditable={previewFadeEditable}
                audioFadeContextKey={cue.id}
                onAudioFadeDurationChange={(direction, ms) => {
                  if (!previewFadeEditable) return;
                  void save(direction === "in" ? { fade_in_ms: ms } : { fade_out_ms: ms }, true);
                }}
                onGainEnvelopeChange={(points) => void save({ gain_envelope: points })}
                dragPreview={isVideo ? dragPreview : undefined}
                onZoomDetail={() => setWantDetail(true)}
                onViewChange={setZoomView}
                previewPositionMs={previewPositionMs}
                onPreviewPosition={(ms) => {
                  if (isVideo && mediaIdentity) {
                    useVideoPreviewTransport.getState().seek(mediaIdentity, ms);
                    return;
                  }
                  setPreviewUi((prev) => ({
                    ...(prev?.cueId === cueId ? prev : { cueId, voiceId: null, positionMs: null, error: null }),
                    positionMs: ms,
                  }));
                }}
                onPreviewPositionEnd={seekAuditionFromControl}
              />
            </EditorErrorBoundary>
          )
        ) : (
          <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>
            {cue.file_path ? t("sweepUi.waitingMedia") : t("sweepUi.noFileAssigned")}
          </div>
        )}
      </div>
    </div>
  );
}

function LiveMediaDock({
  candidates,
  selectedCue,
  presentationOwner,
  onSelectCue,
  onPresentationChanged,
  showPreviewPanel,
  reloadToken,
  onTabChange,
  onClose,
}: {
  candidates: ReturnType<typeof activeLiveMediaCandidates>;
  selectedCue: ReturnType<typeof resolveLiveMediaSelection>;
  presentationOwner: CueSummary | null;
  onSelectCue: (cueId: string) => void;
  onPresentationChanged: () => void;
  showPreviewPanel: boolean;
  reloadToken?: number;
  onTabChange: (tab: ClipEditorTab) => void;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [compactHeader, setCompactHeader] = useState(false);
  const headerRef = useRef<HTMLDivElement>(null);
  const [presentationNavigationRef, presentationNavigationHeight] = useMeasuredHeight(!!presentationOwner);
  const [cue, setCue] = useState<AudioCueData | VideoCueData | ImageCueData | null>(null);
  const [numberCue, setNumberCue] = useState<NumberCueData | null>(null);
  const [numberAssets, setNumberAssets] = useState<Record<string, NumberMediaAsset>>({});
  const liveLoadedNumberSourceKey = numberCue ? numberMediaSourceSignature(numberCue.children) : "";
  const liveLoadedNumberLayoutKey = numberCue ? numberMediaLayoutSignature(numberCue) : "";
  const [waveform, setWaveform] = useState<WaveformData | null>(null);
  const [tiles, setTiles] = useState<HTMLImageElement[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const timing = useTimingStore((state) => selectedCue ? state.timings[selectedCue.id] : undefined);
  const liveNumberSourceKey = selectedCue?.cue_type === "number" ? numberMediaSourceSignature((selectedCue.children ?? []) as unknown as CueSummary[]) : "";
  const liveNumberLayoutKey = selectedCue?.cue_type === "number" ? numberMediaLayoutSignature({
    children: (selectedCue.children ?? []) as unknown as CueSummary[], number_master_id: selectedCue.number_master_id ?? null,
    number_action_offsets_ms: selectedCue.number_action_offsets_ms,
  }) : "";

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header || typeof ResizeObserver === "undefined") return;
    const updateLayout = () => setCompactHeader(usesCompactLiveHeader(header.clientWidth));
    updateLayout();
    const observer = new ResizeObserver(updateLayout);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setCue(null);
    setNumberCue(null);
    setWaveform(null);
    setTiles(null);
    setLoadError(null);
  }, [selectedCue?.id]);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    if (!selectedCue) return () => { cancelled = true; };
    void (async () => {
      try {
        const details = await getCue(selectedCue.id);
        if (cancelled) return;
        if (details.cue_type === "number") {
          setNumberCue(normalizeNumberCueData(details as NumberCueData));
          return;
        }
        if (details.cue_type !== "audio" && details.cue_type !== "video" && details.cue_type !== "image") return;
        setCue(details as AudioCueData | VideoCueData | ImageCueData);
      } catch (error) {
        if (!cancelled) setLoadError(String(error));
      }
    })();
    return () => { cancelled = true; };
  }, [selectedCue?.id, selectedCue?.media_source_revision, liveNumberSourceKey, liveNumberLayoutKey, reloadToken]);

  useEffect(() => {
    let cancelled = false;
    if (!numberCue) { setNumberAssets({}); return () => { cancelled = true; }; }
    const generationCue = numberCue;
    const children: CueSummary[] = [];
    const collect = (items: CueSummary[]) => items.forEach((item) => {
      if (item.cue_type === "audio" || item.cue_type === "video" || item.cue_type === "image") children.push(item);
      if (item.cue_type === "group") collect(item.children ?? []);
    });
    collect(generationCue.children);
    const filmstripKey = (child: CueSummary) => child.cue_type === "video" && child.file_path
      ? JSON.stringify([child.file_path, cueSourceWindow(child).startMs, cueSourceWindow(child).endMs])
      : child.cue_type === "image" ? JSON.stringify([child.file_path, child.media_source_revision ?? null]) : null;
    const pendingAssets = Object.fromEntries(children.map((child) => {
      const cached = numberAssets[child.id];
      const path = child.file_path ?? null;
      const key = filmstripKey(child);
      const sameSource = cached?.cueId === child.id && cached.filePath === path
        && cached.sourceRevision === child.media_source_revision;
      return [child.id, {
        cueId: child.id, filePath: path, sourceRevision: child.media_source_revision, filmstripKey: key,
        waveform: canReuseNumberWaveformAsset(cached, child.id, path, child.media_source_revision) ? cached!.waveform : null,
        tiles: sameSource && cached?.filmstripKey === key ? cached.tiles : null,
      } satisfies NumberMediaAsset];
    })) as Record<string, NumberMediaAsset>;
    setNumberAssets(pendingAssets);
    void Promise.all(children.map(async (child) => {
      const cached = numberAssets[child.id];
      const path = child.file_path ?? null;
      const key = filmstripKey(child);
      const waveform = canReuseNumberWaveformAsset(cached, child.id, path, child.media_source_revision)
        ? cached!.waveform!
        : path && (child.cue_type === "audio" || child.cue_type === "video")
          ? await getWaveformPeaks(child.id, 1200).catch(() => null)
          : null;
      const source = cueSourceWindow(child);
      const tiles = child.cue_type === "image" && child.file_path
        ? cached?.cueId === child.id && cached.filePath === path && cached.sourceRevision === child.media_source_revision && cached.filmstripKey === key
          ? cached.tiles
          : await getMediaThumbnail(child.file_path, false).then(loadImage).then((image) => [image]).catch(() => null)
        : child.cue_type === "video" && child.file_path
        ? cached?.cueId === child.id && cached.filePath === path && cached.sourceRevision === child.media_source_revision && cached.filmstripKey === key
          ? cached.tiles
          : await (source.endMs > source.startMs
            ? getVideoFilmstripRange(child.file_path, source.startMs / 1000, source.endMs / 1000, FILMSTRIP_TILES, FILMSTRIP_TILE_WIDTH)
            : getVideoFilmstrip(child.file_path, FILMSTRIP_TILES, FILMSTRIP_TILE_WIDTH))
            .then((urls) => Promise.all(urls.map(loadImage))).catch(() => null)
        : null;
      return [child.id, { cueId: child.id, filePath: path, sourceRevision: child.media_source_revision, filmstripKey: key, waveform, tiles }] as const;
    })).then((entries) => {
      if (cancelled) return;
      const assets = Object.fromEntries(entries) as Record<string, NumberMediaAsset>;
      const normalizationMultipliers = numberNormalizationMultipliers(generationCue.children);
      const addGroups = (items: CueSummary[]) => items.forEach((item) => {
        if (item.cue_type !== "group") return;
        addGroups(item.children ?? []);
        assets[item.id] = { cueId: item.id, filePath: null, filmstripKey: null, waveform: composeGroupWaveform(item, Object.fromEntries(Object.entries(assets).map(([id, asset]) => [id, asset.waveform])), 1200, normalizationMultipliers), tiles: null };
      });
      addGroups(generationCue.children);
      setNumberAssets(assets);
    });
    return () => { cancelled = true; };
  }, [numberCue?.id, liveLoadedNumberSourceKey, liveLoadedNumberLayoutKey]);

  useEffect(() => {
    let cancelled = false;
    setWaveform(null);
    setTiles(null);
    if (!selectedCue || cue?.id !== selectedCue.id || cue.cue_type === "image") {
      return () => { cancelled = true; };
    }
    void getWaveformPeaks(selectedCue.id, 4096).then((peaks) => {
      if (!cancelled) setWaveform(peaks);
    }).catch(() => {});
    if (cue.cue_type === "video" && cue.file_path) {
      void getVideoFilmstrip(cue.file_path, 16, FILMSTRIP_TILE_WIDTH)
        .then((urls) => Promise.all(urls.map(loadImage)))
        .then((images) => { if (!cancelled) setTiles(images); })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [selectedCue?.id, selectedCue?.media_source_revision, cue?.id, cue?.cue_type, cue?.file_path]);

  const durationMs = numberCue
    ? numberMasterDuration(numberCue)
    : cue && "display_duration_ms" in cue
    ? Math.max(0, cue.display_duration_ms ?? selectedCue?.duration_ms ?? 0)
    : (waveform?.file_duration_s ?? 0) * 1000
      || cue?.file_duration_ms
      || cue?.cached_duration_ms
      || cue?.duration_ms
      || selectedCue?.file_duration_ms
      || selectedCue?.duration_ms
      || 0;
  const cueType = numberCue ? "number" : cue?.cue_type ?? selectedCue?.cue_type;
  const trackName = numberCue?.name ?? cue?.name ?? selectedCue?.name ?? "";
  const liveAudioFade = cue?.cue_type === "audio" || cue?.cue_type === "video"
    ? audioFadeForCue(cue, durationMs)
    : null;
  const runtimePositionMs = cueType === "number"
    ? timing?.action_elapsed_ms ?? null
    : cueType === "image"
    ? timing?.elapsed_ms ?? null
    : timing?.media_position_ms ?? null;
  const seekEnabled = cueType === "number"
    ? selectedCue?.state === "running" || selectedCue?.state === "paused"
    : canSeekProgramFromClipEditor("Live", selectedCue?.state, cueType);
  const trimStartMs = cue && "start_time_ms" in cue ? cue.start_time_ms : null;
  const trimEndMs = cue && "end_time_ms" in cue ? cue.end_time_ms : null;
  const liveSlices = cue && "slices" in cue ? cue.slices : undefined;
  const livePaint = useCallback<TrimPainter>((ctx, width, height) => {
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, width, height);
  }, []);
  const masterCue = numberCue?.children.find((child) => child.id === numberCue.number_master_id);
  const numberMasterSlices = (masterCue as (CueSummary & { slices?: SliceList }) | undefined)?.slices;
  const numberTracks = useMemo(() => numberCue
    ? buildNumberTimelineTracks(numberCue, numberAssets, durationMs).map((track) => ({
      ...track,
      readonly: true,
      segments: track.segments?.map((segment) => ({ ...segment, readonly: true })),
    }))
    : [], [numberCue, numberAssets, durationMs]);
  const masterSource = masterCue ? cueSourceWindow(masterCue) : { startMs: 0, endMs: 0 };
  const masterRate = masterCue?.cue_type === "audio" || masterCue?.cue_type === "video" ? cuePlaybackRate(masterCue) : 1;
  const masterLooped = masterCue ? numberActionLooped(masterCue as NumberVisualAction) : false;
  const numberSlices = useMemo(() => numberSourceSlicesToAction(numberMasterSlices,
    masterSource.startMs, masterSource.endMs, masterRate, durationMs, masterLooped),
  [numberMasterSlices, masterSource.startMs, masterSource.endMs, masterRate, durationMs, masterLooped]);
  const track = selectedCue && durationMs > 0 && !numberCue ? [{
    id: selectedCue.id,
    name: trackName,
    startMs: 0,
    endMs: durationMs,
    sourceStartMs: 0,
    sourceEndMs: durationMs,
    master: true,
    cueType: cueType as "audio" | "video" | "image",
    media: { waveform, tiles },
      normalizationMultiplier: cue && (cue.cue_type === "audio" || cue.cue_type === "video") ? cueNormalizationMultiplier(cue) ?? undefined : undefined,
      normalizationStartMs: cue && (cue.cue_type === "audio" || cue.cue_type === "video") ? cue.start_time_ms ?? 0 : undefined,
      normalizationEndMs: cue && (cue.cue_type === "audio" || cue.cue_type === "video") ? cue.end_time_ms ?? durationMs : undefined,
  }] : [];
  const tabControls = (
    <div role="tablist" aria-label="Clip editor view" style={{ display: "flex", gap: 2, flexShrink: 0 }}>
      {showPreviewPanel && <button type="button" role="tab" aria-selected={false} onClick={() => onTabChange("Preview")} style={tabButton(false)}>{t("editorUi.previewTab")}</button>}
      <button type="button" role="tab" aria-selected="true" onClick={() => onTabChange("Live")} style={tabButton(true)}>{t("editorUi.liveTab")}</button>
    </div>
  );

  return (
    <div style={dockShell}>
      <div
        ref={headerRef}
        style={{
          ...dockHeader,
          display: "grid",
          gridTemplateColumns: compactHeader ? "minmax(0, 1fr) auto" : "minmax(0, 1fr) auto minmax(0, 1fr)",
          gridTemplateRows: compactHeader ? "auto auto" : "auto",
          height: "auto",
          minHeight: compactHeader ? 62 : CLIP_EDITOR_DOCK_HEADER_HEIGHT,
          gap: 8,
        }}
      >
        {candidates.length > 0 ? (
          <select
            aria-label={t("editorUi.liveCueSelect")}
            value={selectedCue?.id ?? ""}
            onChange={(event) => onSelectCue(event.target.value)}
            style={{ gridColumn: "1", gridRow: "1", width: "100%", maxWidth: 320, minWidth: 0, boxSizing: "border-box", color: "var(--wc-text)", background: "var(--wc-bg-app)", border: "1px solid var(--wc-border)", borderRadius: 4, padding: "3px 6px" }}
          >
            {candidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.isBackgroundScreensaver ? `${t("editorUi.backgroundScreensaver")} · ` : ""}
                {candidate.number ? `#${candidate.number} ` : ""}{candidate.name ?? candidate.id}
                {candidate.file_path ? ` · ${candidate.file_path.split(/[\\/]/).pop()}` : ""}
              </option>
            ))}
          </select>
        ) : (
          <span style={{ gridColumn: "1", gridRow: "1", minWidth: 0, color: "var(--wc-text-muted)", fontSize: 12 }}>{t("editorUi.noLiveMedia")}</span>
        )}
        {selectedCue && (() => {
          const labels = getLiveTimingLabels(selectedCue, durationMs > 0 ? durationMs : null, timing);
          return (
            <div style={{
              ...liveTimingLabels,
              gridColumn: compactHeader ? "1 / -1" : "2",
              gridRow: compactHeader ? "2" : "1",
              justifySelf: "center",
            }}>
              <span style={liveTimingEntry}>
                <span style={liveTimingCaption}>{t("editorUi.liveDuration")}</span>
                <span style={{ ...liveTimingValue, color: "var(--wc-accent)" }}>{labels.duration}</span>
              </span>
              <span style={liveTimingEntry}>
                <span style={liveTimingCaption}>{t("editorUi.liveRemaining")}</span>
                <span style={{ ...liveTimingValue, color: "#d6a765" }}>{labels.remaining}</span>
              </span>
            </div>
          );
        })()}
        <div style={{ gridColumn: compactHeader ? "2" : "3", gridRow: "1", justifySelf: "end", display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {tabControls}
          <button onClick={onClose} style={{ ...headerBtn, flexShrink: 0 }} title={t("editorUi.closeEditor")}>✕</button>
        </div>
      </div>
      {presentationOwner && <div ref={presentationNavigationRef} style={{ flexShrink: 0 }}><PresentationControls owner={presentationOwner} mode="live" onChanged={onPresentationChanged} /></div>}
      <div style={dockTimelineBody}>
        {loadError ? (
          <div role="alert" style={{ color: "var(--wc-text-muted)", padding: 16 }}>{loadError}</div>
        ) : !selectedCue ? (
          <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>{t("editorUi.noLiveMedia")}</div>
        ) : numberCue ? (
          durationMs <= 0 ? (
            <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>{t("sweepUi.waitingMedia")}</div>
          ) : (
            <EditorErrorBoundary label="Таймлайн временно недоступен">
              <LiveTimeline
                durationMs={durationMs}
                startMs={null}
                endMs={durationMs}
                slices={numberSlices}
                height={liveTimelineCanvasHeight(
                  compactHeader ? CLIP_EDITOR_LIVE_HEADER_COMPACT_HEIGHT : CLIP_EDITOR_DOCK_HEADER_HEIGHT,
                  { numberBands: false, gainHint: false, reservedHeight: presentationNavigationHeight },
                )}
                paint={livePaint}
                paintKey={numberAssets}
                resetKey={`${numberCue.id}\u0000${liveLoadedNumberSourceKey}`}
                mediaPositionMs={runtimePositionMs}
                seekEnabled={seekEnabled}
                numberTracks={numberTracks}
                selectNumberTracks={false}
                showNumberTimingBands={false}
                numberPreWaitMs={numberCue.pre_wait_ms}
                numberPostWaitMs={numberCue.post_wait_ms}
                numberRuntimeElapsedMs={timing?.elapsed_ms ?? null}
                gainEnvelope={null}
                gainEnvelopeReadOnly={false}
                onSeek={(positionMs) => {
                  if (!seekEnabled) return;
                  void seekCue(numberCue.id, Math.max(0, Math.round(positionMs))).catch((error) => setLoadError(String(error)));
                }}
              />
            </EditorErrorBoundary>
          )
        ) : !cue || (durationMs <= 0 && cue.cue_type !== "image") ? (
          <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>{t("sweepUi.waitingMedia")}</div>
        ) : cue.cue_type === "image" ? (
          cue.file_path ? (
            <div style={{ height: "100%", display: "grid", placeItems: "center", overflow: "hidden" }}>
              <EditorErrorBoundary label="Предпросмотр изображения временно недоступен">
                <MediaPreview
                  cueId={cue.id}
                  path={cue.file_path}
                  sourceRevision={cue.media_source_revision}
                  kind="image"
                  maxHeight={Math.max(0,
                    CLIP_EDITOR_DOCK_HEIGHT
                    - CLIP_EDITOR_DOCK_BORDER_HEIGHT
                    - (compactHeader ? CLIP_EDITOR_LIVE_HEADER_COMPACT_HEIGHT : CLIP_EDITOR_DOCK_HEADER_HEIGHT)
                    - CLIP_EDITOR_BODY_PADDING_TOP
                    - CLIP_EDITOR_BODY_PADDING_BOTTOM
                    - presentationNavigationHeight
                    - 12,
                  )}
                />
              </EditorErrorBoundary>
            </div>
          ) : (
            <div style={{ color: "var(--wc-text-faint)", fontSize: 12, padding: 16, textAlign: "center" }}>{t("sweepUi.noFileAssigned")}</div>
          )
        ) : (
          <EditorErrorBoundary label="Таймлайн временно недоступен">
            <LiveTimeline
              durationMs={durationMs}
              startMs={trimStartMs ?? null}
              endMs={trimEndMs ?? durationMs}
              slices={normalizeSlices(liveSlices)}
              height={liveTimelineCanvasHeight(
                compactHeader ? CLIP_EDITOR_LIVE_HEADER_COMPACT_HEIGHT : CLIP_EDITOR_DOCK_HEADER_HEIGHT,
                { reservedHeight: presentationNavigationHeight },
              )}
              paint={livePaint}
              paintKey={{ waveform, tiles }}
              resetKey={selectedCue.id}
              mediaPositionMs={runtimePositionMs}
              seekEnabled={seekEnabled}
              numberTracks={track}
              showNumberTimingBands={false}
              gainEnvelope={cue && "gain_envelope" in cue ? cue.gain_envelope : null}
              gainEnvelopeReadOnly={cue?.cue_type === "audio" || cue?.cue_type === "video"}
              audioFade={liveAudioFade}
              audioFadeContextKey={cue?.id ?? selectedCue.id}
              onSeek={(positionMs) => {
                if (!seekEnabled || !selectedCue) return;
                void seekCueMedia(selectedCue.id, Math.max(0, Math.round(positionMs))).catch((error) => setLoadError(String(error)));
              }}
            />
          </EditorErrorBoundary>
        )}
      </div>
    </div>
  );
}

function useMeasuredHeight(enabled: boolean): readonly [React.RefCallback<HTMLDivElement>, number] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => setElement(node), []);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    if (!enabled || !element) {
      setHeight(0);
      return;
    }
    const measure = () => setHeight(element.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, element]);
  return [ref, height] as const;
}

function useMeasuredWidth(): readonly [React.RefCallback<HTMLDivElement>, number] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => setElement(node), []);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) {
      setWidth(0);
      return;
    }
    const measure = () => setWidth(Math.max(1, element.clientWidth - 24));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [ref, width] as const;
}

const dockShell: React.CSSProperties = {
  borderTop: "1px solid var(--wc-border)",
  background: "var(--wc-bg-app)",
  display: "flex",
  flexDirection: "column",
  height: CLIP_EDITOR_DOCK_HEIGHT,
  minHeight: CLIP_EDITOR_DOCK_HEIGHT,
  maxHeight: CLIP_EDITOR_DOCK_HEIGHT,
  flex: `0 0 ${CLIP_EDITOR_DOCK_HEIGHT}px`,
  boxSizing: "border-box",
  overflow: "hidden",
};

const dockHeader: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "6px 12px",
  height: CLIP_EDITOR_DOCK_HEADER_HEIGHT,
  minHeight: CLIP_EDITOR_DOCK_HEADER_HEIGHT,
  boxSizing: "border-box",
  flexShrink: 0,
  borderBottom: "1px solid var(--wc-border)",
  background: "var(--wc-bg-deepest)",
};

const liveTimingLabels: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 16,
  flex: "0 1 auto",
  minWidth: 0,
  fontSize: 11,
  fontVariantNumeric: "tabular-nums",
};

const liveTimingEntry: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 5,
  whiteSpace: "nowrap",
};

const liveTimingCaption: React.CSSProperties = {
  color: "var(--wc-text-muted)",
  fontWeight: 400,
};

const liveTimingValue: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 400,
};

const dockBody: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "var(--wc-text-faint)",
  fontSize: 12,
  overflow: "hidden",
};

const dockTimelineBody: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  padding: `${CLIP_EDITOR_BODY_PADDING_TOP}px 12px ${CLIP_EDITOR_BODY_PADDING_BOTTOM}px`,
  boxSizing: "border-box",
  overflow: "hidden",
};

const controlsSlot: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  flex: `0 0 ${HEADER_CONTROLS_SLOT_WIDTH}px`,
  width: HEADER_CONTROLS_SLOT_WIDTH,
  minWidth: HEADER_CONTROLS_SLOT_WIDTH,
};

const videoControlsGroup: React.CSSProperties = {
  width: VIDEO_CONTROLS_SLOT_WIDTH,
  flex: `0 0 ${VIDEO_CONTROLS_SLOT_WIDTH}px`,
};

const cueTitleGroup: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  flex: "1 1 auto",
  minWidth: 0,
  fontWeight: 600,
  fontSize: 13,
  overflow: "hidden",
};

const cueTitle: React.CSSProperties = {
  flex: "1 1 auto",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const headerMessage: React.CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
  maxWidth: 180,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: 11,
  color: "#f87171",
};

const headerBtn: React.CSSProperties = {
  background: "var(--wc-bg-surface)",
  border: "1px solid var(--wc-border-strong)",
  borderRadius: 4,
  color: "var(--wc-text)",
  cursor: "pointer",
  fontSize: 11,
  padding: "2px 8px",
};

const tabButton = (active: boolean): React.CSSProperties => ({
  background: active ? "var(--wc-accent)" : "var(--wc-bg-surface)",
  border: `1px solid ${active ? "var(--wc-accent)" : "var(--wc-border-strong)"}`,
  borderRadius: 4,
  color: active ? "var(--wc-accent-fg)" : "var(--wc-text-secondary)",
  cursor: "pointer",
  fontSize: 11,
  fontWeight: active ? 600 : 400,
  padding: "2px 9px",
});
