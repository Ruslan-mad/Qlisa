import { DEFAULT_DISPLAY_PREFS, type CueSelectionHighlight } from "../../lib/types";

export function CueSelectionOutline({
  settings = DEFAULT_DISPLAY_PREFS.cue_selection_highlight,
  followHorizontalScroll = false,
}: {
  settings?: CueSelectionHighlight;
  followHorizontalScroll?: boolean;
}) {
  const { border_color, border_width_px, ends_enabled, ends_color } = settings;
  const border = `inset 0 0 0 ${border_width_px}px ${border_color}`;
  const boxShadow = ends_enabled ? `inset 7px 0 ${ends_color}, inset -7px 0 ${ends_color}, ${border}` : border;

  return (
    <div
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        zIndex: 4,
      }}
    >
      <div
        style={{
          position: followHorizontalScroll ? "sticky" : undefined,
          left: followHorizontalScroll ? 0 : undefined,
          // Use the scrollport width while keeping the outline inside the row.
          width: followHorizontalScroll ? "min(100%, var(--cue-list-scrollport-width, 100%))" : undefined,
          height: "100%",
          boxShadow,
          filter: "var(--wc-cue-selection-contrast, none)",
        }}
      />
    </div>
  );
}
