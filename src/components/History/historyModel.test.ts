import { describe, expect, it } from "vitest";
import { historyChangeLabels, historyPopoverPosition, historyUndoSelection, visibleNormalizationJobs, type CueHistoryEntry } from "./historyModel";

describe("cue history", () => {
  const entry = (id: number): CueHistoryEntry => ({
    id, kind: "normalized", cues: [{ id: "a", name: "Cue A", changes: ["normalization_enabled"] }], created_at_ms: 0,
  });

  it("uses the displayed history head when undoing an older action", () => {
    const snapshot = [entry(123), entry(115)];
    expect(historyUndoSelection(snapshot, snapshot[1])).toEqual({ expectedHeadId: 123, targetId: 115 });
  });

  it("leaves committed normalization to the edit history", () => {
    const jobs = [{ id: "1", status: "done" }, { id: "2", status: "running" }, { id: "3", status: "error" }] as const;
    expect(visibleNormalizationJobs(jobs.map((job) => ({ ...job, cueId: "a", name: "Cue A", createdAt: 0 }))).map((job) => job.id))
      .toEqual(["2", "3"]);
  });

  it("keeps the popover under the title bar within a narrow window", () => {
    expect(historyPopoverPosition({ right: 235, top: 8, bottom: 40 }, { width: 250, height: 320 }))
      .toEqual({ left: 8, top: 48, bottom: undefined, width: 234, maxHeight: 264 });
  });

  it("uses the space above an anchor near the bottom edge", () => {
    expect(historyPopoverPosition({ right: 520, top: 360, bottom: 392 }, { width: 600, height: 400 }))
      .toEqual({ left: 80, top: undefined, bottom: 48, width: 440, maxHeight: 344 });
  });

  it("describes changed settings and merges related stored fields", () => {
    expect(historyChangeLabels(["name", "volume_db", "normalization_disabled", "image_effect", "start_time_ms", "end_time_ms"], "ru"))
      .toEqual(["Название", "Громкость", "Нормализацию выключили", "Эффект изображения", "Обрезка"]);
    expect(historyChangeLabels(["loop_count", "normalization_enabled", "output_id", "output_ids", "geometry"], "en"))
      .toEqual(["Loop", "Normalization enabled", "Video outputs", "Geometry"]);
  });
});
