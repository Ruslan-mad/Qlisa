import type { ImageEffectData, ImageEffectGlintShape, ImageEffectKind, ImageEffectParams } from "../../lib/types";

type Localized = readonly [en: string, ru: string];
type Category = "motion" | "distortion" | "light";
type EffectOptions = {
  index: number;
  name: Localized;
  category: Category;
  strength?: number;
  angle?: number;
  direction?: "arrows" | "spin";
  points?: "center" | "path" | "route";
  colors?: true;
  staticOnce?: Localized;
  smooth?: true;
};

// Keep the explicit indices in sync with ImageEffectKind in the output engine.
export const IMAGE_EFFECTS: Record<Exclude<ImageEffectKind, "none">, EffectOptions> = {
  zoom_in: { index: 1, name: ["Zoom in", "Приближение"], category: "motion", strength: 0.4, points: "center", smooth: true },
  zoom_out: { index: 2, name: ["Zoom out", "Отдаление"], category: "motion", strength: 0.4, points: "center", smooth: true },
  breathe: { index: 3, name: ["Breathing", "Дыхание"], category: "motion", strength: 0.05, points: "center" },
  pan: { index: 4, name: ["Pan", "Панорама"], category: "motion", strength: 0.45, direction: "arrows", smooth: true },
  orbit: { index: 5, name: ["Orbit", "Орбита"], category: "motion", strength: 0.35 },
  custom: { index: 6, name: ["From A to B", "От А к Б"], category: "motion", points: "path", smooth: true },
  wave: { index: 7, name: ["Wave", "Волна"], category: "distortion", strength: 0.3 },
  sway: { index: 8, name: ["Sway", "Покачивание"], category: "motion", strength: 0.05, angle: 5 },
  drift: { index: 9, name: ["Drift", "Дрейф"], category: "motion", strength: 0.35, direction: "arrows" },
  rotate: { index: 10, name: ["Rotation", "Вращение"], category: "motion", direction: "spin", points: "center" },
  spiral: { index: 11, name: ["Spiral", "Спираль"], category: "motion", strength: 0.35, angle: 18, points: "center" },
  pulse: { index: 12, name: ["Pulse", "Пульсация"], category: "motion", strength: 0.35, points: "center" },
  ripple: { index: 13, name: ["Ripple", "Рябь"], category: "distortion", strength: 0.3, points: "center" },
  flag: { index: 14, name: ["Flag", "Флаг"], category: "distortion", strength: 0.35 },
  elastic: { index: 15, name: ["Stretch", "Растяжение"], category: "distortion", strength: 0.35, points: "center" },
  swirl: { index: 16, name: ["Swirl", "Вихрь"], category: "distortion", strength: 0.5, points: "center" },
  lens: { index: 17, name: ["Moving lens", "Подвижная линза"], category: "distortion", strength: 0.65, points: "center" },
  kaleidoscope: { index: 18, name: ["Kaleidoscope", "Калейдоскоп"], category: "distortion", strength: 0.85, points: "center" },
  light_breathe: { index: 19, name: ["Breathing light", "Дыхание света"], category: "light", strength: 0.35 },
  glint: { index: 20, name: ["Light sweep", "Блик"], category: "light", strength: 0.65, direction: "arrows", smooth: true },
  hue: { index: 21, name: ["Hue shift", "Смена оттенка"], category: "light", strength: 0.55 },
  gradient: { index: 22, name: ["Moving gradient", "Подвижный градиент"], category: "light", strength: 0.65, direction: "arrows" },
  vignette: {
    index: 23, name: ["Vignette", "Виньетка"], category: "light", strength: 0.75, points: "center",
    staticOnce: ["Keeps the edges dark at the set intensity.", "Постоянно затемняет края с заданной интенсивностью."],
  },
  spotlight: { index: 24, name: ["Spotlight", "Прожектор"], category: "light", strength: 0.6, points: "center" },
  flicker: { index: 25, name: ["Flicker", "Мерцание"], category: "light", strength: 0.1 },
  route: { index: 26, name: ["Four-point route", "Маршрут по 4 точкам"], category: "motion", points: "route", smooth: true },
  rays: { index: 27, name: ["Sun rays", "Солнечные лучи"], category: "light", strength: 0.5, points: "center", direction: "arrows" },
  color_blend: { index: 28, name: ["Color transition", "Переход между цветами"], category: "light", strength: 0.65, smooth: true, colors: true },
  old_film: { index: 29, name: ["Old film", "Старая плёнка"], category: "light", strength: 0.45 },
  mirror_tunnel: { index: 30, name: ["Mirror tunnel", "Зеркальный тоннель"], category: "distortion", strength: 0.65, points: "center" },
  glow: {
    index: 31, name: ["Highlight glow", "Свечение ярких участков"], category: "light", strength: 0.65,
    staticOnce: ["Keeps the bright areas glowing at the set intensity.", "Яркие участки постоянно светятся с заданной интенсивностью."],
  },
  focus_breathe: { index: 32, name: ["Soft focus", "Плавное размытие"], category: "distortion", strength: 0.7 },
};

