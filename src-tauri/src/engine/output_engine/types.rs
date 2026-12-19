//! Data types shared across the output_engine module.

use std::collections::HashSet;
use std::ffi::c_void;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::cue::types::PresentationVideoLayout;
use super::color_correction::ColorCorrection;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Type aliases
// ---------------------------------------------------------------------------

/// Unique identifier for one playing output instance (video or image).
pub type VoiceId = Uuid;
/// Unique identifier for one output surface.
pub type SurfaceId = Uuid;

// ---------------------------------------------------------------------------
// Thread-safety wrapper for the raw mpv context pointer
// ---------------------------------------------------------------------------

pub(crate) struct MpvCtx(pub *mut c_void);
unsafe impl Send for MpvCtx {}
unsafe impl Sync for MpvCtx {}

// ---------------------------------------------------------------------------
// Screen info
// ---------------------------------------------------------------------------

/// Information about a connected monitor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenInfo {
    pub index: u32,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub is_primary: bool,
}

// ---------------------------------------------------------------------------
// Visual geometry
// ---------------------------------------------------------------------------

/// How the source frame is mapped onto the output surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FitMode {
    /// Letterbox: keep aspect ratio, whole frame visible (mpv default).
    #[default]
    Fit,
    /// Cover the surface, cropping the overflow (`keepaspect` + `panscan=1`).
    Fill,
    /// Ignore aspect ratio and fill the surface exactly (`keepaspect=no`).
    Stretch,
}

fn geometry_default_scale() -> f64 {
    1.0
}

/// Per-cue visual geometry for Video and Image cues, applied to the output
/// surface via mpv display properties and a post-layout compositor clip mask.
/// Geometry updates apply live when the cue is currently on screen.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct VideoGeometry {
    #[serde(default)]
    pub fit_mode: FitMode,
    /// Horizontal offset as a fraction of the scaled video width (−1 .. 1).
    #[serde(default)]
    pub pan_x: f64,
    /// Vertical offset as a fraction of the scaled video height (−1 .. 1).
    #[serde(default)]
    pub pan_y: f64,
    /// Linear scale factor (1.0 = 100 %).  mpv `video-zoom` is `log2(scale)`.
    #[serde(default = "geometry_default_scale")]
    pub scale: f64,
    /// Clockwise rotation in degrees (0–360; 360 is preserved as an authored neutral value).
    #[serde(default)]
    pub rotation: u32,
    /// Clip per edge as a fraction of the full source size (0 .. 1).
    /// The compositor applies this after the full source has been laid out,
    /// so the remaining pixels keep their original positions.
    #[serde(default)]
    pub crop_left: f64,
    #[serde(default)]
    pub crop_right: f64,
    #[serde(default)]
    pub crop_top: f64,
    #[serde(default)]
    pub crop_bottom: f64,
}

impl Default for VideoGeometry {
    fn default() -> Self {
        Self {
            fit_mode: FitMode::Fit,
            pan_x: 0.0,
            pan_y: 0.0,
            scale: 1.0,
            rotation: 0,
            crop_left: 0.0,
            crop_right: 0.0,
            crop_top: 0.0,
            crop_bottom: 0.0,
        }
    }
}

impl VideoGeometry {
    /// `true` when every field is at its neutral value (engine defaults).
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    /// `true` when at least one crop edge is set.
    pub fn has_crop(&self) -> bool {
        self.crop_left > 0.0
            || self.crop_right > 0.0
            || self.crop_top > 0.0
            || self.crop_bottom > 0.0
    }

    /// mpv `video-zoom` value (log2 of the linear scale factor).
    pub fn mpv_video_zoom(&self) -> f64 {
        self.scale.max(0.01).log2()
    }

    /// mpv `keepaspect` / `panscan` property values for the fit mode.
    pub fn fit_props(&self) -> (&'static str, &'static str) {
        match self.fit_mode {
            FitMode::Fit => ("yes", "0"),
            FitMode::Fill => ("yes", "1"),
            FitMode::Stretch => ("no", "0"),
        }
    }

