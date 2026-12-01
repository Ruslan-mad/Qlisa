import { Section, SliderRow, ToggleRow } from "./Field";
import { useLocale } from "../../i18n";
import type { ColorCorrectionStyle } from "../../lib/types";

export type ColorCorrectionChannels = Omit<ColorCorrectionStyle, "enabled">;
type CorrectionChannel = keyof ColorCorrectionChannels;

const CONTROL_ROWS: { key: CorrectionChannel; en: string; ru: string }[] = [
  { key: "brightness", en: "Brightness", ru: "Яркость" },
  { key: "shadows", en: "Shadows", ru: "Тени" },
  { key: "midtones", en: "Midtones", ru: "Средние тона" },
  { key: "highlights", en: "Highlights", ru: "Света" },
  { key: "contrast", en: "Contrast", ru: "Контраст" },
  { key: "saturation", en: "Saturation", ru: "Насыщенность" },
];

/** Reusable, neutral-by-default controls. Rendering stays in the output compositor. */
export function ColorCorrectionControls({
  enabled,
  value,
  disabled = false,
  mixedLabel,
  commitOnRelease = false,
  onEnabledChange,
  onChange,
  onReset,
}: {
  enabled: boolean | null;
  value: { [K in CorrectionChannel]: number | null };
  disabled?: boolean;
  mixedLabel?: string;
  commitOnRelease?: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onChange: (patch: Partial<ColorCorrectionChannels>) => void;
  onReset: () => void;
}) {
  const { locale } = useLocale();
  const isRu = locale === "ru";
  return (
    <Section
      title={isRu ? "Цветокоррекция" : "Color correction"}
      hint={isRu ? "Обрабатывается только изображение этого слоя. Исходный файл не меняется." : "Only this layer is adjusted. The source file stays unchanged."}
    >
      <ToggleRow
        label={isRu ? "Включить цветокоррекцию" : "Enable color correction"}
        checked={enabled}
        disabled={disabled}
        mixedLabel={mixedLabel}
        onToggle={onEnabledChange}
      />
      {enabled !== false && <>
        {CONTROL_ROWS.map(({ key, en, ru }) => (
          <SliderRow
            key={key}
            label={isRu ? ru : en}
            value={value[key]}
            mixedLabel={mixedLabel}
            commitOnRelease={commitOnRelease}
            min={-100}
            max={100}
            step={1}
            centered={{ value: 0, snapTolerance: 0, detent: true }}
            resetValue={0}
            format={(v) => `${v > 0 ? "+" : ""}${Math.round(v)}%`}
            disabled={disabled}
            onChange={(v) => onChange({ [key]: v })}
          />
        ))}
        <button
          type="button"
          disabled={disabled}
          onClick={onReset}
          style={{ margin: "0 0 6px 23px", padding: "4px 10px", borderRadius: 4, border: "1px solid var(--wc-border-strong)", background: "var(--wc-bg-surface)", color: "var(--wc-text)", fontSize: 12, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1 }}
        >
          {isRu ? "Сбросить" : "Reset"}
        </button>
      </>}
    </Section>
  );
}
