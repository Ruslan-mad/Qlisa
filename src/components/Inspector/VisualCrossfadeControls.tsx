import { useRef } from "react";
import type { ValueState, VisualCrossfadePatch } from "./multiCueModel";
import { DragNumber } from "../common/DragNumber";
import { useLocale } from "../../i18n";
import { Grid2, MiniField, Section, inputStyle } from "./Field";

/** Editing surface for optional visual transition durations, in milliseconds. */
export function VisualCrossfadeControls({
  fadeInMs,
  fadeOutMs,
  disabled = false,
  mixedLabel,
  onChange,
}: {
  fadeInMs: ValueState<number | null>;
  fadeOutMs: ValueState<number | null>;
  disabled?: boolean;
  mixedLabel?: string;
  onChange: (patch: VisualCrossfadePatch) => void;
}) {
  const { locale } = useLocale();
  const isRu = locale === "ru";
  const offLabel = isRu ? "Выкл." : "Off";

  return (
    <Section
      title={isRu ? "Визуальный кроссфейд" : "Visual crossfade"}
      hint={isRu
        ? "Для перехода на том же слое и выходах задайте «Выход» текущего кью. Auto-Follow и обычный плейлист запускают следующий кью заранее, если между кью нет заданной паузы. Длительность задаёт «Вход» следующего кью или «Выход» текущего."
        : "Set Out on the current cue to crossfade on matching layers and outputs. Auto-Follow and regular playlists start the next cue early when there are no waits between cues. The transition uses the next cue’s In time or the current cue’s Out time."}
    >
      <Grid2>
        <MiniField label={isRu ? "Кроссфейд входа (с)" : "Crossfade In (s)"}>
          <CrossfadeDurationInput state={fadeInMs} disabled={disabled} offLabel={offLabel} mixedLabel={mixedLabel} onCommit={(crossfade_in_ms) => onChange({ crossfade_in_ms })} />
        </MiniField>
        <MiniField label={isRu ? "Кроссфейд выхода (с)" : "Crossfade Out (s)"}>
          <CrossfadeDurationInput state={fadeOutMs} disabled={disabled} offLabel={offLabel} mixedLabel={mixedLabel} onCommit={(crossfade_out_ms) => onChange({ crossfade_out_ms })} />
        </MiniField>
      </Grid2>
    </Section>
  );
}

function CrossfadeDurationInput({
  state,
  disabled,
  offLabel,
  mixedLabel,
  onCommit,
}: {
  state: ValueState<number | null>;
  disabled: boolean;
  offLabel: string;
  mixedLabel?: string;
  onCommit: (milliseconds: number | null) => void;
}) {
  const value = state.kind === "uniform" ? state.value : null;
  const edited = useRef(false);
  return (
    <DragNumber
      key={`${state.kind}-${value ?? "off"}`}
      style={inputStyle}
      step="0.1"
      min="0"
      max="60"
      disabled={disabled}
      defaultValue={value != null ? String(value / 1000) : ""}
      placeholder={state.kind === "mixed" ? mixedLabel : offLabel}
      onChange={() => { edited.current = true; }}
      onBlur={(event) => {
        if (!edited.current) return;
        edited.current = false;
        const seconds = Number(event.target.value);
        if (!Number.isFinite(seconds)) return;
        const milliseconds = Math.round(Math.min(60, Math.max(0, seconds)) * 1000) || null;
        if (state.kind !== "uniform" || milliseconds !== value) onCommit(milliseconds);
      }}
    />
  );
}
