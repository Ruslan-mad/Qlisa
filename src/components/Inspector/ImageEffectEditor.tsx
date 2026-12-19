import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useLocale } from "../../i18n";
import { DragNumber } from "../common/DragNumber";
import type { ImageEffectGlintShape, ImageEffectKind } from "../../lib/types";
import {
  DEFAULT_GLINT,
  GLINT_SHAPES,
  IMAGE_EFFECT_CATEGORIES,
  IMAGE_EFFECTS,
  imageEffectScalePatch,
  isStaticImageEffect,
  nextImageEffectRandomSeed,
  selectImageEffect,
  supportsImageEffectRandomMotion,
  MAX_IMAGE_EFFECTS,
} from "./imageEffectModel";
import type { ImageEffectEditorState } from "./useImageEffectEditor";
import "./imageEffect.css";

const directionArrows = [
  { value: 0, icon: "→", label: ["Right", "Вправо"] },
  { value: 45, icon: "↘", label: ["Down right", "Вниз и вправо"] },
  { value: 90, icon: "↓", label: ["Down", "Вниз"] },
  { value: 135, icon: "↙", label: ["Down left", "Вниз и влево"] },
  { value: 180, icon: "←", label: ["Left", "Влево"] },
  { value: 225, icon: "↖", label: ["Up left", "Вверх и влево"] },
  { value: 270, icon: "↑", label: ["Up", "Вверх"] },
  { value: 315, icon: "↗", label: ["Up right", "Вверх и вправо"] },
] as const;
const spinArrows = [
  { value: 0, icon: "↻", label: ["Clockwise", "По часовой стрелке"] },
  { value: 180, icon: "↺", label: ["Counterclockwise", "Против часовой стрелки"] },
] as const;
const glintShapes = Object.keys(GLINT_SHAPES) as ImageEffectGlintShape[];

