//! Small, SDR-oriented color correction shared by live visual layers.
//!
//! The curve changes RGB only. In particular, it keeps black at black and
//! leaves alpha untouched so transparent PNG edges and generated black fields
//! keep their original compositing behavior.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ColorCorrection {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub brightness: f32,
    #[serde(default)]
    pub shadows: f32,
    #[serde(default)]
    pub midtones: f32,
    #[serde(default)]
    pub highlights: f32,
    #[serde(default)]
    pub contrast: f32,
    #[serde(default)]
    pub saturation: f32,
}

impl Default for ColorCorrection {
    fn default() -> Self {
        Self {
            enabled: false,
            brightness: 0.0,
            shadows: 0.0,
            midtones: 0.0,
            highlights: 0.0,
            contrast: 0.0,
            saturation: 0.0,
        }
    }
}

impl ColorCorrection {
    pub fn is_neutral(self) -> bool {
        !self.enabled
            || (self.brightness == 0.0
                && self.shadows == 0.0
                && self.midtones == 0.0
                && self.highlights == 0.0
                && self.contrast == 0.0
                && self.saturation == 0.0)
    }

    pub fn clamped(self) -> Self {
        let safe = |value: f32| {
            if value.is_finite() {
                value.clamp(-100.0, 100.0)
            } else {
                0.0
            }
        };
        Self {
            brightness: safe(self.brightness),
            shadows: safe(self.shadows),
            midtones: safe(self.midtones),
            highlights: safe(self.highlights),
            contrast: safe(self.contrast),
            saturation: safe(self.saturation),
            ..self
        }
    }

    /// GLSL body inserted into the existing per-layer composite shader.
    /// Values are normalized to 0..1 SDR RGB; the caller invokes this after
    /// unpremultiplying the source and before blending it with the backdrop.
    pub const GLSL_APPLY: &'static str = r#"
float cc_luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float cc_curve(float x, float amount, float center, float width) {
    float edge = smoothstep(center - width, center, x)
               * (1.0 - smoothstep(center, center + width, x));
    // x*(1-x) keeps exact black and white fixed, including generated fields.
    return clamp(x + amount * edge * x * (1.0 - x) * 2.0, 0.0, 1.0);
}
vec3 cc_apply(vec3 c, float shadows, float midtones, float highlights,
              float contrast, float saturation, float brightness) {
    c.r = cc_curve(c.r, shadows, 0.0, 0.58);
    c.g = cc_curve(c.g, shadows, 0.0, 0.58);
    c.b = cc_curve(c.b, shadows, 0.0, 0.58);
    c.r = cc_curve(c.r, midtones, 0.50, 0.52);
    c.g = cc_curve(c.g, midtones, 0.50, 0.52);
    c.b = cc_curve(c.b, midtones, 0.50, 0.52);
    c.r = cc_curve(c.r, highlights, 1.0, 0.58);
    c.g = cc_curve(c.g, highlights, 1.0, 0.58);
    c.b = cc_curve(c.b, highlights, 1.0, 0.58);
    if (abs(contrast) > 0.00001) {
        float contrast_power = exp2(contrast);
        vec3 a = pow(max(c, vec3(0.0)), vec3(contrast_power));
        vec3 b = pow(max(vec3(1.0) - c, vec3(0.0)), vec3(contrast_power));
        c = a / max(a + b, vec3(0.00001));
    }
    float luma = cc_luma(c);
    c = mix(vec3(luma), c, max(0.0, 1.0 + saturation));
    // Scale RGB by up to one stop while keeping genuine black at zero.
    if (abs(brightness) > 0.00001) c *= exp2(brightness);
    return clamp(c, 0.0, 1.0);
}
"#;

