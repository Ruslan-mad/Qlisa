import { useState } from "react";
import { useLocale } from "../../i18n";
import { Select } from "../common/Select";
import { Grid2, MiniField, inputStyle } from "./Field";
import {
  LOOP_MAX_TOTAL_PLAYS,
  LOOP_MIN_TOTAL_PLAYS,
  LOOP_MODE_DEFAULT_COUNTS,
  loopCountFromTotalPlays,
  loopEditorState,
  type LoopMode,
} from "./loopModel";

export function LoopEditor({
  loopCounts,
  disabled,
  onChange,
}: {
  loopCounts: readonly number[];
  disabled?: boolean;
  onChange: (count: number) => void;
}) {
  const { t } = useLocale();
  const { mode, totalPlays } = loopEditorState(loopCounts);
  const mixedLabel = t("multiCueInspector.mixed");
  const modeLabel = t("inspector.loop");

  return (
    <div role="group" aria-label={modeLabel}>
      <Grid2>
        <MiniField label={modeLabel}>
          <Select
            value={mode}
            disabled={disabled}
            style={inputStyle}
            onChange={({ target }) => {
              const nextMode = target.value as LoopMode;
              if (nextMode !== mode) onChange(LOOP_MODE_DEFAULT_COUNTS[nextMode]);
            }}
          >
            {mode === "mixed" && <option value="mixed" disabled>{mixedLabel}</option>}
            <option value="off">{t("inspector.loopOff")}</option>
            <option value="infinite">{t("inspector.loopInfinite")}</option>
            <option value="finite">{t("inspector.loopFinite")}</option>
          </Select>
        </MiniField>
        {mode === "finite" && (
          <TotalPlaysInput
            key={loopCounts.join(",")}
            totalPlays={totalPlays}
            label={t("inspector.totalPlays")}
            mixedLabel={mixedLabel}
            disabled={disabled}
            onChange={onChange}
          />
        )}
      </Grid2>
    </div>
  );
}

function TotalPlaysInput({
  totalPlays,
  label,
  mixedLabel,
  disabled,
  onChange,
}: {
  totalPlays: number | null;
  label: string;
  mixedLabel: string;
  disabled?: boolean;
  onChange: (count: number) => void;
}) {
  const source = totalPlays?.toString() ?? "";
  const [draft, setDraft] = useState(source);

  return (
    <MiniField label={label}>
      <input
        aria-label={label}
        type="number"
        style={inputStyle}
        value={draft}
        min={LOOP_MIN_TOTAL_PLAYS}
        max={LOOP_MAX_TOTAL_PLAYS}
        step={1}
        placeholder={totalPlays === null ? mixedLabel : undefined}
        disabled={disabled}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
        onBlur={() => {
          setDraft(source);
          if (disabled || draft === "" || draft === source || !Number.isFinite(Number(draft))) return;
          const count = loopCountFromTotalPlays(Number(draft));
          if (count + 1 !== totalPlays) onChange(count);
        }}
      />
    </MiniField>
  );
}
