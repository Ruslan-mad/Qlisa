// Inline audio waveform with trim markers, drawn DAW-style: a dim peak
// envelope with a brighter RMS body inside it, one column per CSS pixel.

import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioCueData, VideoCueData, WaveformData } from "../../lib/types";
import { getWaveformPeaks } from "../../lib/commands";
import { TrimStrip, type TrimPainter, useCanvasWidth } from "./TrimStrip";
import { useLocale } from "../../i18n";
import { activeNormalizationMultiplier } from "./normalizationModel";

/** Bins requested from the backend — enough for one bin per device pixel at
 *  the widest inspector on a 2× display. */
const WAVEFORM_BINS = 2000;
const waveformCache = new Map<string, WaveformData>();

/** Max over a bin range, for downsampling peaks to columns. */
function rangeMax(values: number[], from: number, to: number): number {
  let max = 0;
  for (let i = from; i < to && i < values.length; i++) {
    if (values[i] > max) max = values[i];
  }
  return max;
}

export function WaveformViewer({
  cue,
  onSave,
  onExpand,
  readOnly = false,
  previewGainDb,
}: {
  cue: AudioCueData | VideoCueData;
  onSave: (p: Partial<AudioCueData | VideoCueData>) => void;
  onExpand: () => void;
  readOnly?: boolean;
  /** Draw the candidate as a second read-only waveform from the same bins. */
  previewGainDb?: number;
}) {
  const { t } = useLocale();
  const waveform = useWaveformData(cue);
  const appliedMultiplier = activeNormalizationMultiplier(cue.normalization, {
    media_source_revision: cue.media_source_revision,
    start_time_ms: cue.start_time_ms,
    end_time_ms: cue.end_time_ms,
    rate: cue.cue_type === "audio" || cue.cue_type === "video" ? cue.rate || 1 : 1,
  });

  const paint = useCallback<TrimPainter>(
    (ctx, W, H, startX, endX) => {
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, W, H);

      const peaks = waveform?.peaks ?? [];
      const rms = waveform?.rms ?? [];
      if (peaks.length === 0) {
        ctx.fillStyle = "#475569";
        ctx.font = "11px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(
          waveform === null ? t("sweepUi.loadingWaveform") : t("sweepUi.noAudioData"),
          W / 2,
          H / 2 + 4,
        );
        return;
      }

      // Shaded active region
      ctx.fillStyle = "#0d2818";
      ctx.fillRect(startX, 0, endX - startX, H);

      // One column per CSS pixel: peak envelope (dim) + RMS body (bright).
      const mid = H / 2;
      const amp = H * 0.46;
      const gainMultiplier = previewGainDb === undefined ? 1 : Math.pow(10, previewGainDb / 20);
      for (let x = 0; x < W; x++) {
        const from = Math.floor((x / W) * peaks.length);
        const to = Math.max(from + 1, Math.floor(((x + 1) / W) * peaks.length));
        const peak = rangeMax(peaks, from, to);
        const body = rangeMax(rms, from, to);
        const inRegion = x >= startX && x <= endX;

        if (previewGainDb === undefined) {
        const multiplier = inRegion && appliedMultiplier !== null ? appliedMultiplier : 1;
        const peakH = Math.max(1, Math.min(1, peak * multiplier) * amp);
          ctx.fillStyle = inRegion ? "#15803d" : "#14532d";
          ctx.fillRect(x, mid - peakH, 1, peakH * 2);
          if (body > 0) {
            const bodyH = Math.max(1, Math.min(1, body * multiplier) * amp);
            ctx.fillStyle = inRegion ? "#4ade80" : "#166534";
            ctx.fillRect(x, mid - bodyH, 1, bodyH * 2);
          }
        } else {
          const originalMid = H * 0.25;
          const candidateMid = H * 0.75;
          const halfAmp = H * 0.21;
          const originalPeak = Math.max(1, peak * halfAmp);
          const candidatePeak = Math.max(1, Math.min(1, peak * gainMultiplier) * halfAmp);
          ctx.fillStyle = inRegion ? "#15803d" : "#14532d";
          ctx.fillRect(x, originalMid - originalPeak, 1, originalPeak * 2);
          ctx.fillStyle = inRegion ? "#4ade80" : "#166534";
          if (body > 0) ctx.fillRect(x, originalMid - Math.max(1, body * halfAmp), 1, Math.max(1, body * halfAmp) * 2);
          ctx.fillStyle = inRegion ? "#2563eb" : "#1e3a8a";
          ctx.fillRect(x, candidateMid - candidatePeak, 1, candidatePeak * 2);
          if (body > 0) {
            const candidateBody = Math.max(1, Math.min(1, body * gainMultiplier) * halfAmp);
            ctx.fillStyle = inRegion ? "#60a5fa" : "#1d4ed8";
            ctx.fillRect(x, candidateMid - candidateBody, 1, candidateBody * 2);
          }
        }
      }

      // Center line ties the two half-waves together visually.
      ctx.fillStyle = "rgba(74, 222, 128, 0.35)";
      if (previewGainDb === undefined) ctx.fillRect(0, mid - 0.5, W, 1);
    },
    [waveform, previewGainDb, appliedMultiplier, t],
  );

  if (!cue.file_path) return null;

  const fileDurMs = (waveform?.file_duration_s ?? 0) * 1000;

  return (
    <TrimStrip
      durationMs={fileDurMs}
      startMs={cue.start_time_ms}
      endMs={cue.end_time_ms}
      height={80}
      paint={paint}
      paintKey={waveform}
      resetKey={cue.id}
      onCommitStart={(ms) => onSave({ start_time_ms: ms })}
      onCommitEnd={(ms) => onSave({ end_time_ms: ms })}
      onExpand={readOnly ? undefined : onExpand}
      sliceMarkersMs={readOnly ? [] : (cue as AudioCueData).slices?.markers ?? []}
      readOnly={readOnly}
    />
  );
}