    /// CPU mirror for unit tests and non-GL tools. `rgba[3]` is preserved.
    pub fn apply_sdr(self, rgba: [f32; 4]) -> [f32; 4] {
        if self.is_neutral() {
            return rgba;
        }
        let p = self.clamped();
        let mut c = [
            rgba[0].clamp(0.0, 1.0),
            rgba[1].clamp(0.0, 1.0),
            rgba[2].clamp(0.0, 1.0),
        ];
        let mut apply_curve = |amount: f32, center: f32, width: f32| {
            for channel in &mut c {
                let edge = smoothstep(center - width, center, *channel)
                    * (1.0 - smoothstep(center, center + width, *channel));
                *channel =
                    (*channel + amount * edge * *channel * (1.0 - *channel) * 2.0).clamp(0.0, 1.0);
            }
        };
        apply_curve(p.shadows / 100.0, 0.0, 0.58);
        apply_curve(p.midtones / 100.0, 0.50, 0.52);
        apply_curve(p.highlights / 100.0, 1.0, 0.58);
        if p.contrast.abs() > 0.001 {
            let contrast_power = 2.0_f32.powf(p.contrast / 100.0);
            for channel in &mut c {
                let x = channel.max(0.0);
                let a = x.powf(contrast_power);
                let b = (1.0 - x).max(0.0).powf(contrast_power);
                *channel = a / (a + b).max(0.00001);
            }
        }
        let luma = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
        let saturation = (1.0 + p.saturation / 100.0).max(0.0);
        let brightness_gain = 2.0_f32.powf(p.brightness / 100.0);
        for channel in &mut c {
            *channel = ((luma + (*channel - luma) * saturation) * brightness_gain).clamp(0.0, 1.0);
        }
        [c[0], c[1], c[2], rgba[3]]
    }
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[cfg(test)]
mod tests {
    use super::ColorCorrection;

    #[test]
    fn disabled_and_neutral_preserve_pixels_exactly() {
        let rgba = [0.12, 0.47, 0.91, 0.38];
        assert_eq!(ColorCorrection::default().apply_sdr(rgba), rgba);
        assert_eq!(
            ColorCorrection {
                enabled: true,
                ..Default::default()
            }
            .apply_sdr(rgba),
            rgba
        );
    }

    #[test]
    fn adjustments_keep_alpha_and_generated_black_fixed() {
        let correction = ColorCorrection {
            enabled: true,
            brightness: 40.0,
            shadows: 60.0,
            midtones: 10.0,
            highlights: -20.0,
            contrast: 35.0,
            saturation: 45.0,
        };
        assert_eq!(
            correction.apply_sdr([0.0, 0.0, 0.0, 0.2]),
            [0.0, 0.0, 0.0, 0.2]
        );
        let result = correction.apply_sdr([0.21, 0.48, 0.77, 0.38]);
        assert_eq!(result[3], 0.38);
        assert!(result[..3].iter().all(|v| (0.0..=1.0).contains(v)));
    }

    #[test]
    fn brightness_adjusts_gray_and_white_with_black_and_alpha_unchanged() {
        let positive = ColorCorrection {
            enabled: true,
            brightness: 100.0,
            ..Default::default()
        };
        let negative = ColorCorrection {
            brightness: -100.0,
            ..positive
        };
        let pixel = [0.0, 0.25, 1.0, 0.4];
        assert_eq!(positive.apply_sdr(pixel), [0.0, 0.5, 1.0, 0.4]);
        assert_eq!(negative.apply_sdr(pixel), [0.0, 0.125, 0.5, 0.4]);
    }

    #[test]
    fn brightness_defaults_to_zero_for_older_projects() {
        let legacy =
            serde_json::from_str::<ColorCorrection>(r#"{"enabled":true,"shadows":25}"#).unwrap();
        assert_eq!(legacy.brightness, 0.0);
        let adjusted = ColorCorrection {
            brightness: 48.0,
            ..legacy
        };
        let serialized = serde_json::to_value(adjusted).unwrap();
        assert_eq!(
            serde_json::from_value::<ColorCorrection>(serialized).unwrap(),
            adjusted
        );
    }

    #[test]
    fn saturation_zero_removes_chroma_but_keeps_luminance() {
        let correction = ColorCorrection {
            enabled: true,
            saturation: -100.0,
            ..Default::default()
        };
        let result = correction.apply_sdr([0.2, 0.5, 0.8, 1.0]);
        assert!((result[0] - result[1]).abs() < 1e-6);
        assert!((result[1] - result[2]).abs() < 1e-6);
    }
}