    /// Normalized source-coordinate bounds `(left, top, right, bottom)`.
    /// Opposite edges are independent: equal or crossed bounds describe an
    /// empty clip instead of being normalized into a smaller crop.
    pub fn source_crop_bounds(&self) -> Option<(f64, f64, f64, f64)> {
        if !self.has_crop() {
            return None;
        }
        let clamp = |v: f64| {
            if v.is_finite() {
                v.clamp(0.0, 1.0)
            } else {
                0.0
            }
        };
        let (l, r) = (clamp(self.crop_left), clamp(self.crop_right));
        let (t, b) = (clamp(self.crop_top), clamp(self.crop_bottom));
        Some((l, t, 1.0 - r, 1.0 - b))
    }
}

// ---------------------------------------------------------------------------
// LayerStyle — compositing properties of one visual cue
// ---------------------------------------------------------------------------

fn layer_default_opacity() -> f64 {
    1.0
}

/// How a visual cue sits in the layer compositor (QLab model): its stacking
/// order, base opacity and blend mode.  Fade in/out and Fade Cues animate a
/// separate runtime multiplier on top of `opacity`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LayerStyle {
    /// Stacking order, 1–1000 (higher = closer to the viewer).
    /// `None` = automatic: newest content stacks on top.
    #[serde(default)]
    pub layer: Option<u32>,
    /// Base opacity of the cue, 0.0–1.0 (default 1.0).
    #[serde(default = "layer_default_opacity")]
    pub opacity: f64,
    /// How the cue's pixels combine with the layers below.
    #[serde(default)]
    pub blend_mode: super::blend::BlendMode,
    /// Whether mpv fills areas outside the image with opaque black.
    /// Cue deserializers supply a type-specific default when this is absent.
    #[serde(default)]
    pub black_bars: bool,
    /// Optional per-layer color transform. Absent and disabled are neutral.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_correction: Option<ColorCorrection>,
}

/// Runtime-only ordering context for one visual start. A Number supplies a
/// stable `group_order`; each visual child receives its own `child_order`.
/// Standalone visuals use the same value for both fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LayerOrder {
    pub group_order: u64,
    pub child_order: u64,
}

/// Per-output compositor key. Authored absolute bands remain globally
/// dominant; within one band, Number visuals sort by the Number GO order,
/// then by their actual start order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct LayerOrderKey {
    pub band: u32,
    pub group_order: u64,
    pub child_order: u64,
}

impl Default for LayerStyle {
    fn default() -> Self {
        Self {
            layer: None,
            opacity: 1.0,
            blend_mode: super::blend::BlendMode::Normal,
            black_bars: false,
            color_correction: None,
        }
    }
}

impl LayerStyle {
    /// `true` when every field is at its default.
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }
}

// ---------------------------------------------------------------------------
// OutputTransform — global projector alignment
// ---------------------------------------------------------------------------

fn transform_default_scale() -> f64 {
    1.0
}

/// Venue-level output transform applied to **everything** on the output
/// window (all Video/Image cues and test patterns), on top of each cue's own
/// [`VideoGeometry`].  Lets the operator re-frame a projector inside its
/// screen: shift / shrink / finely rotate the whole picture, plus a full
/// four-corner pin (perspective warp) for keystone-style correction.
///
/// The whole transform (including fractional rotation and the corner pin) is
/// a dedicated warp render pass in `render.rs`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct OutputTransform {
    /// Horizontal offset as a fraction of the output width (−1 .. 1).
    #[serde(default)]
    pub pan_x: f64,
    /// Vertical offset as a fraction of the output height (−1 .. 1).
    #[serde(default)]
    pub pan_y: f64,
    /// Linear scale factor (1.0 = 100 %).
    #[serde(default = "transform_default_scale")]
    pub scale: f64,
    /// Clockwise rotation in degrees.  Fractional values are honoured on the
    /// GL path (e.g. 0.4° to square up a slightly tilted projector).
    #[serde(default)]
    pub rotation: f64,
    /// Per-corner offsets in fractions of the output size, storage order
    /// **TL, TR, BL, BR** (reading order, matching the editor UI); positive =
    /// right / down.  Applied after scale/rotation/pan.
    #[serde(default)]
    pub corners: [[f64; 2]; 4],
}

impl Default for OutputTransform {
    fn default() -> Self {
        Self {
            pan_x: 0.0,
            pan_y: 0.0,
            scale: 1.0,
            rotation: 0.0,
            corners: [[0.0; 2]; 4],
        }
    }
}

