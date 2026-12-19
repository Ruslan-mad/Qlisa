use std::time::{Duration, Instant};

use serde::{de::Error, Deserialize, Deserializer, Serialize};

pub(super) const IMAGE_EFFECT_CAPACITY: usize = 3;
pub(super) const IMAGE_EFFECT_UNIFORMS: usize = 9;
const MAX_RANDOM_SEED: u32 = 0x00ff_ffff;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(u8)]
pub enum ImageEffectKind {
    #[default]
    None,
    ZoomIn,
    ZoomOut,
    Breathe,
    Pan,
    Orbit,
    Custom,
    Wave,
    Sway,
    Drift,
    Rotate,
    Spiral,
    Pulse,
    Ripple,
    Flag,
    Elastic,
    Swirl,
    Lens,
    Kaleidoscope,
    LightBreathe,
    Glint,
    Hue,
    Gradient,
    Vignette,
    Spotlight,
    Flicker,
    Route,
    Rays,
    ColorBlend,
    OldFilm,
    MirrorTunnel,
    Glow,
    FocusBreathe,
}

impl ImageEffectKind {
    fn supports_random_motion(self, repeat: bool) -> bool {
        use ImageEffectKind::*;
        matches!(self, ZoomIn | ZoomOut | Breathe | Pan | Orbit | Wave | Sway | Drift | Rotate
            | Spiral | Pulse | Ripple | Flag | Elastic | Swirl | Lens | Kaleidoscope | Glint
            | Gradient | Spotlight | Rays | OldFilm | MirrorTunnel) || (self == Vignette && repeat)
    }
}

fn decode_random_seed<'de, D: Deserializer<'de>>(data: D) -> Result<u32, D::Error> {
    // The earlier editor stored all 32 bits. Preserve those presets while
    // keeping the value exactly representable in both GPU uniform APIs.
    Ok((u32::deserialize(data)? & MAX_RANDOM_SEED).max(1))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ImageEffectColor([u8; 3]);

const DEFAULT_TINT: ImageEffectColor = ImageEffectColor([255, 210, 122]);
const WHITE: ImageEffectColor = ImageEffectColor([255, 255, 255]);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(u8)]
pub enum GlintShape {
    #[default]
    Strip,
    Oval,
    Circle,
    Star,
}

impl TryFrom<String> for ImageEffectColor {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        let hex = value.strip_prefix('#').filter(|hex| hex.len() == 6)
            .ok_or("image_effect colors must use #RRGGBB")?;
        if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("image_effect colors must use #RRGGBB");
        }
        let rgb = u32::from_str_radix(hex, 16).map_err(|_| "image_effect colors must use #RRGGBB")?;
        let [_, r, g, b] = rgb.to_be_bytes();
        Ok(Self([r, g, b]))
    }
}

impl From<ImageEffectColor> for String {
    fn from(color: ImageEffectColor) -> Self {
        let [r, g, b] = color.0;
        format!("#{r:02X}{g:02X}{b:02X}")
    }
}

