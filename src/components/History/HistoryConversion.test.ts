import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import type { CueSummary, MediaConversionJob } from "../../lib/types";
import { useMediaConversionStore } from "../../stores/mediaConversionStore";
import { DetachedMediaConversionDialog, MediaConverterDialog } from "../MediaConversion/MediaConverterDialog";
import { buildMediaConversionRequest, requestMediaConversionDialog, resolveMediaConversionDialog, subscribeToMediaConversionDialogs } from "../MediaConversion/mediaConversionModel";
import { HistoryConversionRow } from "./HistoryButton";
import { historyPopoverPosition } from "./historyModel";

const video = { id: "video", name: "Red video", cue_type: "video", file_path: "red.mp4" } as CueSummary;
const audio = { id: "audio", name: "Mono audio", cue_type: "audio", file_path: "mono.m4a" } as CueSummary;
const image = { id: "image", name: "Still", cue_type: "image", file_path: "still.png" } as CueSummary;
const group = { id: "group", cue_type: "group", children: [video, audio] } as CueSummary;
const completed: MediaConversionJob = {
  id: "earlier", cue_id: video.id, input_path: "C:\\media\\red.mp4", output_path: "converted-red.mp4",
  mode: "optimize", status: "completed", progress: 1, applied_to_cue: true,
  processed: null, total: null, speed: null, source_size: null, new_size: null,
};
const newer: MediaConversionJob = { ...completed, id: "later", cue_id: audio.id, input_path: audio.file_path! };
const close = vi.fn();

afterEach(() => {
  setLocale("en");
  useMediaConversionStore.setState({ jobs: [], batches: [] });
});

describe("media conversion in History", () => {
  it("renders a keyboard-accessible row and an explicit Open button for the result", () => {
    setLocale("en");
    const html = renderToStaticMarkup(createElement(HistoryConversionRow, {
      job: completed, cueName: video.name, disabled: false, onOpen: vi.fn(), onCancel: vi.fn(),
    }));
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
    expect(html).toContain('class="cue-history-job-summary"');
    expect(html).toContain(video.name);
    expect(html).toContain(">Open</button>");
  });

  it("preserves progress, errors and cancellation details in the History rows", () => {
    setLocale("en");
    const row = (job: MediaConversionJob) => renderToStaticMarkup(createElement(HistoryConversionRow, {
      job, disabled: false, onOpen: vi.fn(), onCancel: vi.fn(),
    }));
    expect(row({ ...completed, status: "running", progress: 0.37 })).toMatch(/<progress[^>]*value="0.37"/);
    expect(row({ ...completed, status: "running" })).toContain(">Cancel</button>");
    expect(row({ ...completed, status: "failed", error_category: "output", error: "Write failed" }))
      .toContain('title="Write failed"');
    expect(row({ ...completed, status: "cancelled" })).toContain("Cancelled");
  });

  it("routes an explicit result to the original cue while another cue is selected and sends one request", () => {
    const target = new EventTarget();
    const open = vi.fn();
    const stop = subscribeToMediaConversionDialogs(target, open);
    requestMediaConversionDialog(completed, target);
    expect(open).toHaveBeenCalledExactlyOnceWith(completed);
    // Audio was last selected. The request names the exact job, even when its cue is nested.
    const request = open.mock.calls[0][0];
    const resolved = resolveMediaConversionDialog(request, [group], [completed, newer], []);
    expect(resolved.targets).toEqual([video]);
    expect(resolved.job?.id).toBe(completed.id);
    stop();
    requestMediaConversionDialog(newer, target);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("reopens tracked batch jobs and keeps the remaining active entries on Clear", () => {
    const running: MediaConversionJob = { ...newer, status: "running", progress: 0.5 };
    const store = useMediaConversionStore.getState();
    store.upsert(completed);
    store.upsert(running);
    store.rememberBatch([completed, running]);
    const state = useMediaConversionStore.getState();
    const resolved = resolveMediaConversionDialog(completed, [group], state.jobs, state.batches);
    expect(resolved.targets).toEqual([video, audio]);
    expect(resolved.batch).toEqual([completed, running]);
    state.clearFinished();
    expect(useMediaConversionStore.getState().jobs).toEqual([running]);
    expect(useMediaConversionStore.getState().batches).toEqual([]);
  });

  it("keeps all completed actions in the existing converter and the output folder for a missing cue", () => {
    setLocale("en");
    const html = renderToStaticMarkup(createElement(MediaConverterDialog, {
      cue: video, initialJob: completed, onClose: close, onRefresh: vi.fn(),
    }));
    expect(html).toMatch(/<dialog[^>]*aria-modal="true"[^>]*data-history-keys/);
    expect(html).toContain("Open output folder");
    expect(html).toContain("Restore original");
    expect(html).toContain("Replace cue media");
    expect(html).toContain("flex-wrap:wrap");
    expect(html).toContain("max-width:100%");
    expect(html).toContain("white-space:normal");
    expect(html).toContain("overflow-wrap:anywhere");
    const missing = resolveMediaConversionDialog(completed, [], [], []);
    expect(missing.targets).toEqual([]);
    const detached = renderToStaticMarkup(createElement(DetachedMediaConversionDialog, { initialJob: missing.job!, onClose: close }));
    expect(detached).toContain("Open output folder");
    expect(detached).not.toContain("Replace cue media");
  });

  it("shows the 30 FPS hint only when the selection contains video", () => {
    setLocale("en");
    const render = (primary: CueSummary, cues?: CueSummary[]) => renderToStaticMarkup(createElement(MediaConverterDialog, {
      cue: primary, cues, onClose: close, onRefresh: vi.fn(),
    }));
    expect(render(video)).toContain("at most 30 FPS");
    expect(render(image, [image, video])).toContain("at most 30 FPS");
    expect(render(image)).not.toContain("at most 30 FPS");
    expect(render(audio)).not.toContain("at most 30 FPS");
  });

  it("uses auto after changing from 60 FPS to Optimize and handles two videos plus audio", () => {
    const build = (cue: CueSummary, mode: "size" | "optimize", fps: "auto" | "original" | "25" | "30" | "50" | "60") =>
      buildMediaConversionRequest(cue, mode, 2, "720p", "jpg", fps);
    expect(build(video, "size", "60").target_fps).toBe("60");
    expect(build(video, "optimize", "60").target_fps).toBe("auto");
    const secondVideo = { ...video, id: "video-2", file_path: "blue.mp4" } as CueSummary;
    const groupRequests = [video, secondVideo, audio].map((cue) => build(cue, "size", "60"));
    expect(groupRequests.map((request) => request.target_fps)).toEqual(["60", "60", null]);
    expect(groupRequests[2].max_resolution).toBeNull();
  });

  it("centers the native conversion dialog despite the stage margin reset", () => {
    const css = readFileSync(new URL("../MediaConversion/MediaConverterDialog.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.media-conversion-modal\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*margin:\s*auto;/);
  });
  it("anchors History at the top without scrolling the stage", () => {
    expect(historyPopoverPosition({ right: 315, top: 4, bottom: 36 }, { width: 320, height: 300 }))
      .toEqual({ left: 8, top: 44, bottom: undefined, width: 304, maxHeight: 248 });
    const css = readFileSync(new URL("./HistoryButton.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.cue-history-panel\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*2147483647;/);
    expect(css).toMatch(/\.cue-history-body\s*\{[^}]*overflow-y:\s*auto;/);
  });
});