export function ImageEffectEditor({ editor }: { editor: ImageEffectEditorState }) {
  const { locale } = useLocale();
  const lang = locale === "ru" ? 1 : 0;
  const { active, slots, adding, effect, points, placement, preview, commit, rollback } = editor;
  const options = effect.kind === "none" ? null : IMAGE_EFFECTS[effect.kind];
  const directions = options?.direction === "spin" ? spinArrows : directionArrows;
  const direction = options?.direction === "spin"
    ? (Math.cos(effect.direction_deg * Math.PI / 180) < 0 ? 180 : 0)
    : (Math.round(effect.direction_deg / 45) * 45) % 360;
  const pointLetters = lang ? { from: "А", to: "Б", c: "В", d: "Г" } : { from: "A", to: "B", c: "C", d: "D" };
  const path = points.filter((point) => point !== "center");
  const effectLabel = lang ? "Эффект изображения" : "Image effect";
  const repeatEnabled = lang ? "Повторять" : "Repeat";
  const hasMotion = slots.some((slot) => !isStaticImageEffect(slot));
  const canRandomize = supportsImageEffectRandomMotion(effect);
  const randomMotion = canRandomize && effect.random_motion;
  const changeRandomMotion = (patch: { random_motion?: boolean; random_seed?: number }) => {
    commit(patch);
    if (!effect.repeat && editor.playing) editor.restartPreview();
  };
  const onceHint = !effect.repeat && options ? options.staticOnce?.[lang] ?? oneShotHint(effect.kind, lang) : "";
  const directionLabel = lang ? "Направление" : "Direction";
  const resetLabel = lang ? "Двойной щелчок восстанавливает значение по умолчанию" : "Double-click to reset to default";

  return (
    <div className="image-effect-editor">
      {slots.length > 0 && (
        <div className="image-effect-slots" role="group" aria-label={lang ? "Эффекты изображения" : "Image effects"}>
          {slots.map((slot, index) => {
            const name = slot.kind === "none" ? "" : IMAGE_EFFECTS[slot.kind].name[lang];
            const label = `${index + 1}. ${name}`;
            return (
              <button
                key={index} type="button" className="image-effect-slot" aria-pressed={index === active}
                title={label} onClick={() => editor.selectSlot(index)}
              >{label}</button>
            );
          })}
          {adding && <button type="button" className="image-effect-slot" aria-pressed="true" tabIndex={-1}>
            {lang ? "Новый эффект" : "New effect"}
          </button>}
        </div>
      )}
      <label className="image-effect-field">
        <span>{effectLabel}</span>
        <select value={effect.kind} onChange={(event) => editor.choose(event.target.value as ImageEffectKind)}>
          {!options && <option value="none" disabled={adding}>
            {adding ? (lang ? "Выберите эффект" : "Choose an effect") : (lang ? "Нет" : "None")}
          </option>}
          {Object.entries(IMAGE_EFFECT_CATEGORIES).map(([category, name]) => (
            <optgroup key={category} label={name[lang]}>
              {Object.entries(IMAGE_EFFECTS).filter(([, definition]) => definition.category === category).map(([kind, definition]) => (
                <option key={kind} value={kind}>{definition.name[lang]}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {slots.length > 0 && (
        <div className="image-effect-toolbar">
          {hasMotion && <>
            <button type="button" disabled={placement != null} onClick={editor.togglePlaying}>
              {editor.playing ? (lang ? "Пауза" : "Pause") : (lang ? "Продолжить" : "Resume")}
            </button>
            <button type="button" disabled={placement != null} onClick={editor.restartPreview}>
              {lang ? "Сначала" : "Restart"}
            </button>
          </>}
          {!adding && slots.length < MAX_IMAGE_EFFECTS && (
            <button type="button" onClick={editor.addSlot}>{lang ? "+ Эффект" : "+ Effect"}</button>
          )}
          <button type="button" className="image-effect-remove" onClick={editor.removeSlot}>
            {adding ? (lang ? "Отмена" : "Cancel") : (lang ? "Удалить" : "Remove")}
          </button>
        </div>
      )}
      {options && <>
        {canRandomize && (
          <div className="image-effect-toolbar image-effect-timing">
            <label>
              <input type="checkbox" checked={randomMotion} onChange={(event) => {
                const random_motion = event.target.checked;
                if (random_motion && effect.random_seed === 1) {
                  changeRandomMotion({ random_motion, random_seed: nextImageEffectRandomSeed(effect.random_seed) });
                } else {
                  changeRandomMotion({ random_motion });
                }
              }} />
              {lang ? "Случайное движение" : "Random motion"}
            </label>
            {randomMotion && <button type="button" onClick={() => changeRandomMotion({ random_seed: nextImageEffectRandomSeed(effect.random_seed) })}>
              {lang ? "Другой путь" : "New path"}
            </button>}
          </div>
        )}
        <div className="image-effect-toolbar image-effect-timing">
          <label>
            <input type="checkbox" checked={effect.repeat} onChange={(event) => editor.setRepeat(event.target.checked)} />
            {repeatEnabled}
          </label>
          {options.smooth && (effect.kind !== "color_blend" || !effect.repeat) && <label>
            <input type="checkbox" checked={effect.smooth} onChange={(event) => commit({ smooth: event.target.checked })} />
            {lang ? "Сглаживание" : "Smoothing"}
          </label>}
          {!isStaticImageEffect(effect) && <EffectDuration
            key={active}
            label={lang ? "Длительность, с" : "Duration (s)"}
            milliseconds={effect.duration_ms}
            onPreview={(duration_ms) => preview({ duration_ms })}
            onCommit={(duration_ms) => commit({ duration_ms })}
          />}
        </div>
        {onceHint && <span className="image-effect-hint">{onceHint}</span>}
        {options.direction && !randomMotion && (
          <div className="image-effect-directions" role="group" aria-label={directionLabel}>
            <span>{directionLabel}</span>
            <div className="image-effect-arrows">
              {directions.map((choice) => (
                <button
                  key={choice.value}
                  type="button"
                  aria-label={choice.label[lang]}
                  aria-pressed={direction === choice.value}
                  title={choice.label[lang]}
                  onClick={() => commit({ direction_deg: choice.value })}
                >{choice.icon}</button>
              ))}
            </div>
          </div>
        )}
        {options.strength != null && (
          <EffectRange
            label={lang ? "Интенсивность" : "Intensity"}
            value={Math.round(effect.strength * 100)}
            min={0} max={100} unit="%"
            onPreview={(value) => preview({ strength: value / 100 })}
            onReset={() => commit({ strength: options.strength })}
            resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
          />
        )}
        {options.angle != null && (
          <EffectRange
            label={lang ? "Угол" : "Angle"}
            value={effect.angle_deg}
            min={0} max={360} unit="°"
            onPreview={(angle_deg) => preview({ angle_deg })}
            onReset={() => commit({ angle_deg: options.angle })}
            resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
          />
        )}
        {effect.kind === "glint" && <GlintSettings editor={editor} lang={lang} resetLabel={resetLabel} />}
        {options.colors && (
          <div className="image-effect-toolbar image-effect-colors">
            <EffectColor
              label={lang ? "Цвет А" : "Color A"}
              value={effect.color_from}
              onPreview={(color_from) => preview({ color_from })}
              onCommit={(color_from) => commit({ color_from })}
            />
            <EffectColor
              label={lang ? "Цвет Б" : "Color B"}
              value={effect.color_to}
              onPreview={(color_to) => preview({ color_to })}
              onCommit={(color_to) => commit({ color_to })}
            />
          </div>
        )}
        {points.length > 0 && (
          <div className="image-effect-toolbar" role="group" aria-label={lang ? "Точки эффекта" : "Effect points"}>
            {path.length > 0 && <span>{lang ? "Точки" : "Points"}</span>}
            {points.map((point) => {
              const letter = point === "center" ? (lang ? "Центр" : "Center") : pointLetters[point];
              const name = point === "center" ? letter : `${lang ? "Точка" : "Point"} ${letter}`;
              return (
                <button
                  key={point} type="button" aria-label={name} title={name} aria-pressed={placement === point}
                  onClick={() => editor.setPlacement(placement === point ? null : point)}
                >{letter}</button>
              );
            })}
            {placement && <button type="button" onClick={() => editor.setPlacement(null)}>{lang ? "Готово" : "Done"}</button>}
          </div>
        )}
        {path.length > 0 && (
          <div className="image-effect-scales">
            <span>{lang ? "Масштаб точек" : "Point scale"}</span>
            {path.map((point) => {
              const scale = `${point}_scale` as const;
              return (
                <EffectRange
                  key={point}
                  label={pointLetters[point]}
                  inputLabel={`${lang ? "Масштаб" : "Scale"} ${pointLetters[point]}`}
                  value={effect[scale]}
                  min={1} max={5} step={0.05} unit="×"
                  onPreview={(value) => preview(imageEffectScalePatch(effect, point, value))}
                  onReset={() => commit(imageEffectScalePatch(effect, point, selectImageEffect(effect.kind)[scale]))}
                  resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
                />
              );
            })}
          </div>
        )}
      </>}
    </div>
  );
}

function GlintSettings({ editor, lang, resetLabel }: {
  editor: ImageEffectEditorState;
  lang: 0 | 1;
  resetLabel: string;
}) {
  const { effect, preview, commit, rollback } = editor;
  const shapeLabel = lang ? "Форма блика" : "Glint shape";
  return <>
    <div className="image-effect-toolbar" role="group" aria-label={shapeLabel}>
      <span>{lang ? "Форма" : "Shape"}</span>
      {glintShapes.map((shape) => (
        <button
          key={shape}
          type="button"
          aria-pressed={effect.glint_shape === shape}
          onClick={() => commit({ glint_shape: shape })}
        >{GLINT_SHAPES[shape].name[lang]}</button>
      ))}
    </div>
    <div className="image-effect-toolbar image-effect-colors">
      <EffectColor
        label={lang ? "Цвет блика" : "Glint color"}
        value={effect.color_from}
        onPreview={(color_from) => preview({ color_from })}
        onCommit={(color_from) => commit({ color_from })}
      />
    </div>
    <EffectRange
      label={lang ? "Размер" : "Size"}
      inputLabel={lang ? "Размер блика" : "Glint size"}
      value={Math.round(effect.glint_size * 100)}
      min={2} max={100} unit="%"
      onPreview={(value) => preview({ glint_size: value / 100 })}
      onReset={() => commit({ glint_size: DEFAULT_GLINT.glint_size })}
      resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
    />
    <EffectRange
      label={lang ? "Размытие" : "Blur"}
      inputLabel={lang ? "Размытие краёв блика" : "Glint edge blur"}
      value={Math.round(effect.glint_blur * 100)}
      min={0} max={100} unit="%"
      onPreview={(value) => preview({ glint_blur: value / 100 })}
      onReset={() => commit({ glint_blur: DEFAULT_GLINT.glint_blur })}
      resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
    />
    {effect.glint_shape !== "circle" && <>
      <EffectRange
        label={lang ? "Поворот формы" : "Shape angle"}
        value={Math.round(effect.glint_angle_deg)}
        min={0} max={360} unit="°"
        onPreview={(glint_angle_deg) => preview({ glint_angle_deg })}
        onReset={() => commit({ glint_angle_deg: DEFAULT_GLINT.glint_angle_deg })}
        resetLabel={resetLabel} onCommit={commit} onCancel={rollback}
      />
      <span className="image-effect-hint">
        {lang ? "Угол отсчитывается от направления движения блика." : "The angle is relative to the glint’s travel direction."}
      </span>
    </>}
  </>;
}

function oneShotHint(kind: ImageEffectKind, lang: 0 | 1): string {
  if (kind === "route") return lang ? "Останавливается в точке Г." : "Stops at point D.";
  if (kind === "color_blend") return lang ? "Останавливается на цвете Б." : "Holds color B.";
  if (kind === "focus_breathe") return lang ? "Сохраняет полное размытие в конце." : "Holds the full blur at the end.";
  return lang ? "Один цикл. Последний кадр остаётся на выходе." : "Plays once and holds the last frame.";
}

function EffectColor({ label, value, onPreview, onCommit }: {
  label: string;
  value: string;
  onPreview: (color: string) => void;
  onCommit: (color: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const commit = () => commitRef.current(input.value.toUpperCase());
    input.addEventListener("change", commit);
    return () => input.removeEventListener("change", commit);
  }, []);

  return (
    <label>
      {label}
      <input
        ref={inputRef} type="color" value={value.toLowerCase()}
        onInput={(event) => onPreview(event.currentTarget.value.toUpperCase())}
        onChange={() => {}}
      />
    </label>
  );
}

function EffectRange({
  label, inputLabel, value, min, max, step = 1, unit, onPreview, onCommit, onCancel, onReset, resetLabel,
}: {
  label: string;
  inputLabel?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit: string;
  onPreview: (value: number) => void;
  onCommit: () => void;
  onCancel: () => void;
  onReset: () => void;
  resetLabel: string;
}) {
  const finishKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key.startsWith("Arrow") || ["Home", "End", "PageUp", "PageDown", "Enter"].includes(event.key)) onCommit();
    if (event.key === "Escape") onCancel();
  };
  return (
    <label className="image-effect-range">
      <span>{label}</span>
      <input
        type="range" min={min} max={max} step={step} value={value}
        aria-label={inputLabel} aria-valuetext={`${value}${unit}`}
        onChange={(event) => onPreview(Number(event.target.value))}
        onPointerUp={() => onCommit()} onPointerCancel={onCancel} onKeyUp={finishKey} onBlur={() => onCommit()}
      />
      <output title={resetLabel} onClick={(event) => event.preventDefault()} onDoubleClick={onReset}>
        {value}{unit}
      </output>
    </label>
  );
}

function EffectDuration({ label, milliseconds, onPreview, onCommit }: {
  label: string;
  milliseconds: number;
  onPreview: (milliseconds: number) => void;
  onCommit: (milliseconds: number) => void;
}) {
  const seconds = String(milliseconds / 1_000);
  const [value, setValue] = useState(seconds);
  const typing = useRef(false);
  useEffect(() => {
    if (!typing.current) setValue(seconds);
  }, [seconds]);

  const parse = (input: string) => {
    const number = Number(input.replace(",", "."));
    return input.trim() && Number.isFinite(number) ? Math.round(number * 1_000) : null;
  };

  return (
    <label className="image-effect-duration">
      {label}
      <DragNumber
        value={value} min={0.25} max={3600} step={0.5}
        onChange={(event) => {
          typing.current = true;
          setValue(event.target.value);
          const next = parse(event.target.value);
          if (next != null && next >= 250 && next <= 3_600_000) onPreview(next);
        }}
        onBlur={(event) => {
          const next = Math.min(3_600_000, Math.max(250, parse(event.target.value) ?? milliseconds));
          typing.current = false;
          setValue(String(next / 1_000));
          onCommit(next);
        }}
      />
    </label>
  );
}
