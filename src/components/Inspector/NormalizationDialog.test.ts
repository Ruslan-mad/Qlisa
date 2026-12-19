import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioCueData, CameraCueData, NormalizationProfile, VideoCueData } from "../../lib/types";
import { setLocale, t } from "../../i18n";
import { LevelsTab } from "./LevelsTab";
import { NormalizationDialog, NormalizationResultSummary } from "./NormalizationDialog";
import { NormalizationSplitButton } from "./NormalizationSplitButton";

const profile: NormalizationProfile = {
  enabled: true, mode: "lufs", target_db: -18, peak_limit_db: -1, gain_db: 5,
  measured_peak_db: -8, measured_true_peak_db: -7, measured_lufs: -23,
  source_revision: "rev-1", start_time_ms: 100, end_time_ms: 900, rate: 1, limited: false,
};

function baseCue(type: "audio" | "video" | "camera", normalization?: NormalizationProfile | null) {
  return {
    id: `${type}-1`, cue_type: type, name: "Test", number: "1", notes: "", state: "standby",
    continue_mode: "do_not_continue", color: "none", pre_wait_ms: 0, post_wait_ms: 0,
    duration_ms: 1000, file_path: "sound.wav", media_source_revision: "rev-1", file_size_bytes: null,
    media_width: null, media_height: null, file_duration_ms: 1000, media_file_missing: false,
    is_loading: false, is_disabled: false, is_broken: false, is_warning: false,
    volume_db: 0, muted: false, pan: 0, level_matrix: null, output_patch_id: null,
    start_time_ms: 100, end_time_ms: 900, loop_count: 1, rate: 1, slices: { markers: [], play_counts: [1] },
    fade_in_ms: null, fade_in_curve: null, fade_out_ms: null, fade_out_curve: null,
    normalization,
  };
}

function renderLevels(cue: AudioCueData | VideoCueData | CameraCueData, isAudio = false) {
  return renderToStaticMarkup(createElement(LevelsTab, { cue, isAudio, onSave: vi.fn(), onSaveNormalization: vi.fn(async () => true), onSourceExported: vi.fn(async () => undefined), onNormalizationChanged: vi.fn() }));
}

afterEach(() => setLocale("en"));