type WaveformSource = Pick<AudioCueData, "id" | "file_path" | "media_source_revision"> & {
  start_time_ms?: number | null;
  end_time_ms?: number | null;
};

function useWaveformData(cue: WaveformSource): WaveformData | null {
  const [waveform, setWaveform] = useState<WaveformData | null>(null);
  const requestGeneration = useRef(0);
  useEffect(() => {
    const generation = ++requestGeneration.current;
    let stale = false;
    const cacheKey = `${cue.id}\u0000${cue.file_path ?? ""}\u0000${cue.media_source_revision ?? ""}\u0000${WAVEFORM_BINS}`;
    const cached = waveformCache.get(cacheKey);
    setWaveform(cached ?? null);
    if (!cue.file_path || cached) return;
    getWaveformPeaks(cue.id, WAVEFORM_BINS)
      .then((data) => {
        if (stale || generation !== requestGeneration.current) return;
        waveformCache.set(cacheKey, data);
        if (waveformCache.size > 12) waveformCache.delete(waveformCache.keys().next().value!);
        setWaveform(data);
      })
      .catch(() => { if (!stale && generation === requestGeneration.current) setWaveform({ peaks: [], rms: [], file_duration_s: 0 }); });
    return () => { stale = true; };
  }, [cue.id, cue.file_path, cue.media_source_revision]);
  return waveform;
}

/** Larger, read-only presentation for normalization. It uses the same 2000-bin
 * waveform cache as the Inspector preview and does not decode media itself. */