impl ImageEffectColor {
    fn rgb(self) -> [f32; 4] {
        let [r, g, b] = self.0.map(|channel| f32::from(channel) / 255.0);
        [r, g, b, 0.0]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ImageEffectParams {
    pub kind: ImageEffectKind,
    pub duration_ms: u32,
    pub repeat: bool,
    pub smooth: bool,
    pub strength: f32,
    pub angle_deg: f32,
    pub direction_deg: f32,
    pub center_x: f32,
    pub center_y: f32,
    pub from_x: f32,
    pub from_y: f32,
    pub to_x: f32,
    pub to_y: f32,
    pub from_scale: f32,
    pub to_scale: f32,
    pub c_x: f32,
    pub c_y: f32,
    pub d_x: f32,
    pub d_y: f32,
    pub c_scale: f32,
    pub d_scale: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color_from: Option<ImageEffectColor>,
    pub color_to: ImageEffectColor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glint_shape: Option<GlintShape>,
    pub glint_size: f32,
    pub glint_blur: f32,
    pub glint_angle_deg: f32,
    pub random_motion: bool,
    #[serde(deserialize_with = "decode_random_seed")]
    pub random_seed: u32,
}

impl Default for ImageEffectParams {
    fn default() -> Self {
        Self {
            kind: ImageEffectKind::None,
            duration_ms: 20_000,
            repeat: true,
            smooth: true,
            strength: 0.05,
            angle_deg: 5.0,
            direction_deg: 0.0,
            center_x: 0.5,
            center_y: 0.5,
            from_x: 0.5,
            from_y: 0.5,
            to_x: 0.55,
            to_y: 0.5,
            from_scale: 1.0,
            to_scale: 1.15,
            c_x: 0.5,
            c_y: 0.56,
            d_x: 0.45,
            d_y: 0.5,
            c_scale: 1.22,
            d_scale: 1.08,
            color_from: None,
            color_to: ImageEffectColor([73, 125, 255]),
            glint_shape: None,
            glint_size: 0.15,
            glint_blur: 1.0,
            glint_angle_deg: 0.0,
            random_motion: false,
            random_seed: 1,
        }
    }
}

impl ImageEffectParams {
    fn validate(self) -> Result<(), &'static str> {
        if !(250..=3_600_000).contains(&self.duration_ms) {
            return Err("image_effect.duration_ms must be between 250 and 3600000");
        }
        if ![self.angle_deg, self.direction_deg, self.glint_angle_deg]
            .into_iter().all(|v| (0.0..=360.0).contains(&v))
        {
            return Err("image_effect angles must be between 0 and 360");
        }
        if ![self.strength, self.center_x, self.center_y, self.from_x, self.from_y,
            self.to_x, self.to_y, self.c_x, self.c_y, self.d_x, self.d_y]
            .into_iter().all(|v| (0.0..=1.0).contains(&v))
        {
            return Err("image_effect strength and coordinates must be between 0 and 1");
        }
        if ![self.from_scale, self.to_scale, self.c_scale, self.d_scale]
            .into_iter().all(|v| (1.0..=5.0).contains(&v))
        {
            return Err("image_effect scales must be between 1 and 5");
        }
        if !(0.02..=1.0).contains(&self.glint_size) || !(0.0..=1.0).contains(&self.glint_blur) {
            return Err("image_effect glint size must be between 0.02 and 1, and blur between 0 and 1");
        }
        if !(1..=MAX_RANDOM_SEED).contains(&self.random_seed) {
            return Err("image_effect random seed must be between 1 and 16777215");
        }
        Ok(())
    }

    fn start_color(self) -> ImageEffectColor {
        if self.kind == ImageEffectKind::Glint {
            if self.glint_shape.is_none() && self.color_from == Some(DEFAULT_TINT) {
                // Older Glint used white even when the generic stored tint was amber.
                return WHITE;
            }
            return self.color_from.unwrap_or(WHITE);
        }
        self.color_from.unwrap_or(DEFAULT_TINT)
    }

    fn random_seed(self) -> u32 {
        if self.random_motion && self.kind.supports_random_motion(self.repeat) { self.random_seed } else { 0 }
    }

    fn timing(self, elapsed: Duration, random: bool) -> (f32, u32) {
        let period = u128::from(self.duration_ms.max(1)) * 1_000_000;
        let elapsed = elapsed.as_nanos();
        if !self.repeat {
            let ended = matches!(self.kind, ImageEffectKind::None | ImageEffectKind::Vignette | ImageEffectKind::Glow);
            return (if ended { 1.0 } else { (elapsed.min(period) as f64 / period as f64) as f32 }, 0);
        }
        let remainder = elapsed % period;
        let cycle = if random {
            (((elapsed - remainder) / period) & u128::from(MAX_RANDOM_SEED)) as u32
        } else { 0 };
        ((remainder as f64 / period as f64) as f32, cycle)
    }

    fn is_animating(self, elapsed: Duration) -> bool {
        self.repeat || (!matches!(self.kind, ImageEffectKind::Vignette | ImageEffectKind::Glow)
            && elapsed < Duration::from_millis(self.duration_ms.into()))
    }

    fn uniforms(self, elapsed: Duration, aspect: f32) -> [[f32; 4]; IMAGE_EFFECT_UNIFORMS] {
        let seed = self.random_seed();
        let (phase, cycle) = self.timing(elapsed, seed != 0);
        [
            [self.kind as u8 as f32, phase, self.strength, aspect],
            [self.angle_deg, self.direction_deg, self.center_x, self.center_y],
            [self.from_x, self.from_y, self.to_x, self.to_y],
            [self.from_scale, self.to_scale, self.smooth as u8 as f32, self.repeat as u8 as f32],
            [self.c_x, self.c_y, self.d_x, self.d_y],
            [self.c_scale, self.d_scale, seed as f32, cycle as f32],
            self.start_color().rgb(),
            self.color_to.rgb(),
            [self.glint_shape.unwrap_or_default() as u8 as f32, self.glint_size, self.glint_blur, self.glint_angle_deg],
        ]
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ImageEffect {
    #[serde(flatten)]
    pub primary: ImageEffectParams,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "deserialize_additional")]
    pub additional: Vec<ImageEffectParams>,
}

fn deserialize_additional<'de, D: Deserializer<'de>>(data: D) -> Result<Vec<ImageEffectParams>, D::Error> {
    let values = Vec::<serde_json::Value>::deserialize(data)?;
    if values.len() >= IMAGE_EFFECT_CAPACITY {
        return Err(D::Error::custom("image_effect supports at most three effects"));
    }
    values.into_iter().map(|value| {
        if value.get("additional").is_some() {
            return Err(D::Error::custom("additional image effects cannot have their own additional effects"));
        }
        serde_json::from_value(value).map_err(D::Error::custom)
    }).collect()
}

impl ImageEffect {
    fn active(&self) -> impl Iterator<Item = ImageEffectParams> + '_ {
        std::iter::once(self.primary).chain(self.additional.iter().copied())
            .filter(|entry| entry.kind != ImageEffectKind::None)
    }