export const IMAGE_EFFECT_CATEGORIES: Record<Category, Localized> = {
  motion: ["Motion", "Движение"],
  distortion: ["Distortion", "Искажения"],
  light: ["Light and color", "Свет и цвет"],
};

export const MAX_IMAGE_EFFECTS = 3;
export const MAX_IMAGE_EFFECT_RANDOM_SEED = 0xff_ffff;

const randomMotionEffects = new Set<ImageEffectKind>([
  "zoom_in", "zoom_out", "breathe", "pan", "orbit", "wave", "sway", "drift", "rotate",
  "spiral", "pulse", "ripple", "flag", "elastic", "swirl", "lens", "kaleidoscope", "glint",
  "gradient", "vignette", "spotlight", "rays", "old_film", "mirror_tunnel",
]);

export function supportsImageEffectRandomMotion(effect: ImageEffectParams): boolean {
  return randomMotionEffects.has(effect.kind) && (effect.kind !== "vignette" || effect.repeat);
}

export function imageEffectRandomSeed(effect: ImageEffectParams): number {
  return effect.random_motion && supportsImageEffectRandomMotion(effect) ? normalizeRandomSeed(effect.random_seed) : 0;
}

function normalizeRandomSeed(seed: number): number {
  return (seed & MAX_IMAGE_EFFECT_RANDOM_SEED) || 1;
}

export function nextImageEffectRandomSeed(current: number, entropy = crypto.getRandomValues(new Uint32Array(1))[0]): number {
  const seed = normalizeRandomSeed(entropy);
  if (seed > 1 && seed !== current) return seed;
  return current < MAX_IMAGE_EFFECT_RANDOM_SEED ? Math.max(2, current + 1) : 2;
}

export const GLINT_SHAPES: Record<ImageEffectGlintShape, { index: number; name: Localized }> = {
  strip: { index: 0, name: ["Strip", "Полоса"] },
  oval: { index: 1, name: ["Oval", "Овал"] },
  circle: { index: 2, name: ["Circle", "Круг"] },
  star: { index: 3, name: ["Star", "Звезда"] },
};

export const DEFAULT_GLINT = {
  glint_shape: "strip",
  glint_size: 0.15,
  glint_blur: 1,
  glint_angle_deg: 0,
  color_from: "#FFFFFF",
} as const satisfies Pick<ImageEffectParams, "glint_shape" | "glint_size" | "glint_blur" | "glint_angle_deg" | "color_from">;