impl OutputTransform {
    /// `true` when the transform is the identity (engine defaults).
    pub fn is_identity(&self) -> bool {
        *self == Self::default()
    }
}

/// The final mpv display properties after composing a cue's [`VideoGeometry`]
/// with the global [`OutputTransform`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct EffectiveDisplayProps {
    /// mpv `video-zoom` (log2 of the combined linear scale).
    pub zoom_log2: f64,
    pub pan_x: f64,
    pub pan_y: f64,
    /// mpv `video-rotate` (0–359).
    pub rotation: u32,
}

/// Compose a cue's geometry with an output transform into mpv properties.
/// The engine calls this with the identity transform (the global transform
/// is a warp render pass instead); the composition math is kept unit-tested.
///
/// Scales multiply (mpv `video-zoom` is log2, so the logs add), pans add
/// (both are fractions of the scaled video size), rotations add mod 360.
/// Fit mode and crop stay cue-only — the transform re-frames the *output*,
/// it does not re-crop the source.
pub(crate) fn compose_display_props(
    cue: &VideoGeometry,
    transform: &OutputTransform,
) -> EffectiveDisplayProps {
    let rotation = ((cue.rotation % 360) as f64 + transform.rotation).rem_euclid(360.0);
    EffectiveDisplayProps {
        zoom_log2: cue.mpv_video_zoom() + transform.scale.max(0.01).log2(),
        pan_x: cue.pan_x + transform.pan_x,
        pan_y: cue.pan_y + transform.pan_y,
        rotation: (rotation.round() as u32) % 360,
    }
}

// ---------------------------------------------------------------------------
// TestPattern — projector calibration sources
// ---------------------------------------------------------------------------

/// Built-in calibration patterns rendered by libavfilter (`av://lavfi:`),
/// sized to the target screen.  `CustomImage` shows an operator-supplied
/// file (e.g. a colorimetry reference chart).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "path")]
pub enum TestPattern {
    /// Alignment grid: fine cells + centre cross + frame border.
    Grid,
    /// SMPTE HD colour bars.
    SmpteBars,
    /// RGB test chart.
    RgbTest,
    /// FFmpeg `testsrc2` — fine detail, useful for focus.
    TestCard,
    /// Full white (light output / uniformity).
    White,
    /// 50 % grey.
    Gray,
    /// Full black (black-level / ambient light).
    Black,
    /// Operator-supplied image file.
    CustomImage(String),
}

impl TestPattern {
    /// The mpv URL that renders this pattern at `width`×`height`.
    pub fn mpv_url(&self, width: u32, height: u32) -> String {
        let w = width.max(2);
        let h = height.max(2);
        match self {
            Self::Grid => format!(
                "av://lavfi:color=c=black:s={w}x{h}:r=1,\
                 drawgrid=w=iw/16:h=ih/9:t=1:c=white@0.5,\
                 drawgrid=w=iw/2:h=ih/2:t=3:c=white@0.9,\
                 drawbox=x=0:y=0:w=iw:h=ih:t=6:c=white@0.9"
            ),
            Self::SmpteBars => format!("av://lavfi:smptehdbars=s={w}x{h}:r=1"),
            Self::RgbTest => format!("av://lavfi:rgbtestsrc=s={w}x{h}:r=1"),
            Self::TestCard => format!("av://lavfi:testsrc2=s={w}x{h}:r=1"),
            Self::White => format!("av://lavfi:color=c=white:s={w}x{h}:r=1"),
            Self::Gray => format!("av://lavfi:color=c=gray:s={w}x{h}:r=1"),
            Self::Black => format!("av://lavfi:color=c=black:s={w}x{h}:r=1"),
            Self::CustomImage(path) => path.replace('\\', "/"),
        }
    }

    /// `true` for the file-based pattern (loaded like an image, not lavfi).
    pub fn is_file(&self) -> bool {
        matches!(self, Self::CustomImage(_))
    }
}

// ---------------------------------------------------------------------------
// ContentRequest
// ---------------------------------------------------------------------------