    pub fn is_active(&self) -> bool {
        self.active().next().is_some()
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.additional.len() >= IMAGE_EFFECT_CAPACITY {
            return Err("image_effect supports at most three effects");
        }
        self.primary.validate()?;
        for effect in &self.additional {
            effect.validate()?;
        }
        Ok(())
    }

    pub(super) fn uniforms(&self, elapsed: Duration, aspect: f32) -> ImageEffectUniforms {
        let mut uniforms = ImageEffectUniforms {
            columns: [[[0.0; 4]; IMAGE_EFFECT_CAPACITY]; IMAGE_EFFECT_UNIFORMS],
            count: 0,
        };
        for (index, effect) in self.active().take(IMAGE_EFFECT_CAPACITY).enumerate() {
            for (column, value) in uniforms.columns.iter_mut().zip(effect.uniforms(elapsed, aspect)) {
                column[index] = value;
            }
            uniforms.count += 1;
        }
        uniforms
    }
}

#[derive(Clone, Copy)]
pub(super) struct ImageEffectUniforms {
    pub columns: [[[f32; 4]; IMAGE_EFFECT_CAPACITY]; IMAGE_EFFECT_UNIFORMS],
    pub count: usize,
}

/// A held still has no advancing decoder timestamp. Use its action position instead.
pub(super) struct ImageEffectPlayback {
    pub effect: ImageEffect,
    elapsed: Duration,
    running_since: Option<Instant>,
}

impl ImageEffectPlayback {
    pub fn new(effect: ImageEffect, running: bool) -> Self {
        Self {
            effect,
            elapsed: Duration::ZERO,
            running_since: running.then(Instant::now),
        }
    }

    pub fn set_running(&mut self, running: bool) {
        if running {
            self.running_since.get_or_insert_with(Instant::now);
        } else if let Some(started) = self.running_since.take() {
            self.elapsed = self.elapsed.saturating_add(started.elapsed());
        }
    }

    pub fn seek(&mut self, position_ms: u64) {
        self.elapsed = Duration::from_millis(position_ms);
        if self.running_since.is_some() {
            self.running_since = Some(Instant::now());
        }
    }

