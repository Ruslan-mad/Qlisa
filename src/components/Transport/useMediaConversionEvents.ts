import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { listMediaConversions, replaceCueMedia } from "../../lib/commands";
import { useMediaConversionStore } from "../../stores/mediaConversionStore";
import {
  handleMediaConversionJobUpdate,
  subscribeToMediaConversionEvents,
} from "./mediaConversionEvents";

export function useMediaConversionEvents() {
  const jobs = useMediaConversionStore((state) => state.jobs);
  const upsert = useMediaConversionStore((state) => state.upsert);
  const handledCompletionIds = useRef(new Set<string>());
  const active = jobs.some((job) => job.status === "queued" || job.status === "running");

  useEffect(() => {
    let mounted = true;
    const stop = subscribeToMediaConversionEvents(
      (handler) => listen("media-conversion-event", (event) => handler({ payload: event.payload })),
      (event) => {
        if (mounted) handleMediaConversionJobUpdate(event, upsert, replaceCueMedia, handledCompletionIds.current);
      },
    );
    void listMediaConversions().then((items) => {
      if (!mounted) return;
      for (const job of items) {
        // Preserve a live update received while fetching the initial snapshot.
        if (!useMediaConversionStore.getState().jobs.some((item) => item.id === job.id)) upsert(job);
      }
    }).catch(() => undefined);
    return () => { mounted = false; stop(); };
  }, [upsert]);

  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const timer = window.setInterval(() => {
      const currentJobs = useMediaConversionStore.getState().jobs;
      void listMediaConversions().then((items) => {
        if (!mounted) return;
        for (const item of items) {
          const previous = currentJobs.find((job) => job.id === item.id);
          if ((previous?.status === "queued" || previous?.status === "running")
            && useMediaConversionStore.getState().jobs.find((job) => job.id === item.id) === previous) {
            upsert(item);
          }
        }
      }).catch(() => undefined);
    }, 700);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [active, upsert]);
}