/// Everything [`super::OutputEngine::show_content`] needs to display one piece
/// of content (video or image) on the output window.
pub struct ContentRequest<'a> {
    /// Absent for sources that cannot participate in automatic transitions.
    pub crossfade: Option<VisualCrossfade>,
    pub automatic_crossfade: Option<AutomaticVisualCrossfade>,
    pub file_path: &'a Path,
    pub is_image: bool,
    pub image_effect: Option<super::ImageEffect>,
    /// mpv playback speed multiplier. Always applied per load to prevent a
    /// pooled slot from inheriting the previous cue's speed.
    pub playback_rate: f64,
    /// Visual fade-from-black duration when the first frame is revealed.
    pub fade_in_ms: u32,
    /// Extra loop repetitions (0 = play once, `u32::MAX` = infinite).
    pub loop_count: u32,
    /// Action-time position to apply before the first frame is revealed.
    pub initial_seek_action_ms: Option<u64>,
    pub start_ms: Option<u64>,
    pub end_ms: Option<u64>,
    /// Screen to go fullscreen on.  `None` = floating window.
    pub screen_index: Option<u32>,
    /// Stable named destination. `None` resolves to display.default_output_id.
    /// Kept alongside screen_index for backwards-compatible callers.
    pub output_id: Option<&'a str>,
    /// The AudioEngine voice carrying this video's audio track, if any.
    pub audio_voice_id: Option<VoiceId>,
    /// Image cues: how long the image stays before auto-completing
    /// (`None` = hold until stopped).
    pub display_duration_ms: Option<u64>,
    /// Video cues: freeze on the last frame at natural EOF instead of
    /// cutting to black (mpv `keep-open`).
    pub hold_last_frame: bool,
    /// Per-cue visual geometry (fit / pan / scale / rotate / crop).
    pub geometry: VideoGeometry,
    /// Optional slide-relative frame for imported presentation video.
    pub presentation_video_layout: Option<PresentationVideoLayout>,
    /// Camera / network feeds: apply low-latency demuxer options (no cache,
    /// minimal analyzeduration) instead of the file-playback defaults.
    pub live_source: bool,
    /// Compositing properties (stacking order, base opacity, blend mode).
    pub layer_style: LayerStyle,
    /// Runtime-only Number ordering anchor. The output engine assigns one
    /// child order synchronously before loading the media.
    pub layer_group_order: Option<u64>,
    /// Resolved runtime child order. Set internally so multi-output fan-out
    /// uses the same ordering tuple on every destination.
    pub layer_child_order: Option<u64>,
    /// QLab-style slice segments as `(start_s, end_s, play_count)`;
    /// `u32::MAX` = vamp.  Empty = plain playback.  When present,
    /// `loop_count` is ignored (the segments own the looping via ab-loop).
    pub slices: Vec<(f64, f64, u32)>,
    /// Preload only (Load Cue): open the file and decode its first frame, but
    /// **do not put anything on screen**. The slot stays at zero opacity and
    /// paused until `start_preloaded` reveals it. Without this, "loading" a
    /// video would display its first frame — the opposite of what a Load Cue
    /// is for.
    pub preload: bool,
}

// ---------------------------------------------------------------------------
// OutputStatus
// ---------------------------------------------------------------------------

/// Replace the exact voice selected by the automatic continuation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AutomaticVisualCrossfade {
    pub outgoing: VoiceId,
    pub duration_ms: u32,
}

pub struct VisualCrossfadeRoute<'a> {
    pub output_id: Option<&'a str>,
    pub output_ids: &'a [String],
    pub layer_style: LayerStyle,
}

impl VisualCrossfadeRoute<'_> {
    pub(crate) fn matches_authored_route(&self, other: &Self) -> bool {
        use super::{blend::BlendMode, slot::resolve_layer_band};

        self.layer_style.blend_mode == BlendMode::Normal
            && other.layer_style.blend_mode == BlendMode::Normal
            && resolve_layer_band(self.layer_style.layer) == resolve_layer_band(other.layer_style.layer)
            && self.authored_outputs() == other.authored_outputs()
    }

    fn authored_outputs(&self) -> HashSet<&str> {
        let mut outputs: HashSet<_> = self.output_ids.iter()
            .map(String::as_str)
            .filter(|id| !id.trim().is_empty())
            .collect();
        if outputs.is_empty() {
            outputs.extend(self.output_id);
        }
        outputs
    }
}

