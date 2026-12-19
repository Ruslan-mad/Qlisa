import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ImageEffectData, ImageEffectKind, ImageEffectParams } from "../../lib/types";
import {
  DEFAULT_IMAGE_EFFECT,
  MAX_IMAGE_EFFECTS,
  imageEffectPoints,
  imageEffectSignature,
  imageEffectSlots,
  isStaticImageEffect,
  selectImageEffect,
  storeImageEffectSlots,
  type ImageEffectPoint,
} from "./imageEffectModel";

export function useImageEffectEditor(
  stored: ImageEffectData | undefined,
  onSave: (effect: ImageEffectData) => void | Promise<void>,
) {
  const incoming = useMemo(() => imageEffectSlots(stored), [stored]);
  const incomingSignature = imageEffectSignature(incoming);
  const [slots, setSlots] = useState(incoming);
  const [selected, setSelected] = useState(0);
  const [adding, setAdding] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [restart, setRestart] = useState(0);
  const [placement, setPlacement] = useState<ImageEffectPoint | null>(null);
  const draft = useRef(incoming);
  const committed = useRef(incoming);
  const lastSaved = useRef(incoming);
  const outgoing = useRef<string[]>([]);
  const pending = useRef(0);
  const queue = useRef(Promise.resolve());
  const externalRevision = useRef(0);
  const active = adding ? slots.length : Math.min(selected, Math.max(0, slots.length - 1));
  const effect = slots[active] ?? DEFAULT_IMAGE_EFFECT;

  useLayoutEffect(() => {
    if (incomingSignature === imageEffectSignature(committed.current)) {
      outgoing.current = [];
      return;
    }
    // A previous save can be echoed while a newer local edit is still in flight.
    if (pending.current > 0 && outgoing.current.includes(incomingSignature)) return;

    externalRevision.current++;
    outgoing.current = [];
    const previousKind = committed.current[active]?.kind;
    draft.current = incoming;
    committed.current = incoming;
    lastSaved.current = incoming;
    setSlots(incoming);
    setAdding((current) => current && incoming.length < MAX_IMAGE_EFFECTS);
    setSelected((current) => Math.min(current, Math.max(0, incoming.length - 1)));
    if (incoming[active]?.kind !== previousKind) setPlacement(null);
  }, [incomingSignature]);

  const setDraft = useCallback((next: ImageEffectParams[]) => {
    if (imageEffectSignature(next) === imageEffectSignature(draft.current)) return;
    draft.current = next;
    setSlots(next);
  }, []);

  const preview = useCallback((patch: Partial<ImageEffectParams>) => {
    setDraft(draft.current.map((params, index) => index === active ? { ...params, ...patch } : params));
  }, [active, setDraft]);

  const rollback = useCallback(() => setDraft(committed.current), [setDraft]);

  const saveDraft = useCallback(() => {
    const next = draft.current;
    const signature = imageEffectSignature(next);
    if (signature === imageEffectSignature(committed.current)) return;
    committed.current = next;
    outgoing.current.push(signature);
    const revision = externalRevision.current;
    pending.current++;
    const save = async () => {
      try {
        if (revision !== externalRevision.current) return;
        await onSave(storeImageEffectSlots(next));
        if (revision === externalRevision.current) lastSaved.current = next;
      } catch {
        if (revision === externalRevision.current && committed.current === next) {
          committed.current = lastSaved.current;
          if (draft.current === next) setDraft(lastSaved.current);
        }
      } finally {
        if (--pending.current === 0) outgoing.current = [];
      }
    };
    queue.current = queue.current.then(save);
  }, [onSave, setDraft]);

  const commit = useCallback((patch?: Partial<ImageEffectParams>) => {
    if (patch) preview(patch);
    saveDraft();
  }, [preview, saveDraft]);

  const selectSlot = (index: number) => {
    saveDraft();
    setPlacement(null);
    setAdding(false);
    setSelected(index);
  };

  const addSlot = () => {
    if (draft.current.length >= MAX_IMAGE_EFFECTS) return;
    saveDraft();
    setPlacement(null);
    setAdding(true);
  };

  const removeSlot = () => {
    const next = draft.current.filter((_, index) => index !== active);
    setPlacement(null);
    setAdding(false);
    setSelected(Math.min(active, Math.max(0, next.length - 1)));
    setDraft(next);
    saveDraft();
  };

  const restartPreview = () => {
    setPlaying(true);
    setRestart((revision) => revision + 1);
  };

  const setRepeat = (repeat: boolean) => {
    commit({ repeat });
    if (!repeat && !isStaticImageEffect({ ...effect, repeat })) restartPreview();
  };

  const choose = (kind: ImageEffectKind) => {
    if (kind === "none") {
      removeSlot();
      return;
    }
    const next = [...draft.current];
    if (active >= MAX_IMAGE_EFFECTS) return;
    next[active] = selectImageEffect(kind, next[active]);
    setPlacement(null);
    setAdding(false);
    setSelected(active);
    setDraft(next);
    saveDraft();
    restartPreview();
  };

  return {
    active,
    slots,
    adding,
    effect,
    points: imageEffectPoints(effect.kind),
    playing,
    restart,
    placement,
    choose,
    selectSlot,
    addSlot,
    removeSlot,
    setPlacement,
    setRepeat,
    togglePlaying: () => setPlaying((current) => !current),
    restartPreview,
    preview,
    commit,
    rollback,
  };
}

export type ImageEffectEditorState = ReturnType<typeof useImageEffectEditor>;