export const DEFAULT_IMAGE_EFFECT: ImageEffectParams = {
  kind: "none", duration_ms: 20_000, repeat: true, smooth: true,
  strength: 0.05, angle_deg: 5, direction_deg: 0,
  center_x: 0.5, center_y: 0.5,
  from_x: 0.5, from_y: 0.5, to_x: 0.55, to_y: 0.5,
  from_scale: 1, to_scale: 1.15,
  c_x: 0.5, c_y: 0.56, c_scale: 1.22,
  d_x: 0.45, d_y: 0.5, d_scale: 1.08,
  ...DEFAULT_GLINT,
  random_motion: false, random_seed: 1,
  color_from: "#FFD27A", color_to: "#497DFF",
};

export function selectImageEffect(kind: ImageEffectKind, previous = DEFAULT_IMAGE_EFFECT): ImageEffectParams {
  const options = kind === "none" ? undefined : IMAGE_EFFECTS[kind];
  return {
    ...DEFAULT_IMAGE_EFFECT,
    kind,
    duration_ms: previous.duration_ms,
    repeat: previous.repeat,
    smooth: previous.smooth,
    strength: options?.strength ?? DEFAULT_IMAGE_EFFECT.strength,
    angle_deg: options?.angle ?? DEFAULT_IMAGE_EFFECT.angle_deg,
    ...(kind === "glint" && DEFAULT_GLINT),
    ...(kind === "custom" && {
      from_x: 0.36, from_y: 0.42, from_scale: 1.6,
      to_x: 0.65, to_y: 0.58, to_scale: 1.9,
    }),
    ...(kind === "route" && {
      from_x: 0.32, from_y: 0.4, from_scale: 1.75,
      to_x: 0.65, to_y: 0.37, to_scale: 1.95,
      c_x: 0.68, c_y: 0.67, c_scale: 2,
      d_x: 0.37, d_y: 0.67, d_scale: 1.85,
    }),
  };
}

export type ImageEffectPathPoint = "from" | "to" | "c" | "d";
export type ImageEffectPoint = "center" | ImageEffectPathPoint;

export function imageEffectPoints(kind: ImageEffectKind): readonly ImageEffectPoint[] {
  if (kind === "none") return [];
  switch (IMAGE_EFFECTS[kind].points) {
    case "center": return ["center"];
    case "path": return ["from", "to"];
    case "route": return ["from", "to", "c", "d"];
    default: return [];
  }
}
type Point = { x: number; y: number };

export function constrainImageEffectPoint(point: Point, scale: number): Point {
  const margin = 0.5 / scale;
  return { x: clamp(point.x, margin, 1 - margin), y: clamp(point.y, margin, 1 - margin) };
}

export function imageEffectPoint(effect: ImageEffectParams, point: ImageEffectPoint): Point {
  const coords = { x: effect[`${point}_x`], y: effect[`${point}_y`] };
  return constrainImageEffectPoint(coords, point === "center" ? Infinity : effect[`${point}_scale`]);
}

export function imageEffectPointPatch(effect: ImageEffectParams, point: ImageEffectPoint, coords: Point): Partial<ImageEffectParams> {
  const { x, y } = constrainImageEffectPoint(coords, point === "center" ? Infinity : effect[`${point}_scale`]);
  return { [`${point}_x`]: x, [`${point}_y`]: y };
}

export function imageEffectScalePatch(effect: ImageEffectParams, point: ImageEffectPathPoint, scale: number): Partial<ImageEffectParams> {
  const next = clamp(Math.round(scale * 100) / 100, 1, 5);
  return {
    [`${point}_scale`]: next,
    ...imageEffectPointPatch({ ...effect, [`${point}_scale`]: next }, point, imageEffectPoint(effect, point)),
  };
}

export function isStaticImageEffect(effect: ImageEffectParams): boolean {
  return effect.kind === "none" || (!effect.repeat && Boolean(IMAGE_EFFECTS[effect.kind].staticOnce));
}

export function isAnimatingImageEffect(effect: ImageEffectParams, elapsedMs: number): boolean {
  return !isStaticImageEffect(effect) && (effect.repeat || elapsedMs < effect.duration_ms);
}

