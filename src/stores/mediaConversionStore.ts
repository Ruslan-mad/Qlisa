import { create } from "zustand";
import type { MediaConversionJob } from "../lib/types";

interface MediaConversionState {
  jobs: MediaConversionJob[];
  batches: readonly (readonly string[])[];
  upsert: (job: MediaConversionJob) => void;
  rememberBatch: (jobs: readonly MediaConversionJob[]) => void;
  clearFinished: () => void;
}

export const useMediaConversionStore = create<MediaConversionState>((set) => ({
  jobs: [],
  batches: [],
  upsert: (job) => set((state) => ({
    jobs: state.jobs.some((item) => item.id === job.id)
      ? state.jobs.map((item) => item.id === job.id ? job : item)
      : [...state.jobs, job],
  })),
  rememberBatch: (jobs) => {
    const ids = jobs.map((job) => job.id);
    if (ids.length > 1) set((state) => ({
      batches: [...state.batches.filter((batch) => !batch.some((id) => ids.includes(id))), ids],
    }));
  },
  clearFinished: () => set((state) => {
    const jobs = state.jobs.filter((job) => job.status === "queued" || job.status === "running");
    const activeIds = new Set(jobs.map((job) => job.id));
    const batches = state.batches.map((batch) => batch.filter((id) => activeIds.has(id))).filter((batch) => batch.length > 1);
    return { jobs, batches };
  }),
}));
