import { beforeEach, describe, expect, it, vi } from "vitest";
import { useNormalizationQueue } from "../normalizationQueue";

describe("normalization queue", () => {
  beforeEach(() => { useNormalizationQueue.setState({ jobs: [] }); });
  it("runs jobs sequentially and records each result", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    useNormalizationQueue.getState().enqueue({ id: "one", cueId: "a", name: "A" }, async () => { order.push("one-start"); await gate; order.push("one-end"); });
    useNormalizationQueue.getState().enqueue({ id: "two", cueId: "b", name: "B" }, async () => { order.push("two"); });
    await Promise.resolve();
    expect(order).toEqual(["one-start"]);
    release();
    await vi.waitFor(() => expect(useNormalizationQueue.getState().jobs.every((job) => job.status === "done")).toBe(true));
    expect(order).toEqual(["one-start", "one-end", "two"]);
  });
  it("continues after an individual error and exposes its result", async () => {
    useNormalizationQueue.getState().enqueue({ id: "bad", cueId: "a", name: "A" }, async () => { throw new Error("failed"); });
    useNormalizationQueue.getState().enqueue({ id: "good", cueId: "b", name: "B" }, async () => undefined);
    await vi.waitFor(() => expect(useNormalizationQueue.getState().jobs[1]?.status).toBe("done"));
    expect(useNormalizationQueue.getState().jobs[0]).toMatchObject({ status: "error", error: "Error: failed" });
  });

  it("skips a cancelled queued operation and settles the batch", async () => {
    const { enqueue, cancel } = useNormalizationQueue.getState();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runSecond = vi.fn(async () => undefined);
    const first = enqueue({ id: "first", cueId: "a", name: "A" }, () => gate);
    const second = enqueue({ id: "second", cueId: "b", name: "B" }, runSecond);
    cancel("second");
    release();
    await Promise.all([first, second]);
    expect(runSecond).not.toHaveBeenCalled();
    expect(useNormalizationQueue.getState().jobs.map((job) => job.status)).toEqual(["done", "cancelled"]);
  });

  it("does not report cancellation once saving started", async () => {
    const { enqueue, cancel } = useNormalizationQueue.getState();
    const run = enqueue({ id: "saving", cueId: "a", name: "A" }, async (_, __, onCommitStart) => {
      onCommitStart();
      cancel("saving");
      throw "SAVE_FAILED";
    });
    await run;
    expect(useNormalizationQueue.getState().jobs[0]).toMatchObject({ status: "error", error: "SAVE_FAILED" });
  });
});