/// Authored visual transition durations in milliseconds.
#[derive(Debug, Clone, Copy, Default)]
pub struct VisualCrossfade {
    pub in_ms: u32,
    pub out_ms: u32,
}

impl VisualCrossfade {
    pub fn from_json(value: &serde_json::Value) -> Self {
        let duration = |key| value.get(key).and_then(serde_json::Value::as_u64)
            .unwrap_or(0).min(60_000) as u32;
        Self { in_ms: duration("crossfade_in_ms"), out_ms: duration("crossfade_out_ms") }
    }
}

/// Status events produced by the output engine.
#[derive(Debug, Clone)]
pub enum OutputStatus {
    /// Playback reached its natural end.
    Completed { voice_id: VoiceId },
    /// A replacement cue retired this voice without firing Continue.
    CrossfadeCompleted { voice_id: VoiceId },
    /// File metadata loaded; total duration is now known.
    Duration { voice_id: VoiceId, duration_ms: u64 },
    /// A playback error occurred inside mpv.
    Error { voice_id: VoiceId, message: String },
}

// ---------------------------------------------------------------------------
// OutputSurface
// ---------------------------------------------------------------------------

/// A named output surface.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutputSurface {
    pub id: SurfaceId,
    pub name: String,
    pub label: String,
}

// ---------------------------------------------------------------------------
// OutputVoice
// ---------------------------------------------------------------------------

#[derive(Debug)]
#[allow(dead_code)]
pub(super) struct OutputVoice {
    pub id: VoiceId,
    pub started_at: Instant,
    pub duration: Option<Duration>,
}

// ---------------------------------------------------------------------------
// Fade overlay state
// ---------------------------------------------------------------------------

pub(crate) enum FadePending {
    /// Issue `mpv stop` once the master fade lands.  No longer constructed
    /// (the per-slot stop path replaced it); the render loop still drains it.
    #[allow(dead_code)]
    Stop,
}

/// State carried from a video `loadfile` (issued paused) to the
/// `MPV_EVENT_PLAYBACK_RESTART` that fires once frame 0 is decoded and on
/// screen.  At that point the engine reveals the overlay and unpauses, so
/// audio and video both start from frame 0 with no A/V offset and no
/// decoder-warmup freeze.
pub(crate) struct PendingVideoStart {
    /// Fade-from-black duration to run when the first frame is revealed
    /// (0 = hard cut).
    pub fade_in_ms: u32,
}

pub(crate) struct FadeAnimState {
    pub current_alpha: u8,
    pub target_alpha: u8,
    pub start_alpha: u8,
    pub duration_ms: u32,
    pub start_time: Instant,
    pub timer_active: bool,
    pub pending: Option<FadePending>,
}

impl FadeAnimState {
    /// Resting state at startup: opaque black, matching the convention used
    /// everywhere else (overlay stays at alpha=255 until content fades in).
    /// Also load-bearing on the GL path: the render loop only swaps a buffer
    /// when there's an mpv frame OR alpha > 0, so an idle alpha of 0 means the
    /// output window's surface never commits a single frame on Wayland — the
    /// compositor then refuses to map the window no matter what `set_visible`
    /// says, which is why toggling it manually used to show nothing until a
    /// video/image cue forced the first real frame.
    pub fn idle() -> Self {
        Self {
            current_alpha: 255,
            target_alpha: 255,
            start_alpha: 255,
            duration_ms: 0,
            start_time: Instant::now(),
            timer_active: false,
            pending: None,
        }
    }

