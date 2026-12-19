import { create } from "zustand";

export type NormalizationJobStatus = "queued" | "running" | "done" | "error" | "cancelled";
export interface NormalizationJob {
  id: string;
  cueId: string;
  name: string;
  status: NormalizationJobStatus;
  error?: string;
  createdAt: number;
}
interface QueueState {
  jobs: NormalizationJob[];
  enqueue: (job: Omit<NormalizationJob, "status" | "createdAt">, run: (isCancelled: () => boolean, onCancel: (cancel: () => void) => void, onCommitStart: () => void) => Promise<void>) => Promise<void>;
  cancel: (id: string) => void;
  clearFinished: () => void;
}
const cancelled = new Set<string>();
const cancelHooks = new Map<string, () => void>();
const committing = new Set<string>();
let tail: Promise<void> = Promise.resolve();
export const useNormalizationQueue = create<QueueState>((set) => ({
  jobs: [],
  enqueue: (job, run) => {
    cancelled.delete(job.id);
    set((state) => ({ jobs: [...state.jobs, { ...job, status: "queued", createdAt: Date.now() }] }));
    tail = tail.then(async () => {
      try {
        if (cancelled.has(job.id)) return;
        set((state) => ({ jobs: state.jobs.map((item) => item.id === job.id ? { ...item, status: "running" } : item) }));
        await run(() => cancelled.has(job.id), (hook) => cancelHooks.set(job.id, hook), () => committing.add(job.id));
        set((state) => ({ jobs: state.jobs.map((item) => item.id === job.id ? { ...item, status: cancelled.has(job.id) ? "cancelled" : "done" } : item) }));
      } catch (error) {
        const status = cancelled.has(job.id) || /^CANCELLED\b/.test(String(error)) ? "cancelled" : "error";
        set((state) => ({ jobs: state.jobs.map((item) => item.id === job.id ? { ...item, status, error: String(error) } : item) }));
      } finally {
        cancelled.delete(job.id);
        cancelHooks.delete(job.id);
        committing.delete(job.id);
      }
    });
    return tail;
  },
  cancel: (id) => {
    const job = useNormalizationQueue.getState().jobs.find((item) => item.id === id);
    if (!job || (job.status !== "queued" && job.status !== "running") || committing.has(id)) return;
    cancelled.add(id);
    cancelHooks.get(id)?.();
    set((state) => ({ jobs: state.jobs.map((item) => item.id === id ? { ...item, status: "cancelled" } : item) }));
  },
  clearFinished: () => set((state) => ({ jobs: state.jobs.filter((job) => job.status === "queued" || job.status === "running") })),
}));
