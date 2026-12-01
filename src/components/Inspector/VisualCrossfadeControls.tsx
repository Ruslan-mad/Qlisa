import { DragNumber } from "../common/DragNumber";
import { useLocale } from "../../i18n";
import { Grid2, MiniField, Section, inputStyle } from "./Field";

/** Editing surface for optional visual transition durations, in milliseconds. */
export function VisualCrossfadeControls({
  fadeInMs,
  fadeOutMs,
  onChange,
}: {
  fadeInMs: number | null;
  fadeOutMs: number | null;
  onChange: (patch: Partial<{ crossfade_in_ms: number | null; crossfade_out_ms: number | null }>) => void;
}) {
  const { locale } = useLocale();
  const isRu = locale === "ru";
  const update = (key: "crossfade_in_ms" | "crossfade_out_ms", raw: string) => {
    if (raw.trim() !== "" && !Number.isFinite(Number(raw))) return;
    const parsed = Number(raw);
    const value = Math.round(Math.min(60, Math.max(0, parsed)) * 1000) || null;
    const current = key === "crossfade_in_ms" ? fadeInMs : fadeOutMs;
    if (value !== current) onChange({ [key]: value });
  };

  return (
    <Section
      title={isRu ? "Визуальный кроссфейд" : "Visual crossfade"}
      hint={isRu
        ? "При запуске кью на том же слое и на тех же выходах длительность перехода задаёт его «Вход». Если вход выключен, новый кью появляется сразу, а предыдущий уходит за время «Выхода»."
        : "When a cue starts on the same layer and outputs, its In time sets the transition duration. If In is off, the new cue appears immediately and the previous cue fades for its Out time."}
    >
      <Grid2>
        <MiniField label={isRu ? "Кроссфейд входа (с)" : "Crossfade In (s)"}>
          <DragNumber
            key={`crossfade-in-${fadeInMs ?? "none"}`}
            style={inputStyle}
            step="0.1"
            min="0"
            max="60"
            defaultValue={fadeInMs != null ? (fadeInMs / 1000).toFixed(2) : ""}
            placeholder={isRu ? "Выкл." : "Off"}
            onBlur={(e) => update("crossfade_in_ms", e.target.value)}
          />
        </MiniField>
        <MiniField label={isRu ? "Кроссфейд выхода (с)" : "Crossfade Out (s)"}>
          <DragNumber
            key={`crossfade-out-${fadeOutMs ?? "none"}`}
            style={inputStyle}
            step="0.1"
            min="0"
            max="60"
            defaultValue={fadeOutMs != null ? (fadeOutMs / 1000).toFixed(2) : ""}
            placeholder={isRu ? "Выкл." : "Off"}
            onBlur={(e) => update("crossfade_out_ms", e.target.value)}
          />
        </MiniField>
      </Grid2>
    </Section>
  );
}