    /// Resting state for the operator FTB layer. Unlike the cue master fade,
    /// FTB starts transparent and never carries a pending transport action.
    pub fn operator_blackout_idle() -> Self {
        Self {
            current_alpha: 0,
            target_alpha: 0,
            start_alpha: 0,
            duration_ms: 0,
            start_time: Instant::now(),
            timer_active: false,
            pending: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn geometry_default_is_neutral() {
        let g = VideoGeometry::default();
        assert!(g.is_default());
        assert!(!g.has_crop());
        assert_eq!(g.scale, 1.0);
        assert_eq!(g.fit_mode, FitMode::Fit);
        assert_eq!(g.mpv_video_zoom(), 0.0);
        assert_eq!(g.source_crop_bounds(), None);
    }

    #[test]
    fn geometry_serde_roundtrip() {
        let g = VideoGeometry {
            fit_mode: FitMode::Fill,
            pan_x: -0.25,
            pan_y: 0.1,
            scale: 1.5,
            rotation: 90,
            crop_left: 0.1,
            crop_right: 0.2,
            crop_top: 0.0,
            crop_bottom: 0.05,
        };
        let json = serde_json::to_value(g).unwrap();
        let back: VideoGeometry = serde_json::from_value(json).unwrap();
        assert_eq!(g, back);
        assert!(!back.is_default());
    }

    #[test]
    fn geometry_deserializes_from_empty_object_with_defaults() {
        let g: VideoGeometry = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(g.is_default());
    }

    #[test]
    fn geometry_zoom_is_log2_of_scale() {
        let mut g = VideoGeometry {
            scale: 2.0,
            ..Default::default()
        };
        assert_eq!(g.mpv_video_zoom(), 1.0);
        g.scale = 0.5;
        assert_eq!(g.mpv_video_zoom(), -1.0);
        // Degenerate scale never produces -inf.
        g.scale = 0.0;
        assert!(g.mpv_video_zoom().is_finite());
    }

    #[test]
    fn geometry_fit_props_mapping() {
        let mut g = VideoGeometry::default();
        assert_eq!(g.fit_props(), ("yes", "0"));
        g.fit_mode = FitMode::Fill;
        assert_eq!(g.fit_props(), ("yes", "1"));
        g.fit_mode = FitMode::Stretch;
        assert_eq!(g.fit_props(), ("no", "0"));
    }

    #[test]
    fn geometry_crop_bounds_are_source_relative() {
        let g = VideoGeometry {
            crop_left: 0.1,
            crop_right: 0.1,
            crop_top: 0.25,
            crop_bottom: 0.25,
            ..Default::default()
        };
        assert_eq!(g.source_crop_bounds(), Some((0.1, 0.25, 0.9, 0.75)));
    }

    #[test]
    fn geometry_crop_preserves_crossed_edges_as_empty() {
        let g = VideoGeometry {
            crop_left: 0.96,
            crop_right: 0.05,
            ..Default::default()
        };
        let bounds = g.source_crop_bounds().unwrap();
        assert_eq!(bounds.0, 0.96);
        assert_eq!(bounds.2, 0.95);
        assert!(bounds.0 >= bounds.2);
    }

    #[test]
    fn geometry_crop_can_reach_source_edges() {
        let g = VideoGeometry {
            crop_left: 1.0,
            ..Default::default()
        };
        assert_eq!(g.source_crop_bounds(), Some((1.0, 0.0, 1.0, 1.0)));
    }

    #[test]
    fn layer_style_default_and_serde() {
        let d = LayerStyle::default();
        assert!(d.is_default());
        assert_eq!(d.opacity, 1.0);
        assert_eq!(d.layer, None);

        let s = LayerStyle {
            layer: Some(42),
            opacity: 0.35,
            blend_mode: super::super::blend::BlendMode::Screen,
            black_bars: true,
            color_correction: None,
        };
        let json = serde_json::to_value(s).unwrap();
        assert_eq!(json["blend_mode"], "screen");
        assert_eq!(json["black_bars"], true);
        let back: LayerStyle = serde_json::from_value(json).unwrap();
        assert_eq!(s, back);

        // Pre-1.3 workspaces have no layer_style: empty object = defaults.
        let empty: LayerStyle = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(empty.is_default());
        let explicit_false: LayerStyle =
            serde_json::from_value(serde_json::json!({"black_bars": false})).unwrap();
        assert_eq!(
            serde_json::to_value(explicit_false).unwrap()["black_bars"],
            false
        );
    }

    #[test]
    fn transform_default_is_identity() {
        let t = OutputTransform::default();
        assert!(t.is_identity());
        assert_eq!(t.scale, 1.0);
    }

    #[test]
    fn transform_serde_roundtrip_and_empty_defaults() {
        let t = OutputTransform {
            pan_x: -0.1,
            pan_y: 0.05,
            scale: 0.8,
            rotation: 180.5,
            corners: [[0.01, 0.02], [0.0; 2], [0.0; 2], [-0.03, 0.0]],
        };
        let json = serde_json::to_value(t).unwrap();
        let back: OutputTransform = serde_json::from_value(json).unwrap();
        assert_eq!(t, back);

        let empty: OutputTransform = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(empty.is_identity());

        // A workspace saved when rotation was an integer still loads.
        let legacy: OutputTransform =
            serde_json::from_value(serde_json::json!({ "rotation": 90, "scale": 1.0 })).unwrap();
        assert_eq!(legacy.rotation, 90.0);
    }

    #[test]
    fn compose_identity_transform_keeps_cue_props() {
        let cue = VideoGeometry {
            pan_x: 0.2,
            scale: 2.0,
            rotation: 90,
            ..Default::default()
        };
        let props = compose_display_props(&cue, &OutputTransform::default());
        assert_eq!(props.zoom_log2, 1.0);
        assert_eq!(props.pan_x, 0.2);
        assert_eq!(props.pan_y, 0.0);
        assert_eq!(props.rotation, 90);
    }

    #[test]
    fn compose_scales_multiply_and_pans_add() {
        let cue = VideoGeometry {
            pan_x: 0.1,
            pan_y: -0.1,
            scale: 2.0,
            ..Default::default()
        };
        let t = OutputTransform {
            pan_x: 0.05,
            pan_y: 0.05,
            scale: 0.5,
            ..Default::default()
        };
        let props = compose_display_props(&cue, &t);
        // 2.0 × 0.5 = 1.0 → log2 = 0.
        assert_eq!(props.zoom_log2, 0.0);
        assert!((props.pan_x - 0.15).abs() < 1e-12);
        assert!((props.pan_y + 0.05).abs() < 1e-12);
    }

    #[test]
    fn compose_rotations_wrap_mod_360() {
        let cue = VideoGeometry {
            rotation: 270,
            ..Default::default()
        };
        let t = OutputTransform {
            rotation: 180.0,
            ..Default::default()
        };
        assert_eq!(compose_display_props(&cue, &t).rotation, 90);
    }

    #[test]
    fn authored_360_is_preserved_but_composes_as_zero() {
        let cue = VideoGeometry {
            rotation: 360,
            ..Default::default()
        };
        let json = serde_json::to_value(cue).unwrap();
        assert_eq!(json["rotation"], 360);
        let restored: VideoGeometry = serde_json::from_value(json).unwrap();
        assert_eq!(restored.rotation, 360);
        assert_eq!(
            compose_display_props(&restored, &OutputTransform::default()).rotation,
            0
        );
    }

    #[test]
    fn compose_rounds_fractional_rotation_for_mpv() {
        // The win32 fallback rounds fine rotation to whole degrees.
        let t = OutputTransform {
            rotation: 45.6,
            ..Default::default()
        };
        assert_eq!(
            compose_display_props(&VideoGeometry::default(), &t).rotation,
            46
        );
    }

    #[test]
    fn compose_degenerate_transform_scale_stays_finite() {
        let t = OutputTransform {
            scale: 0.0,
            ..Default::default()
        };
        let props = compose_display_props(&VideoGeometry::default(), &t);
        assert!(props.zoom_log2.is_finite());
    }

    #[test]
    fn test_pattern_urls() {
        assert!(TestPattern::Grid
            .mpv_url(1920, 1080)
            .starts_with("av://lavfi:color=c=black:s=1920x1080"));
        assert_eq!(
            TestPattern::SmpteBars.mpv_url(1280, 720),
            "av://lavfi:smptehdbars=s=1280x720:r=1"
        );
        assert_eq!(
            TestPattern::CustomImage("C:\\charts\\macbeth.png".into()).mpv_url(1920, 1080),
            "C:/charts/macbeth.png",
        );
        assert!(TestPattern::CustomImage("x".into()).is_file());
        assert!(!TestPattern::Grid.is_file());
        // Degenerate size never emits 0x0.
        assert!(TestPattern::White.mpv_url(0, 0).contains("s=2x2"));
    }

    #[test]
    fn test_pattern_serde_tagging() {
        let json = serde_json::to_value(TestPattern::Grid).unwrap();
        assert_eq!(json["kind"], "grid");
        let custom: TestPattern =
            serde_json::from_value(serde_json::json!({ "kind": "custom_image", "path": "a.png" }))
                .unwrap();
        assert_eq!(custom, TestPattern::CustomImage("a.png".into()));
    }
}