    fn elapsed(&self) -> Duration {
        self.elapsed.saturating_add(self.running_since.map_or(Duration::ZERO, |start| start.elapsed()))
    }

    pub fn is_animating(&self) -> bool {
        if self.running_since.is_none() {
            return false;
        }
        let mut active = self.effect.active().peekable();
        if active.peek().is_none() {
            return false;
        }
        let elapsed = self.elapsed();
        active.any(|effect| effect.is_animating(elapsed))
    }

    pub fn uniforms(&self, aspect: f32) -> ImageEffectUniforms {
        self.effect.uniforms(self.elapsed(), aspect)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_effect_and_flat_stack_roundtrip() {
        let legacy = json!({"kind":"breathe","strength":0.25,"duration_ms":800});
        let effect: ImageEffect = serde_json::from_value(legacy).unwrap();
        assert_eq!(effect.primary.kind, ImageEffectKind::Breathe);
        assert_eq!(effect.primary.strength, 0.25);
        assert!(effect.additional.is_empty());
        assert!(serde_json::to_value(effect).unwrap().get("additional").is_none());

        let stack = json!({"kind":"none","additional":[
            {"kind":"route","c_x":0.25,"d_scale":2.0},
            {"kind":"color_blend","color_from":"#123ABC","color_to":"#081522"}
        ]});
        let effect: ImageEffect = serde_json::from_value(stack).unwrap();
        assert!(effect.is_active());
        assert!(effect.validate().is_ok());
        let saved = serde_json::to_value(&effect).unwrap();
        assert_eq!(saved["additional"][0]["d_scale"], 2.0);
        assert_eq!(saved["additional"][1]["color_from"], "#123ABC");
        assert_eq!(serde_json::from_value::<ImageEffect>(saved).unwrap(), effect);
        assert!(serde_json::from_value::<ImageEffect>(json!({"additional":[{},{},{}]})).is_err());
        assert!(serde_json::from_value::<ImageEffect>(json!({"additional":[{"additional":[]}]})).is_err());
        assert!(serde_json::from_value::<ImageEffect>(json!({"color_from":"#ШШШ"})).is_err());
    }

    #[test]
    fn glint_keeps_old_white_and_restores_new_shape_settings() {
        for legacy in [json!({"kind":"glint"}), json!({"kind":"glint","color_from":"#FFD27A"})] {
            let old = serde_json::from_value::<ImageEffect>(legacy).unwrap();
            let uniforms = old.uniforms(Duration::ZERO, 1.0);
            assert_eq!(uniforms.columns[6][0], [1.0, 1.0, 1.0, 0.0]);
            assert_eq!(uniforms.columns[8][0], [0.0, 0.15, 1.0, 0.0]);
        }

        let configured = json!({
            "kind":"glint", "color_from":"#FFD27A", "glint_shape":"star",
            "glint_size":0.21, "glint_blur":0.22, "glint_angle_deg":45.0
        });
        let new = serde_json::from_value::<ImageEffect>(configured).unwrap();
        assert!(new.validate().is_ok());
        let uniforms = new.uniforms(Duration::ZERO, 1.0);
        assert_eq!(uniforms.columns[6][0], DEFAULT_TINT.rgb());
        assert_eq!(uniforms.columns[8][0], [3.0, 0.21, 0.22, 45.0]);
        assert_eq!(serde_json::from_value::<ImageEffect>(serde_json::to_value(&new).unwrap()).unwrap(), new);
        let invalid = serde_json::from_value::<ImageEffect>(json!({"kind":"glint","glint_size":0.01})).unwrap();
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn random_motion_keeps_exact_seeds_and_timing_at_cycle_boundaries() {
        let mut effect = ImageEffectParams {
            kind: ImageEffectKind::Glint,
            duration_ms: 1003,
            random_motion: true,
            random_seed: MAX_RANDOM_SEED,
            ..Default::default()
        };
        let period = Duration::from_millis(1003);
        assert_eq!(effect.timing(3 * period, true), (0.0, 3));
        assert_eq!(effect.timing(3 * period - Duration::from_nanos(1), true).1, 2);
        assert!(effect.timing(3 * period + Duration::from_nanos(1), true).0 > 0.0);
        assert_eq!(effect.timing((MAX_RANDOM_SEED + 1) * period, true), (0.0, 0));
        assert_eq!(effect.uniforms(MAX_RANDOM_SEED * period, 1.0)[5][2..], [16777215.0, 16777215.0]);
        effect.random_seed -= 1;
        assert_eq!(effect.uniforms(period, 1.0)[5][2..], [16777214.0, 1.0]);
        effect.repeat = false;
        assert_eq!(effect.timing(5 * period, true), (1.0, 0));
        assert_eq!(effect.uniforms(5 * period, 1.0)[5][2..], [16777214.0, 0.0]);
        effect.random_motion = false;
        assert_eq!(effect.uniforms(period, 1.0)[5][2..], [0.0, 0.0]);
    }

    #[test]
    fn random_settings_roundtrip_without_replacing_manual_parameters() {
        let stack = json!({
            "kind":"pan", "direction_deg":315, "random_motion":true, "random_seed":4294967295u32,
            "additional":[
                {"kind":"lens", "random_motion":true, "random_seed":16777214},
                {"kind":"vignette", "repeat":false, "random_motion":true, "random_seed":14}
            ]
        });
        let effect = serde_json::from_value::<ImageEffect>(stack).unwrap();
        assert!(effect.validate().is_ok());
        assert_eq!(effect.primary.direction_deg, 315.0);
        assert_eq!(effect.primary.random_seed, MAX_RANDOM_SEED);
        assert_eq!(effect.additional[0].random_seed, MAX_RANDOM_SEED - 1);
        assert_eq!(effect.additional[1].random_seed(), 0);
        assert_eq!(effect.additional[1].random_seed, 14);
        let saved = serde_json::to_value(&effect).unwrap();
        assert_eq!(serde_json::from_value::<ImageEffect>(saved).unwrap(), effect);
        let old = serde_json::from_value::<ImageEffect>(json!({"kind":"orbit"})).unwrap();
        assert!(!old.primary.random_motion);
        assert_eq!(old.primary.random_seed, 1);
    }

    #[test]
    fn stack_shares_transport_but_keeps_independent_phases() {
        let layer = |kind, duration_ms, repeat| ImageEffectParams { kind, duration_ms, repeat, ..Default::default() };
        let mut playing = ImageEffectPlayback::new(ImageEffect {
            primary: layer(ImageEffectKind::Route, 1000, false),
            additional: vec![layer(ImageEffectKind::Vignette, 300, false), layer(ImageEffectKind::Wave, 1500, true)],
        }, false);
        playing.seek(2250);
        let uniforms = playing.uniforms(16.0 / 9.0);
        assert_eq!(uniforms.count, 3);
        assert_eq!(uniforms.columns[0].map(|params| params[1]), [1.0, 1.0, 0.5]);
        assert!(!playing.is_animating());
        playing.set_running(true);
        assert!(playing.is_animating());
        playing.effect.additional.pop();
        assert!(!playing.is_animating());
        playing.seek(0);
        assert!(playing.is_animating());
        playing.effect.primary.kind = ImageEffectKind::None;
        assert!(!playing.is_animating());
        assert_eq!(playing.uniforms(1.0).count, 1);
    }

    #[test]
    fn held_effect_seek_and_repeat_follow_the_action_clock() {
        let mut playing = ImageEffectPlayback::new(ImageEffect {
            primary: ImageEffectParams { kind: ImageEffectKind::Wave, duration_ms: 1_000, ..Default::default() },
            ..ImageEffect::default()
        }, false);
        playing.seek(2_250);
        assert_eq!(playing.uniforms(1.0).columns[0][0][1], 0.25);
        assert!(!playing.is_animating());
        playing.set_running(true);
        assert!(playing.is_animating());
        playing.set_running(false);
        playing.effect.primary.repeat = false;
        assert_eq!(playing.uniforms(1.0).columns[0][0][1], 1.0);
        playing.seek(500);
        assert_eq!(playing.uniforms(1.0).columns[0][0][1], 0.5);
    }
}
