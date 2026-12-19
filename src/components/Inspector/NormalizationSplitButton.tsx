import { useLocale } from "../../i18n";
import { useNormalizationQueue } from "../../stores/normalizationQueue";
import type { NormalizationCue } from "./normalizationModel";
import { quickNormalizationStatus, toggleCueNormalization } from "./normalizationQueueRunner";

const statusKeys = {
  on: "normalization.quickOn",
  off: "normalization.quickOff",
  partial: "normalization.quickPartial",
  pending: "normalization.quickPending",
} as const;

export function NormalizationSplitButton({
  cues, onChanged, onOpenSettings, disabled = false,
}: {
  cues: readonly NormalizationCue[];
  onChanged: () => void | Promise<void>;
  onOpenSettings: () => void;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const status = useNormalizationQueue((state) => quickNormalizationStatus(cues, state.jobs));
  const pending = status === "pending";
  const base: React.CSSProperties = { minHeight: 32, background: "var(--wc-bg-app)", border: "1px solid var(--wc-border-strong)", color: "var(--wc-text-secondary)", cursor: "pointer", fontSize: 12, padding: "6px 8px" };
  return <div style={{ display: "flex", width: "100%" }}>
    <button
      type="button"
      disabled={disabled || pending}
      aria-busy={pending}
      aria-pressed={pending ? undefined : status === "partial" ? "mixed" : status === "on"}
      title={t(status === "on" ? "normalization.quickDisableHint" : pending ? "normalization.quickPending" : "normalization.quickEnableHint")}
      onClick={() => toggleCueNormalization(cues, onChanged)}
      className="normalization-action"
      style={{ ...base, flex: 1, borderRadius: "4px 0 0 4px" }}
    >{t(statusKeys[status])}</button>
    <button type="button" disabled={disabled} title={t("normalization.open")} aria-label={t("normalization.open")} onClick={onOpenSettings} className="normalization-action" style={{ ...base, width: 34, flex: "0 0 34px", borderRadius: "0 4px 4px 0", borderLeft: 0 }}>▾</button>
  </div>;
}