export function NormalizationWaveform({ cue, previewGainDb, title }: {
  cue: WaveformSource;
  previewGainDb: number | null;
  title: string;
}) {
  const { t } = useLocale();
  const waveform = useWaveformData(cue);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasWidth = useCanvasWidth(canvasRef);
  const gain = previewGainDb === null ? 1 : Math.pow(10, previewGainDb / 20);
  const lanes = waveform?.channels?.length ? waveform.channels : null;
  const laneCount = lanes?.length ?? 1;
  const duration = waveform?.file_duration_s ?? 0;
  const trimStart = Math.max(0, Math.min(duration * 1000, cue.start_time_ms ?? 0));
  const trimEnd = Math.max(trimStart, Math.min(duration * 1000, cue.end_time_ms ?? duration * 1000));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const width = rect.width || 580;
    const height = rect.height || 230;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#050807";
    ctx.fillRect(0, 0, width, height);
    const top = 8;
    const bottom = height - 22;
    const plotWidth = Math.max(1, width - 50);
    const plotHeight = bottom - top;
    const laneHeight = plotHeight / laneCount;
    const ticks = [0, -6, -12];
    const trimStartX = duration > 0 ? (trimStart / 1000 / duration) * plotWidth : 0;
    const trimEndX = duration > 0 ? (trimEnd / 1000 / duration) * plotWidth : plotWidth;
    ctx.fillStyle = "rgba(34,197,94,.08)";
    ctx.fillRect(trimStartX, top, Math.max(0, trimEndX - trimStartX), plotHeight);
    for (let lane = 0; lane < laneCount; lane++) {
      const laneTop = top + lane * laneHeight;
      const mid = laneTop + laneHeight / 2;
      const amp = laneHeight * 0.46;
      for (const db of ticks) {
        const yOffset = Math.pow(10, db / 20) * amp;
        ctx.strokeStyle = db === 0 ? "rgba(180,220,190,.35)" : "rgba(130,160,140,.14)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, mid - yOffset);
        ctx.lineTo(plotWidth, mid - yOffset);
        if (db !== 0) {
          ctx.moveTo(0, mid + yOffset);
          ctx.lineTo(plotWidth, mid + yOffset);
        }
        ctx.stroke();
      }
      if (lanes) {
        ctx.fillStyle = "rgba(190,220,195,.72)";
        ctx.font = "10px sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(laneCount === 1 ? t("normalization.mono") : lane === 0 ? "L" : lane === 1 ? "R" : `${lane + 1}`, 5, laneTop + 12);
      }
      const channel = lanes?.[lane];
      const values = channel?.peaks ?? waveform?.peaks ?? [];
      const mins = channel?.min;
      const maxs = channel?.max;
      for (let x = 0; x < plotWidth; x++) {
        const from = Math.floor((x / plotWidth) * values.length);
        const to = Math.max(from + 1, Math.floor(((x + 1) / plotWidth) * values.length));
        const inTrim = duration <= 0 || (x >= trimStartX && x <= trimEndX);
        let min = Number.POSITIVE_INFINITY;
        let max = Number.NEGATIVE_INFINITY;
        for (let i = from; i < to && i < values.length; i++) {
          const low = mins?.[i] ?? -values[i];
          const high = maxs?.[i] ?? values[i];
          min = Math.min(min, low);
          max = Math.max(max, high);
        }
        if (!Number.isFinite(min) || !Number.isFinite(max)) { min = 0; max = 0; }
        const beforeY1 = mid - Math.min(1, max) * amp;
        const beforeY2 = mid - Math.max(-1, min) * amp;
        ctx.fillStyle = inTrim ? "rgba(34,197,94,.25)" : "rgba(61,91,74,.22)";
        ctx.fillRect(x, beforeY1, 1, Math.max(1, beforeY2 - beforeY1));
        if (previewGainDb !== null) {
          const candidateGain = inTrim ? gain : 1;
          const afterMin = Math.max(-1, Math.min(1, min * candidateGain));
          const afterMax = Math.max(-1, Math.min(1, max * candidateGain));
          const afterY1 = mid - afterMax * amp;
          const afterY2 = mid - afterMin * amp;
          ctx.fillStyle = inTrim ? "rgba(59,130,246,.62)" : "rgba(61,91,74,.24)";
          ctx.fillRect(x, afterY1, 1, Math.max(1, afterY2 - afterY1));
        }
        // Outline only the original bounds so the candidate remains visible.
        ctx.fillStyle = inTrim ? "#86efac" : "#52705c";
        ctx.fillRect(x, beforeY1, 1, 1);
        ctx.fillRect(x, beforeY2, 1, 1);
      }
    }
    ctx.strokeStyle = "rgba(112,255,155,.72)";
    ctx.setLineDash([3, 3]);
    for (const x of [trimStartX, trimEndX]) {
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = "#aeb9b0";
    ctx.font = "10px sans-serif";
    if (!waveform || !valuesExist(waveform)) {
      ctx.fillStyle = "#7b8980";
      ctx.textAlign = "center";
      ctx.fillText(waveform === null ? t("sweepUi.loadingWaveform") : t("sweepUi.noAudioData"), plotWidth / 2, height / 2);
    }
    ctx.textAlign = "center";
    const tickCount = Math.max(2, Math.min(8, Math.floor(plotWidth / 95)));
    for (let i = 0; i <= tickCount; i++) {
      const x = (i / tickCount) * plotWidth;
      ctx.strokeStyle = "rgba(170,190,175,.3)";
      ctx.beginPath(); ctx.moveTo(x, bottom); ctx.lineTo(x, bottom + 4); ctx.stroke();
      ctx.fillStyle = "#aeb9b0";
      ctx.textAlign = i === 0 ? "left" : i === tickCount ? "right" : "center";
      const labelX = i === 0 ? Math.min(plotWidth, x + 2) : i === tickCount ? Math.max(0, x - 2) : x;
      ctx.fillText(formatWaveTime(duration * i / tickCount), labelX, height - 5);
    }
    ctx.textAlign = "right";
    ctx.fillStyle = "#aeb9b0";
    ctx.fillText("dBFS", width - 3, top + 8);
    for (let lane = 0; lane < laneCount; lane++) {
      const mid = top + lane * laneHeight + laneHeight / 2;
      const amp = laneHeight * 0.46;
      for (const db of [0, -6, -12]) {
        const y = mid - Math.pow(10, db / 20) * amp;
        ctx.fillStyle = "#aeb9b0";
        ctx.fillText(String(db), width - 3, Math.max(top + 19, y));
      }
      ctx.fillStyle = "#7b8980";
      ctx.fillText("−∞", width - 3, Math.min(bottom - 2, mid + 3));
    }
  }, [waveform, previewGainDb, gain, laneCount, duration, trimStart, trimEnd, canvasWidth, t]);

  return <div className="normalization-wave" aria-label={title}>
    <canvas ref={canvasRef} role="img" aria-label={title} />
    <div className="normalization-wave-meta"><span>{lanes ? (laneCount === 1 ? t("normalization.mono") : t("normalization.channels", { count: laneCount })) : t("normalization.aggregate")}</span><span>{cue.start_time_ms !== null || cue.end_time_ms !== null ? `${formatWaveTime(trimStart / 1000)} – ${formatWaveTime(trimEnd / 1000)}` : formatWaveTime(duration)}</span><span>{previewGainDb === null ? "" : `${previewGainDb > 0 ? "+" : ""}${previewGainDb.toFixed(1)} dB`}</span></div>
  </div>;
}

function valuesExist(waveform: WaveformData): boolean {
  return waveform.peaks.length > 0 || Boolean(waveform.channels?.some((channel) => channel.max.length > 0));
}

function formatWaveTime(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const wholeSeconds = Math.floor(safe % 60);
  return `${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}`;
}
