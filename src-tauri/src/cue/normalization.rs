use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NormalizationMode {
    Peak,
    Lufs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NormalizationOptions {
    pub mode: NormalizationMode,
    pub target_db: f64,
    pub peak_limit_db: f64,
}

impl Default for NormalizationOptions {
    fn default() -> Self {
        Self { mode: NormalizationMode::Peak, target_db: -1.0, peak_limit_db: -1.0 }
    }
}

impl NormalizationOptions {
    pub fn validate(&self) -> Result<(), String> {
        if !self.target_db.is_finite() || !self.peak_limit_db.is_finite() {
            return Err("target_db and peak_limit_db must be finite".into());
        }
        let target_range = match self.mode {
            NormalizationMode::Peak => -60.0..=0.0,
            NormalizationMode::Lufs => -70.0..=-5.0,
        };
        if !target_range.contains(&self.target_db) {
            return Err(match self.mode {
                NormalizationMode::Peak => "Peak target_db must be from -60 to 0 dBFS".into(),
                NormalizationMode::Lufs => "LUFS target_db must be from -70 to -5 LUFS".into(),
            });
        }
        if !(-9.0..=0.0).contains(&self.peak_limit_db) {
            return Err("peak_limit_db must be from -9 to 0 dBTP".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NormalizationProfile {
    pub enabled: bool,
    pub mode: NormalizationMode,
    pub target_db: f64,
    pub peak_limit_db: f64,
    pub gain_db: f64,
    pub measured_peak_db: f64,
    pub measured_true_peak_db: f64,
    pub measured_lufs: Option<f64>,
    pub source_revision: String,
    pub start_time_ms: Option<u64>,
    pub end_time_ms: Option<u64>,
    pub rate: f64,
    pub limited: bool,
}

impl NormalizationProfile {
    pub fn validate(&self) -> Result<(), String> {
        NormalizationOptions {
            mode: self.mode,
            target_db: self.target_db,
            peak_limit_db: self.peak_limit_db,
        }.validate()?;
        if !(-120.0..=60.0).contains(&self.gain_db) {
            return Err("gain_db must be from -120 to 60 dB".into());
        }
        if !self.measured_peak_db.is_finite() || !(-200.0..=24.0).contains(&self.measured_peak_db) {
            return Err("measured_peak_db must be finite and from -200 to 24 dBFS".into());
        }
        if !self.measured_true_peak_db.is_finite() || !(-200.0..=24.0).contains(&self.measured_true_peak_db) {
            return Err("measured_true_peak_db must be finite and from -200 to 24 dBTP".into());
        }
        if let Some(lufs) = self.measured_lufs {
            if !lufs.is_finite() || !(-200.0..=24.0).contains(&lufs) {
                return Err("measured_lufs must be finite and from -200 to 24 LUFS".into());
            }
        } else if self.mode == NormalizationMode::Lufs {
            return Err("measured_lufs is required in LUFS mode".into());
        }
        if self.source_revision.is_empty() || self.source_revision.len() > 128 {
            return Err("source_revision must be 1 to 128 characters".into());
        }
        if !self.rate.is_finite() || !(0.1..=4.0).contains(&self.rate) {
            return Err("rate must be finite and from 0.1 to 4".into());
        }
        if self.start_time_ms.zip(self.end_time_ms).is_some_and(|(start, end)| start >= end) {
            return Err("start_time_ms must be earlier than end_time_ms".into());
        }
        let (expected_gain, expected_limited) = calculate_gain_db(
            &NormalizationOptions { mode: self.mode, target_db: self.target_db, peak_limit_db: self.peak_limit_db },
            self.measured_peak_db,
            self.measured_true_peak_db,
            self.measured_lufs,
        ).map_err(|error| format!("Invalid normalization measurements: {error}"))?;
        if (self.gain_db - expected_gain).abs() > 0.02 || self.limited != expected_limited {
            return Err("gain_db or limited does not match the stored measurements and settings".into());
        }
        Ok(())
    }

    pub fn linear_gain(&self) -> f32 {
        if !self.enabled { return 1.0; }
        crate::cue::types::db_to_linear(self.gain_db).clamp(0.0, f64::from(f32::MAX)) as f32
    }

    pub fn matches_clip(
        &self,
        source_revision: &str,
        start_time_ms: Option<u64>,
        end_time_ms: Option<u64>,
        rate: f64,
    ) -> bool {
        self.source_revision == source_revision
            && self.start_time_ms == start_time_ms
            && self.end_time_ms == end_time_ms
            && (self.rate - rate).abs() <= 1e-9
    }
}

/// Return the profile gain only when its source and analyzed clip still match.
/// A stale enabled profile is deliberately unity; it never silently normalizes
/// a replacement file or a different trim.
pub fn current_gain(
    profile: Option<&NormalizationProfile>,
    path: Option<&std::path::Path>,
    project_dir: Option<&std::path::Path>,
    start_time_ms: Option<u64>,
    end_time_ms: Option<u64>,
    rate: f64,
) -> f32 {
    let Some(profile) = profile.filter(|profile| profile.enabled) else { return 1.0 };
    let Some(path) = path else { return 1.0 };
    let resolved_path = if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(project_dir) = project_dir {
        project_dir.join(path)
    } else {
        path.to_path_buf()
    };
    let Some(revision) = crate::engine::media_cache::media_source_revision(&resolved_path, project_dir) else { return 1.0 };
    if profile.validate().is_ok() && profile.matches_clip(&revision, start_time_ms, end_time_ms, rate) {
        profile.linear_gain()
    } else {
        log::warn!("Ignoring stale or invalid audio normalization profile for {}", resolved_path.display());
        1.0
    }
}

/// Calculate the requested static gain. Peak mode targets the selected
/// source-sample peak. LUFS mode also respects the true-peak ceiling.
pub fn calculate_gain_db(
    options: &NormalizationOptions,
    measured_peak_db: f64,
    measured_true_peak_db: f64,
    measured_lufs: Option<f64>,
) -> Result<(f64, bool), String> {
    options.validate()?;
    if !measured_peak_db.is_finite() || !measured_true_peak_db.is_finite() {
        return Err("measurements must be finite".into());
    }
    let (gain_db, limited) = match options.mode {
        NormalizationMode::Peak => (options.target_db - measured_peak_db, false),
        NormalizationMode::Lufs => {
            let loudness = measured_lufs.filter(|value| value.is_finite())
                .ok_or_else(|| "LOUDNESS_UNAVAILABLE: LUFS could not be measured; try Peak mode".to_string())?;
            let loudness_gain = options.target_db - loudness;
            let peak_gain = options.peak_limit_db - measured_true_peak_db;
            (loudness_gain.min(peak_gain), peak_gain < loudness_gain)
        }
    };
    if !(-120.0..=60.0).contains(&gain_db) {
        return Err(format!("GAIN_OUT_OF_RANGE: required gain {gain_db:.2} dB is outside the supported -120 to +60 dB range"));
    }
    Ok((gain_db, limited))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peak_targets_sample_peak_and_does_not_apply_true_peak_cap() {
        let options = NormalizationOptions { mode: NormalizationMode::Peak, target_db: -0.1, peak_limit_db: -1.0 };
        assert_eq!(calculate_gain_db(&options, -6.0, 3.0, Some(-18.0)).unwrap(), (5.9, false));
    }

    #[test]
    fn lufs_caps_gain_at_true_peak_and_reports_limiting() {
        let options = NormalizationOptions { mode: NormalizationMode::Lufs, target_db: -18.0, peak_limit_db: -1.0 };
        assert_eq!(calculate_gain_db(&options, -12.0, -4.0, Some(-24.0)).unwrap(), (3.0, true));
        assert_eq!(calculate_gain_db(&options, -12.0, -10.0, Some(-24.0)).unwrap(), (6.0, false));
    }

    #[test]
    fn peak_can_analyze_a_short_clip_without_lufs_and_reports_gain_limits() {
        let peak = NormalizationOptions { mode: NormalizationMode::Peak, target_db: -1.0, peak_limit_db: -1.0 };
        assert_eq!(calculate_gain_db(&peak, -6.0, -5.8, None).unwrap(), (5.0, false));
        assert!(calculate_gain_db(&peak, -80.0, -80.0, None).unwrap_err().contains("GAIN_OUT_OF_RANGE"));
        let lufs = NormalizationOptions { mode: NormalizationMode::Lufs, target_db: -18.0, peak_limit_db: -1.0 };
        assert!(calculate_gain_db(&lufs, -30.0, -30.0, None).unwrap_err().contains("LOUDNESS_UNAVAILABLE"));
    }

    #[test]
    fn profile_roundtrips_and_rejects_mismatched_cached_gain() {
        let profile = NormalizationProfile {
            enabled: true, mode: NormalizationMode::Peak, target_db: -1.0, peak_limit_db: -1.0,
            gain_db: 5.0, measured_peak_db: -6.0, measured_true_peak_db: -5.8,
            measured_lufs: None, source_revision: "source-revision".into(),
            start_time_ms: Some(100), end_time_ms: Some(900), rate: 1.0, limited: false,
        };
        profile.validate().unwrap();
        let restored: NormalizationProfile = serde_json::from_str(&serde_json::to_string(&profile).unwrap()).unwrap();
        assert_eq!(restored, profile);
        let mut corrupt = profile;
        corrupt.gain_db = 1.0;
        assert!(corrupt.validate().unwrap_err().contains("does not match"));
        assert!(restored.matches_clip("source-revision", Some(100), Some(900), 1.0));
        assert!(!restored.matches_clip("source-revision", Some(200), Some(900), 1.0));
    }

    #[test]
    fn relative_project_media_and_fractional_rate_keep_the_same_fingerprint() {
        let project = std::env::temp_dir().join(format!("qlisa-normalization-source-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&project).unwrap();
        let media = project.join("clip.wav");
        std::fs::write(&media, b"fixture media identity").unwrap();
        let revision = crate::engine::media_cache::media_source_revision(&media, Some(&project)).unwrap();
        let profile = NormalizationProfile {
            enabled: true, mode: NormalizationMode::Peak, target_db: -1.0, peak_limit_db: -1.0,
            gain_db: 5.0, measured_peak_db: -6.0, measured_true_peak_db: -5.8, measured_lufs: None,
            source_revision: revision, start_time_ms: Some(100), end_time_ms: Some(900), rate: 1.2, limited: false,
        };
        assert!(profile.validate().is_ok());
        assert!(current_gain(Some(&profile), Some(std::path::Path::new("clip.wav")), Some(&project), Some(100), Some(900), 1.2) > 1.77);
        assert_eq!(current_gain(Some(&profile), Some(std::path::Path::new("clip.wav")), Some(&project), Some(100), Some(900), 1.200000047), 1.0);
        let _ = std::fs::remove_dir_all(project);
    }

    #[test]
    fn options_reject_nonfinite_and_out_of_range_values() {
        for options in [
            NormalizationOptions { mode: NormalizationMode::Peak, target_db: f64::NAN, peak_limit_db: -1.0 },
            NormalizationOptions { mode: NormalizationMode::Peak, target_db: 0.1, peak_limit_db: -1.0 },
            NormalizationOptions { mode: NormalizationMode::Lufs, target_db: -71.0, peak_limit_db: -1.0 },
            NormalizationOptions { mode: NormalizationMode::Lufs, target_db: -18.0, peak_limit_db: -10.0 },
        ] { assert!(options.validate().is_err()); }
    }
}