export function imageEffectTiming(effect: ImageEffectParams, elapsedMs: number, random = false) {
  if (isStaticImageEffect(effect)) return { phase: 1, cycle: 0 };
  const { duration_ms: duration, repeat } = effect;
  if (!repeat) return { phase: Math.min(1, elapsedMs / duration), cycle: 0 };
  const elapsedWholeMs = Math.floor(elapsedMs);
  const wholeRemainder = elapsedWholeMs % duration;
  return {
    phase: (wholeRemainder + (elapsedMs - elapsedWholeMs)) / duration,
    cycle: random ? ((elapsedWholeMs - wholeRemainder) / duration) & MAX_IMAGE_EFFECT_RANDOM_SEED : 0,
  };
}

export function imageEffectPhase(effect: ImageEffectParams, elapsedMs: number): number {
  return imageEffectTiming(effect, elapsedMs).phase;
}

export function imageEffectIndex(kind: ImageEffectKind): number {
  return kind === "none" ? 0 : IMAGE_EFFECTS[kind].index;
}

function normalizeImageEffect(effect: Partial<ImageEffectParams>): ImageEffectParams {
  // Select only the shared parameter fields, even when reading the root object.
  const result = { ...DEFAULT_IMAGE_EFFECT };
  for (const key of Object.keys(result) as (keyof ImageEffectParams)[]) {
    Object.assign(result, { [key]: effect[key] ?? result[key] });
  }
  const colorFrom = result.color_from.toUpperCase();
  // Older sweeps ignored the shared color field and always used white.
  const legacyGlintColor = effect.glint_shape == null && colorFrom === DEFAULT_IMAGE_EFFECT.color_from;
  result.color_from = effect.kind === "glint" && (effect.color_from == null || legacyGlintColor)
    ? DEFAULT_GLINT.color_from
    : colorFrom;
  result.color_to = result.color_to.toUpperCase();
  result.random_seed = normalizeRandomSeed(result.random_seed);
  return result;
}

export function imageEffectSlots(stored: ImageEffectData | undefined): ImageEffectParams[] {
  return stored ? [stored, ...(stored.additional ?? [])]
    .filter((effect) => effect.kind != null && effect.kind !== "none")
    .slice(0, MAX_IMAGE_EFFECTS)
    .map(normalizeImageEffect) : [];
}

export function storeImageEffectSlots(slots: readonly ImageEffectParams[]): ImageEffectData {
  const [first, ...additional] = slots
    .filter((effect) => effect.kind !== "none")
    .slice(0, MAX_IMAGE_EFFECTS)
    .map(normalizeImageEffect);
  return { ...(first ?? DEFAULT_IMAGE_EFFECT), ...(additional.length > 0 && { additional }) };
}

export function imageEffectSignature(slots: readonly ImageEffectParams[]): string {
  return slots.map((effect) => (Object.keys(DEFAULT_IMAGE_EFFECT) as (keyof ImageEffectParams)[])
    .map((field) => {
      const value = effect[field];
      // The persisted native parameters use f32, except for duration in milliseconds.
      return typeof value === "number" && field !== "duration_ms" && field !== "random_seed" ? Math.fround(value) : value;
    }).join("|")).join(";");
}

export function imageEffectColorComponents(color: string): [number, number, number] {
  const packed = Number.parseInt(color.slice(1), 16);
  return [(packed >> 16) / 255, ((packed >> 8) & 255) / 255, (packed & 255) / 255];
}

export function fittedImageEffectBounds(fit: "fit" | "fill" | "stretch", boxAspect: number, imageAspect: number) {
  if (fit === "stretch") return { width: 1, height: 1 };
  const relativeAspect = imageAspect / boxAspect;
  const constrainWidth = (relativeAspect > 1) === (fit === "fit");
  return constrainWidth ? { width: 1, height: 1 / relativeAspect } : { width: relativeAspect, height: 1 };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
