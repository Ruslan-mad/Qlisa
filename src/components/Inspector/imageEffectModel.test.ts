import { describe, expect, it } from "vitest";
import nativeImageEffects from "../../../src-tauri/src/engine/output_engine/image_effect.rs?raw";
import type { ImageEffectData, ImageEffectKind } from "../../lib/types";
import {
  DEFAULT_GLINT,
  DEFAULT_IMAGE_EFFECT,
  IMAGE_EFFECTS,
  fittedImageEffectBounds,
  imageEffectColorComponents,
  imageEffectIndex,
  imageEffectPhase,
  imageEffectPoint,
  imageEffectPointPatch,
  imageEffectPoints,
  imageEffectRandomSeed,
  imageEffectScalePatch,
  imageEffectSignature,
  imageEffectSlots,
  imageEffectTiming,
  isAnimatingImageEffect,
  MAX_IMAGE_EFFECT_RANDOM_SEED,
  nextImageEffectRandomSeed,
  selectImageEffect,
  storeImageEffectSlots,
  supportsImageEffectRandomMotion,
} from "./imageEffectModel";

describe("image effect editor model", () => {
  it("uses the native shader index for each effect", () => {
    const declaration = nativeImageEffects.match(/pub enum ImageEffectKind \{([^}]+)\}/)?.[1] ?? "";
    const nativeKinds = Array.from(declaration.matchAll(/^\s*([A-Z]\w+),\s*$/gm), ([, name]) =>
      name.replace(/[A-Z]/g, (letter, index) => (index ? "_" : "") + letter.toLowerCase()),
    );
    expect(nativeKinds).toHaveLength(33);
    expect(["none", ...Object.keys(IMAGE_EFFECTS)].sort()).toEqual([...nativeKinds].sort());
    nativeKinds.forEach((kind, index) => expect(imageEffectIndex(kind as ImageEffectKind)).toBe(index));
  });

  it("uses a 20 second cycle and restrained defaults for breathing, sway, and flicker", () => {
    expect(selectImageEffect("breathe")).toMatchObject({ duration_ms: 20_000, strength: 0.05 });
    expect(selectImageEffect("sway").angle_deg).toBe(5);
    expect(selectImageEffect("flicker").strength).toBe(0.1);
  });

  it("preserves timing when changing the effect kind", () => {
    expect(selectImageEffect("wave", { ...DEFAULT_IMAGE_EFFECT, duration_ms: 5_000, repeat: false, smooth: false }))
      .toMatchObject({ kind: "wave", duration_ms: 5_000, repeat: false, smooth: false });
  });

  it("keeps a custom path inside the image and locks a 1× point to the center", () => {
    const effect = selectImageEffect("custom");
    expect(imageEffectPoint(effect, "from")).toEqual({ x: 0.36, y: 0.42 });
    expect(imageEffectPoint(effect, "to")).toEqual({ x: 0.65, y: 0.58 });
    expect(imageEffectPointPatch({ ...effect, to_scale: 2 }, "to", { x: 1, y: 0 }))
      .toEqual({ to_x: 0.75, to_y: 0.25 });
    expect(imageEffectScalePatch(effect, "to", 0.9)).toEqual({ to_scale: 1, to_x: 0.5, to_y: 0.5 });
    expect(imageEffectPointPatch(effect, "center", { x: 1.2, y: -0.2 })).toEqual({ center_x: 1, center_y: 0 });
  });

  it("matches the repeating and finite action clocks", () => {
    const effect = selectImageEffect("zoom_in");
    expect(imageEffectPhase(effect, 45_000)).toBe(0.25);
    expect(imageEffectPhase({ ...effect, repeat: false }, 45_000)).toBe(1);
    expect(imageEffectPhase({ ...effect, repeat: false }, 5_000)).toBe(0.25);
  });

  it("keeps the phase and the exact 24-bit cycle paired at boundaries", () => {
    const duration_ms = 1003;
    const effect = { ...selectImageEffect("pan"), duration_ms };
    expect(imageEffectTiming(effect, duration_ms * 3 - 0.001, true)).toMatchObject({ cycle: 2 });
    expect(imageEffectTiming(effect, duration_ms * 3, true)).toEqual({ phase: 0, cycle: 3 });
    expect(imageEffectTiming(effect, duration_ms * 3 + 0.001, true).phase).toBeGreaterThan(0);
    expect(imageEffectTiming(effect, duration_ms * MAX_IMAGE_EFFECT_RANDOM_SEED, true))
      .toEqual({ phase: 0, cycle: MAX_IMAGE_EFFECT_RANDOM_SEED });
    expect(imageEffectTiming(effect, duration_ms * (MAX_IMAGE_EFFECT_RANDOM_SEED + 1), true))
      .toEqual({ phase: 0, cycle: 0 });
    expect(imageEffectTiming({ ...effect, repeat: false }, 4 * duration_ms, true)).toEqual({ phase: 1, cycle: 0 });
  });

  it("keeps each random seed and the author’s manual direction in the stack", () => {
    const pan = { ...selectImageEffect("pan"), direction_deg: 315, random_motion: true, random_seed: 0xffff_ffff };
    const lens = { ...selectImageEffect("lens"), random_motion: true, random_seed: 0xff_fffe };
    const vignette = { ...selectImageEffect("vignette"), repeat: false, random_motion: true, random_seed: 41 };
    const stored = storeImageEffectSlots([pan, lens, vignette]);
    const slots = imageEffectSlots(stored);
    expect(slots[0]).toMatchObject({ direction_deg: 315, random_motion: true, random_seed: MAX_IMAGE_EFFECT_RANDOM_SEED });
    expect(slots.map(imageEffectRandomSeed)).toEqual([MAX_IMAGE_EFFECT_RANDOM_SEED, MAX_IMAGE_EFFECT_RANDOM_SEED - 1, 0]);
    expect(slots[2].random_seed).toBe(41);
    expect(imageEffectRandomSeed({ ...slots[0], random_motion: false })).toBe(0);
    expect(imageEffectRandomSeed({ ...slots[2], repeat: true })).toBe(41);
    expect(supportsImageEffectRandomMotion({ ...pan, kind: "route" })).toBe(false);
    expect(nextImageEffectRandomSeed(MAX_IMAGE_EFFECT_RANDOM_SEED, 0xffff_ffff)).toBe(2);
    expect(nextImageEffectRandomSeed(7, 0xffff_fffe)).toBe(MAX_IMAGE_EFFECT_RANDOM_SEED - 1);
  });

  it("preserves the single-effect format and stores later slots without nesting", () => {
    const zoom = selectImageEffect("zoom_in");
    const route = selectImageEffect("route", { ...DEFAULT_IMAGE_EFFECT, duration_ms: 500, repeat: false });
    const color = { ...selectImageEffect("color_blend"), color_from: "#12bA03" };
    const legacy: ImageEffectData = { kind: "zoom_in", strength: 0.4 };
    expect(imageEffectSlots(legacy)).toEqual([zoom]);
    expect(imageEffectSlots({})).toEqual([]);
    expect(storeImageEffectSlots([zoom])).toEqual(zoom);
    expect(storeImageEffectSlots([zoom, route, color, route])).toEqual({
      ...zoom, additional: [route, { ...color, color_from: "#12BA03" }],
    });
    expect(imageEffectSlots(storeImageEffectSlots([zoom, route, color]))).toEqual([
      zoom, route, { ...color, color_from: "#12BA03" },
    ]);
    expect(storeImageEffectSlots([route, color]).kind).toBe("route");
    expect(storeImageEffectSlots([])).toEqual(DEFAULT_IMAGE_EFFECT);
  });

  it("restores white for legacy sweeps and preserves an explicitly chosen glint color", () => {
    const glint = selectImageEffect("glint");
    expect(glint).toMatchObject(DEFAULT_GLINT);
    const legacy: ImageEffectData = { kind: "glint" };
    const legacyWithSharedColor = { ...legacy, color_from: "#ffd27a" };
    expect(imageEffectSlots(legacy)[0]).toMatchObject(DEFAULT_GLINT);
    expect(imageEffectSlots(legacyWithSharedColor)[0]).toMatchObject(DEFAULT_GLINT);
    expect(imageEffectSlots({ ...legacy, color_from: "#ee1080" })[0].color_from).toBe("#EE1080");

    const custom = {
      ...glint, glint_shape: "star" as const, color_from: "#FFD27A",
      glint_size: 0.23, glint_blur: 0.4, glint_angle_deg: 135,
    };
    const blend = selectImageEffect("color_blend");
    expect(blend.color_from).toBe("#FFD27A");
    expect(imageEffectSlots(storeImageEffectSlots([blend, custom]))).toEqual([blend, custom]);
    expect(imageEffectSlots({ ...blend, additional: [legacyWithSharedColor] })[1]).toMatchObject(DEFAULT_GLINT);
  });

  it("normalizes precision in save echoes without merging distinct slot settings", () => {
    const wave = selectImageEffect("wave");
    expect(imageEffectSignature([wave])).toBe(imageEffectSignature([{ ...wave, strength: Math.fround(wave.strength) }]));
    expect(imageEffectSignature([wave, { ...wave, duration_ms: 1_003 }]))
      .not.toBe(imageEffectSignature([wave, { ...wave, duration_ms: 1_004 }]));
    expect(imageEffectColorComponents("#FF8000")).toEqual([1, 128 / 255, 0]);
  });

  it("uses the four constrained route positions in traversal order", () => {
    const effect = selectImageEffect("route");
    expect(imageEffectPoints("route")).toEqual(["from", "to", "c", "d"]);
    expect(imageEffectPoint(effect, "c")).toEqual({ x: effect.c_x, y: effect.c_y });
    expect(imageEffectScalePatch(effect, "d", 0.95)).toEqual({ d_scale: 1, d_x: 0.5, d_y: 0.5 });
    expect(imageEffectPointPatch(effect, "c", { x: 1.4, y: 0 })).toEqual({ c_x: 0.75, c_y: 0.25 });
  });

  it("uses independent playback durations and skips animation for static once effects", () => {
    const route = { ...selectImageEffect("route"), repeat: false, duration_ms: 500 };
    const loop = { ...selectImageEffect("rays"), duration_ms: 900 };
    expect(imageEffectPhase(route, 750)).toBe(1);
    expect(imageEffectPhase(loop, 750)).toBe(750 / 900);
    expect(isAnimatingImageEffect(route, 750)).toBe(false);
    expect(isAnimatingImageEffect(loop, 750)).toBe(true);
    for (const kind of ["vignette", "glow"] as const) {
      const breathing = selectImageEffect(kind);
      const steady = { ...breathing, repeat: false };
      expect(isAnimatingImageEffect(steady, 0)).toBe(false);
      expect(isAnimatingImageEffect(breathing, 0)).toBe(true);
    }
  });

  it("maps point placement to the displayed image area for fit, fill, and stretch", () => {
    expect(fittedImageEffectBounds("fit", 1, 2)).toEqual({ width: 1, height: 0.5 });
    expect(fittedImageEffectBounds("fill", 1, 2)).toEqual({ width: 2, height: 1 });
    expect(fittedImageEffectBounds("fit", 2, 1)).toEqual({ width: 0.5, height: 1 });
    expect(fittedImageEffectBounds("fill", 2, 1)).toEqual({ width: 1, height: 2 });
    expect(fittedImageEffectBounds("stretch", 2, 1)).toEqual({ width: 1, height: 1 });
  });
});