describe("normalization inspector and dialog", () => {
  it("renders one normalization entry point for audio and video, but none for camera", () => {
    setLocale("en");
    const audio = renderLevels(baseCue("audio") as unknown as AudioCueData);
    const video = renderLevels(baseCue("video") as unknown as VideoCueData);
    const camera = renderLevels(baseCue("camera") as unknown as CameraCueData, true);
    expect(audio.match(/aria-label="Normalization…"/g)).toHaveLength(1);
    expect(video.match(/aria-label="Normalization…"/g)).toHaveLength(1);
    expect(camera).not.toContain("Normalization…");
    expect(audio).not.toContain("Calculate</button>");
    expect(audio).toContain(">Off</button>");
    expect(video).toContain(">Off</button>");
    expect(camera).not.toContain(">Off</button>");
  });

  it.each([
    ["en", "Off", "Turn normalization on. Restore current settings or normalize the peak to 99%.", "Normalization…"],
    ["ru", "Выключена", "Включить нормализацию. Восстановить актуальные настройки или нормализовать пик до 99%.", "Нормализация…"],
  ] as const)("labels the shared normalization controls in %s", (locale, action, hint, settings) => {
    setLocale(locale);
    const html = renderToStaticMarkup(createElement(NormalizationSplitButton, {
      cues: [baseCue("audio") as unknown as AudioCueData], onChanged: vi.fn(), onOpenSettings: vi.fn(),
    }));
    expect(html).toContain(`title="${hint}"`);
    expect(html).toContain(`>${action}</button>`);
    expect(html).toContain(`aria-label="${settings}"`);
  });

  it("shows active status only when the stored profile matches current source and trim", () => {
    setLocale("en");
    const active = renderLevels(baseCue("audio", profile) as unknown as AudioCueData);
    const stale = renderLevels(baseCue("audio", { ...profile, end_time_ms: 800 }) as unknown as AudioCueData);
    const disabled = renderLevels(baseCue("audio", { ...profile, enabled: false }) as unknown as AudioCueData);
    expect(active).toContain(">On</button>");
    expect(active).toContain("Active: Loudness (LUFS), +5.0 dB");
    expect(stale).toContain("File or trim changed — calculate again.");
    expect(stale).not.toContain("+5.0 dB");
    expect(disabled).toContain(">Off</button>");
    expect(disabled).toContain("Normalization is off");
    expect(disabled).not.toContain("+5.0 dB");
  });

  it("renders a modal with read-only waveform context and correctly labeled LUFS/peak units", () => {
    setLocale("en");
    const cue = baseCue("video", profile) as unknown as VideoCueData;
    const html = renderToStaticMarkup(createElement(NormalizationDialog, { cue, profile, onSave: vi.fn(), onSourceExported: vi.fn(async () => undefined), onClose: vi.fn() }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Target");
    expect(html).toContain("LUFS");
    expect(html).toContain("Loudness (LUFS) (Match Loudness)");
    expect(html).toContain("normalization-wave-legend");
    expect(html).toContain("Aggregate waveform (channel data unavailable)");
    expect(html).toContain("Waveform and Apply refer to this cue’s trim");
    expect(html).toContain("dBTP");
    expect(html).toContain("Save file</button>");
    expect(html).toContain("Save file as…</button>");
    expect(html).toContain("Only normalization is written to the file");
    expect(html).toContain("Apply to cue</button>");
    expect(html).not.toContain("Drag blue (start)");
    expect(html).not.toContain("Calculate and apply</button>");
    expect(html.indexOf("normalization-footer-file")).toBeLessThan(html.indexOf("normalization-footer-apply"));

    const peak = renderToStaticMarkup(createElement(NormalizationDialog, {
      cue: baseCue("audio", { ...profile, mode: "peak", target_db: -1 }) as unknown as AudioCueData,
      profile: { ...profile, mode: "peak", target_db: -1 }, onSave: vi.fn(), onSourceExported: vi.fn(async () => undefined), onClose: vi.fn(),
    }));
    expect(peak).toContain("Normalize to");
    expect(peak).toContain('aria-label="Peak target unit"');
    expect(peak).toContain('value="db"');
    expect(peak).toContain('checked="" value="percent"');
    expect(peak).toContain('value="89.125"');
  });

  it("shows only the original waveform until a candidate exists", () => {
    setLocale("en");
    const cue = baseCue("audio", null) as unknown as AudioCueData;
    const html = renderToStaticMarkup(createElement(NormalizationDialog, {
      cue, profile: null, onSave: vi.fn(), onSourceExported: vi.fn(async () => undefined), onClose: vi.fn(),
    }));
    expect(html).toContain('value="99"');
    expect(html).toContain('checked="" value="percent"');
    expect(html).toContain("normalization-wave-legend-inactive");
    expect(html).toContain("normalization-footer-file");
    expect(html).toContain("normalization-footer-apply");
  });

  it("offers a cue waveform preview and applies batch settings without analysis or file export", () => {
    setLocale("en");
    const audio = { ...baseCue("audio", profile), name: "First cue" } as unknown as AudioCueData;
    const video = { ...baseCue("video"), name: "Second cue" } as unknown as VideoCueData;
    const html = renderToStaticMarkup(createElement(NormalizationDialog, {
      batch: { cues: [audio, video], onApply: vi.fn() }, onClose: vi.fn(),
    }));
    expect(html).toContain("Cue waveform preview");
    expect(html).toContain('<option value="audio-1" selected="">First cue</option>');
    expect(html).toContain('<option value="video-1">Second cue</option>');
    expect(html).toContain('value="99"');
    expect(html).toContain("Calculate</button>");
    expect(html).toMatch(/<button(?![^>]* disabled)[^>]*>Apply to all<\/button>/);
    expect(html).not.toContain("normalization-footer-file");
    expect(html).not.toContain("Only normalization is written to the file");
    expect(html).not.toContain("Remove normalization");
  });

  it("shows measured and resulting levels with distinct units", () => {
    setLocale("en");
    const html = renderToStaticMarkup(createElement(NormalizationResultSummary, { candidate: profile, t }));
    expect(html).toContain(">Before</th>");
    expect(html).toContain(">After</th>");
    expect(html).toContain("Sample peak");
    expect(html).toContain("Integrated loudness");
    expect(html).toContain("dBFS");
    expect(html).toContain("dBTP");
    expect(html).toContain("LUFS");
  });
});
