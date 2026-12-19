import { describe, expect, it } from "vitest";
import { DEFAULT_DISPLAY_PREFS, DEFAULT_GENERAL_PREFS } from "../types";

describe("built-in general preferences", () => {
  it("enables auto-renumbering and uses the configured cue color defaults", () => {
    expect(DEFAULT_GENERAL_PREFS.auto_renumber_on_reorder).toBe(true);
    expect(DEFAULT_GENERAL_PREFS.default_cue_colors).toEqual({
      fade: "orange",
      group: "yellow",
      memo: "black",
      number: "yellow",
      pause: "red",
      resume: "green",
      start: "green",
      stop: "red",
    });
    expect(DEFAULT_GENERAL_PREFS.default_cue_colors.text).toBeUndefined();
    expect(DEFAULT_GENERAL_PREFS.default_black_bars).toEqual({
      video: true,
      photos: true,
      png: false,
      webp: false,
      gif: false,
      svg: false,
    });
    expect(DEFAULT_DISPLAY_PREFS.cue_color_style).toBe("full_row");
    expect(DEFAULT_DISPLAY_PREFS.theme).toBe("stage");
  });
});

describe("built-in display preferences", () => {
  it("uses a one-pixel white selection outline with amber end caps off", () => {
    expect(DEFAULT_DISPLAY_PREFS.cue_selection_highlight).toEqual({
      border_color: "#ffffff",
      border_width_px: 1,
      ends_enabled: false,
      ends_color: "#ffbd47",
    });
  });
});
