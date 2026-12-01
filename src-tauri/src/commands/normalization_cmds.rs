//! Loudness analysis and rendered normalization exports for Audio and Video cues.

use std::{
    collections::HashMap,
    ffi::OsStr,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, State};
use uuid::Uuid;

use crate::{
    cue::{normalization::{self, NormalizationOptions, NormalizationProfile}, types::CueType},
    engine::{media_cache::media_source_revision, network_io::{find_ffmpeg_runtime, spawn_managed_ffmpeg}},
    state::AppState,
};

static REQUESTS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
const MAX_CAPTURE_BYTES: usize = 64 * 1024;
const ANALYSIS_TIMEOUT: Duration = Duration::from_secs(300);
const EXPORT_TIMEOUT: Duration = Duration::from_secs(6 * 60 * 60);

fn requests() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    REQUESTS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct RequestGuard(String);

impl Drop for RequestGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = requests().lock() { active.remove(&self.0); }
    }
}

#[tauri::command]
pub fn cancel_audio_normalization(request_id: String) -> Result<(), String> {
    if let Some(cancel) = requests().lock().map_err(|_| "ANALYSIS_FAILED: cancellation registry unavailable")?.get(&request_id) {
        cancel.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn analyze_audio_normalization(
    cue_id: String,
    options: NormalizationOptions,
    request_id: String,
    state: State<'_, AppState>,
) -> Result<NormalizationProfile, String> {
    options.validate().map_err(|e| format!("INVALID_SETTINGS: {e}"))?;
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("INVALID_SETTINGS: request_id must be 1 to 128 characters".into());
    }
    let id = Uuid::parse_str(&cue_id).map_err(|_| "INVALID_SETTINGS: cue_id is not a UUID")?;
    let (path, project_dir, start_ms, end_ms, rate, scope) = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        let cue = ws.active_cue_list().and_then(|list| list.get_recursive(&id)).ok_or("Cue not found")?;
        if !matches!(cue.cue_type(), CueType::Audio | CueType::Video) {
            return Err("INVALID_SETTINGS: normalization is available for Audio and Video cues".into());
        }
        let path = cue.media_file_path().ok_or("INVALID_SETTINGS: cue has no media file")?.to_path_buf();
        let json = cue.serialize();
        let start_ms = json.get("start_time_ms").and_then(serde_json::Value::as_u64);
        let end_ms = json.get("end_time_ms").and_then(serde_json::Value::as_u64);
        let rate = if matches!(cue.cue_type(), CueType::Audio | CueType::Video) { json.get("rate").and_then(serde_json::Value::as_f64).unwrap_or(1.0) } else { 1.0 };
        let valid_rate = if cue.cue_type() == CueType::Video { (0.5..=2.0).contains(&rate) } else { (0.1..=4.0).contains(&rate) };
        if !rate.is_finite() || !valid_rate {
            return Err("INVALID_SETTINGS: cue rate is outside its supported range".into());
        }
        let project_dir = ws.file_path.as_deref().and_then(Path::parent).map(Path::to_path_buf);
        (path, project_dir, start_ms, end_ms, rate, ws.media_cache_scope())
    };
    let workspace = Arc::clone(&state.workspace);
    let resolved_path = if path.is_absolute() { path.clone() } else { project_dir.as_deref().map(|dir| dir.join(&path)).unwrap_or(path) };
    let source_revision = media_source_revision(&resolved_path, project_dir.as_deref())
        .ok_or_else(|| format!("STALE_SOURCE: media file is missing: {}", resolved_path.display()))?;

    let cancel = {
        let mut active = requests().lock().map_err(|_| "ANALYSIS_FAILED: cancellation registry unavailable")?;
        if !active.is_empty() { return Err("ANALYSIS_BUSY: another normalization analysis is running".into()); }
        let token = Arc::new(AtomicBool::new(false));
        active.insert(request_id.clone(), token.clone());
        token
    };
    let request_key = request_id;
    let options_copy = options.clone();
    let cancel_copy = cancel.clone();
    let analysis_path = resolved_path.clone();
    let analysis_project_dir = project_dir.clone();
    let worker_result = tauri::async_runtime::spawn_blocking(move || {
        analyze_blocking(&analysis_path, analysis_project_dir.as_deref(), source_revision, start_ms, end_ms, rate, options_copy, scope, MeasurementChannels::Playback, cancel_copy)
    }).await;
    if let Ok(mut active) = requests().lock() { active.remove(&request_key); }
    let profile = worker_result.map_err(|e| format!("ANALYSIS_FAILED: analysis worker failed: {e}"))??;
    let ws = workspace.lock().map_err(|e| e.to_string())?;
    let current = ws.active_cue_list().and_then(|list| list.get_recursive(&id)).ok_or("STALE_SOURCE: cue was removed during analysis")?;
    let current_json = current.serialize();
    let current_path = current.media_file_path().ok_or("STALE_SOURCE: cue media was removed during analysis")?;
    let resolved_current = if current_path.is_absolute() { current_path.to_path_buf() } else { project_dir.as_deref().map(|dir| dir.join(current_path)).unwrap_or_else(|| current_path.to_path_buf()) };
    let current_revision = media_source_revision(&resolved_current, project_dir.as_deref()).ok_or("STALE_SOURCE: media file is missing")?;
    let current_start = current_json.get("start_time_ms").and_then(serde_json::Value::as_u64);
    let current_end = current_json.get("end_time_ms").and_then(serde_json::Value::as_u64);
    let current_rate = if matches!(current.cue_type(), CueType::Audio | CueType::Video) { current_json.get("rate").and_then(serde_json::Value::as_f64).unwrap_or(1.0) } else { 1.0 };
    if resolved_current != resolved_path || !profile.matches_clip(&current_revision, current_start, current_end, current_rate) {
        return Err("STALE_SOURCE: cue media, trim, or rate changed during analysis".into());
    }
    Ok(profile)
}

#[tauri::command]
pub async fn export_audio_normalization(
    cue_id: String,
    options: NormalizationOptions,
    scope: String,
    destination_path: Option<String>,
    allow_overwrite: bool,
    request_id: String,
    state: State<'_, AppState>,
    app_handle: tauri::AppHandle,
) -> Result<AudioNormalizationExportResult, String> {
    options.validate().map_err(|error| format!("INVALID_SETTINGS: {error}"))?;
    if request_id.is_empty() || request_id.len() > 128 {
        return Err("INVALID_SETTINGS: request_id must be 1 to 128 characters".into());
    }
    let scope = match scope.as_str() {
        "whole" => ExportScope::Whole,
        "trimmed" => ExportScope::Trimmed,
        _ => return Err("INVALID_SETTINGS: scope must be whole or trimmed".into()),
    };
    let id = Uuid::parse_str(&cue_id).map_err(|_| "INVALID_SETTINGS: cue_id is not a UUID")?;
    let (snapshot, destination, replaced_source, plan, destination_existed, destination_revision) = {
        let ws = state.workspace.lock().map_err(|error| error.to_string())?;
        let snapshot = capture_export_snapshot(&ws, id, scope)?;
        let destination = match destination_path.as_deref() {
            Some(path) if !path.trim().is_empty() => resolve_new_output_path(Path::new(path))?,
            Some(_) => return Err("INVALID_SETTINGS: destination_path is empty".into()),
            None => snapshot.source_path.clone(),
        };
        let replaced_source = same_path(&destination, &snapshot.source_path);
        if destination_path.is_some() && replaced_source {
            return Err("TARGET_SAME_SOURCE: choose Save file to replace the current source".into());
        }
        if scope == ExportScope::Trimmed && replaced_source {
            return Err("FRAGMENT_REQUIRES_SAVE_AS: a trimmed fragment cannot replace the whole source".into());
        }
        if !destination.is_file() && destination.exists() {
            return Err("OUTPUT_FAILED: destination is not a regular file".into());
        }
        let destination_existed = destination.exists();
        let destination_revision = if destination_existed {
            Some(media_source_revision(&destination, None).ok_or("OUTPUT_FAILED: destination revision is unavailable")?)
        } else { None };
        if !replaced_source && destination.exists() && referenced_by_workspace(&ws, &destination, snapshot.project_dir.as_deref()) {
            return Err("TARGET_REFERENCED: choose a new name; this file is used by a cue".into());
        }
        let extension = destination.extension().and_then(OsStr::to_str).unwrap_or_default();
        let plan = ExportCodecPlan::for_extension(extension, snapshot.cue_type == CueType::Video, scope == ExportScope::Trimmed)?;
        if replaced_source && plan.lossy_audio && !allow_overwrite {
            return Err("LOSSY_OVERWRITE_CONFIRMATION_REQUIRED: replacing this lossy format requires confirmation".into());
        }
        if destination.exists() && !allow_overwrite {
            return Err("OVERWRITE_CONFIRMATION_REQUIRED: confirm replacing the destination file".into());
        }
        if replaced_source {
            validate_overwrite_aliases(&state, &ws, &snapshot)?;
        }
        (snapshot, destination, replaced_source, plan, destination_existed, destination_revision)
    };

    let cancel = {
        let mut active = requests().lock().map_err(|_| "ANALYSIS_FAILED: cancellation registry unavailable")?;
        if !active.is_empty() {
            return Err("ANALYSIS_BUSY: another normalization operation is running".into());
        }
        let token = Arc::new(AtomicBool::new(false));
        active.insert(request_id.clone(), token.clone());
        token
    };
    let request_key = request_id;
    let _request_guard = RequestGuard(request_key);
    let worker_snapshot = snapshot.clone();
    let worker_destination = destination.clone();
    let worker_options = options.clone();
    let worker_plan = plan.clone();
    let worker_replaced_source = replaced_source;
    let worker_cancel = cancel.clone();
    let worker_result = tauri::async_runtime::spawn_blocking(move || {
        prepare_export(&worker_snapshot, &worker_destination, &worker_plan, worker_replaced_source, worker_options, worker_cancel)
    }).await;
    let prepared = worker_result.map_err(|error| format!("ANALYSIS_FAILED: export worker failed: {error}"))??;

    let registry = state.registry.lock().map_err(|error| error.to_string())?;
    let mut ws = state.workspace.lock().map_err(|error| error.to_string())?;
    validate_current_source(&ws, &snapshot, scope)?;
    validate_destination_snapshot(&destination, destination_existed, destination_revision.as_deref())?;
    if replaced_source {
        validate_overwrite_aliases(&state, &ws, &snapshot)?;
    } else if referenced_by_workspace(&ws, &destination, snapshot.project_dir.as_deref()) {
        return Err("TARGET_REFERENCED: choose a new name; this file is used by a cue".into());
    }
    if cancel.load(Ordering::Acquire) {
        let _ = fs::remove_file(&prepared.temp_path);
        return Err("CANCELLED: export was cancelled before commit".into());
    }

    let mut replacements = Vec::new();
    let result = if replaced_source {
        for alias in snapshot.aliases.iter().filter(|alias| matches!(alias.cue_type, CueType::Audio | CueType::Video)) {
            let mut json = alias.serialized.clone();
            json["normalization"] = serde_json::Value::Null;
            let cue = registry.from_json(json).map_err(|error| format!("ANALYSIS_FAILED: could not rebuild cue {}: {error}", alias.cue_id))?;
            replacements.push((alias.list_id, alias.cue_id, cue));
        }
        for (list_id, alias_id, _) in &replacements {
            let exists = ws.cue_lists.iter().find(|list| list.id == *list_id)
                .and_then(|list| list.get_recursive(alias_id)).is_some();
            if !exists {
                let _ = fs::remove_file(&prepared.temp_path);
                return Err("STALE_SOURCE: a cue alias changed before the media commit".into());
            }
        }
        // Final cancellation check is before the atomic filesystem operation.
        if cancel.load(Ordering::Acquire) {
            let _ = fs::remove_file(&prepared.temp_path);
            return Err("CANCELLED: export was cancelled before commit".into());
        }
        let preview = state.preview_session.lock().map_err(|error| error.to_string())?;
        if preview.is_some() {
            let _ = fs::remove_file(&prepared.temp_path);
            return Err("ACTIVE_ALIAS: stop headphone preview before replacing this source".into());
        }
        validate_current_source(&ws, &snapshot, scope)?;
        validate_destination_snapshot(&destination, destination_existed, destination_revision.as_deref())?;
        if cancel.load(Ordering::Acquire) {
            let _ = fs::remove_file(&prepared.temp_path);
            return Err("CANCELLED: export was cancelled before commit".into());
        }
        state.preview_generation.fetch_add(1, Ordering::SeqCst);
        let backup = atomic_install(&prepared.temp_path, &destination, true, destination_existed, destination_revision.as_deref())?;
        let mut by_list = HashMap::<Uuid, HashMap<Uuid, Box<dyn crate::cue::traits::Cue>>>::new();
        let mut updated_cue_ids = Vec::new();
        for (list_id, alias_id, mut cue) in replacements {
            cue.accept_preloaded_stream(
                snapshot.source_path.clone(),
                prepared.audio_channels,
                prepared.sample_rate,
                prepared.duration_seconds.map(Duration::from_secs_f64),
            );
            if let Some(duration) = prepared.duration_seconds {
                cue.set_runtime_duration(Duration::from_secs_f64(duration));
            }
            by_list.entry(list_id).or_default().insert(alias_id, cue);
            updated_cue_ids.push(alias_id.to_string());
        }
        // Every key was resolved immediately before the atomic replacement,
        // while this workspace lock remained held. This batch walk has no
        // fallible branch after the source file commit.
        for list in &mut ws.cue_lists {
            if let Some(replacements) = by_list.get_mut(&list.id) {
                replace_cues_recursive_batch(&mut list.cues, replacements);
            }
        }
        debug_assert!(by_list.values().all(|replacements| replacements.is_empty()));
        ws.mark_modified();
        if let Some(backup) = backup { let _ = fs::remove_file(backup); }
        if let Ok(mut cache) = state.media_metadata.lock() { cache.invalidate_path(&destination); }
        drop(preview);
        let _ = app_handle.emit("workspace-modified", serde_json::json!({}));
        Ok(AudioNormalizationExportResult {
            output_path: destination.to_string_lossy().into_owned(),
            replaced_source: true,
            gain_db: prepared.profile.gain_db,
            measured_lufs: prepared.profile.measured_lufs,
            limited: prepared.profile.limited,
            updated_cue_ids,
        })
    } else {
        validate_current_source(&ws, &snapshot, scope)?;
        validate_destination_snapshot(&destination, destination_existed, destination_revision.as_deref())?;
        if cancel.load(Ordering::Acquire) {
            let _ = fs::remove_file(&prepared.temp_path);
            return Err("CANCELLED: export was cancelled before commit".into());
        }
        let backup = atomic_install(&prepared.temp_path, &destination, allow_overwrite, destination_existed, destination_revision.as_deref())?;
        if let Some(backup) = backup { let _ = fs::remove_file(backup); }
        Ok(AudioNormalizationExportResult {
            output_path: destination.to_string_lossy().into_owned(),
            replaced_source: false,
            gain_db: prepared.profile.gain_db,
            measured_lufs: prepared.profile.measured_lufs,
            limited: prepared.profile.limited,
            updated_cue_ids: Vec::new(),
        })
    };
    drop(ws);
    drop(registry);
    result
}

fn capture_export_snapshot(
    workspace: &crate::show::Workspace,
    cue_id: Uuid,
    scope: ExportScope,
) -> Result<ExportSnapshot, String> {
    let cue = workspace.active_cue_list()
        .and_then(|list| list.get_recursive(&cue_id))
        .ok_or("STALE_SOURCE: cue was removed")?;
    if !matches!(cue.cue_type(), CueType::Audio | CueType::Video) {
        return Err("INVALID_SETTINGS: normalization export is available for Audio and Video cues".into());
    }
    let stored_path = cue.media_file_path().ok_or("INVALID_SETTINGS: cue has no media file")?;
    let project_dir = workspace.file_path.as_deref().and_then(Path::parent).map(Path::to_path_buf);
    let source_path = resolve_media_path(stored_path, project_dir.as_deref())
        .canonicalize().map_err(|error| format!("STALE_SOURCE: media file could not be resolved: {error}"))?;
    let source_revision = media_source_revision(&source_path, project_dir.as_deref())
        .ok_or("STALE_SOURCE: media file revision is unavailable")?;
    let serialized = cue.serialize();
    let trim_start_ms = serialized.get("start_time_ms").and_then(serde_json::Value::as_u64);
    let trim_end_ms = serialized.get("end_time_ms").and_then(serde_json::Value::as_u64);
    if scope == ExportScope::Trimmed {
        if trim_start_ms.zip(trim_end_ms).is_some_and(|(start, end)| start >= end) {
            return Err("INVALID_SETTINGS: cue trim range is empty".into());
        }
    }
    let aliases = collect_media_aliases(workspace, &source_path, project_dir.as_deref());
    Ok(ExportSnapshot {
        cue_id,
        cue_type: cue.cue_type(),
        source_path,
        project_dir: project_dir.clone(),
        source_revision,
        trim_start_ms,
        trim_end_ms,
        export_start_ms: (scope == ExportScope::Trimmed).then_some(trim_start_ms).flatten(),
        export_end_ms: (scope == ExportScope::Trimmed).then_some(trim_end_ms).flatten(),
        cache_scope: workspace.media_cache_scope(),
        aliases,
    })
}

fn resolve_media_path(path: &Path, project_dir: Option<&Path>) -> PathBuf {
    if path.is_absolute() { path.to_path_buf() }
    else { project_dir.map(|base| base.join(path)).unwrap_or_else(|| path.to_path_buf()) }
}

fn resolve_new_output_path(path: &Path) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or("OUTPUT_FAILED: destination has no parent directory")?;
    if !parent.is_dir() { return Err("OUTPUT_FAILED: destination folder does not exist".into()); }
    let name = path.file_name().filter(|name| !name.is_empty()).ok_or("OUTPUT_FAILED: destination has no filename")?;
    let parent = parent.canonicalize().map_err(|error| format!("OUTPUT_FAILED: destination folder cannot be resolved: {error}"))?;
    let destination = parent.join(name);
    if destination.exists() {
        destination.canonicalize().map_err(|error| format!("OUTPUT_FAILED: existing destination cannot be resolved: {error}"))
    } else {
        Ok(destination)
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    { left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy()) }
    #[cfg(not(windows))]
    { left == right }
}

fn collect_media_aliases(
    workspace: &crate::show::Workspace,
    wanted_path: &Path,
    project_dir: Option<&Path>,
) -> Vec<AliasSnapshot> {
    fn walk(
        cues: &[Box<dyn crate::cue::traits::Cue>],
        list_id: Uuid,
        project_dir: Option<&Path>,
        wanted_path: &Path,
        parent_active: bool,
        aliases: &mut Vec<AliasSnapshot>,
    ) {
        for cue in cues {
            let active = parent_active || cue.is_running() || cue.is_paused() || cue.is_preloaded_or_loading();
            if let Some(path) = cue.media_file_path() {
                let resolved = resolve_media_path(path, project_dir).canonicalize().ok();
                if resolved.as_deref().is_some_and(|path| same_path(path, wanted_path)) {
                    aliases.push(AliasSnapshot {
                        list_id,
                        cue_id: cue.id(),
                        cue_type: cue.cue_type(),
                        path: resolved.unwrap_or_default(),
                        serialized: cue.serialize(),
                        active,
                    });
                }
            }
            if let Some(children) = cue.child_cues() {
                walk(children, list_id, project_dir, wanted_path, active, aliases);
            }
        }
    }
    let mut aliases = Vec::new();
    for list in &workspace.cue_lists {
        walk(&list.cues, list.id, project_dir, wanted_path, false, &mut aliases);
    }
    aliases.sort_by_key(|alias| (alias.list_id, alias.cue_id));
    aliases
}

fn replace_cues_recursive_batch(
    cues: &mut Vec<Box<dyn crate::cue::traits::Cue>>,
    replacements: &mut HashMap<Uuid, Box<dyn crate::cue::traits::Cue>>,
) {
    for cue in cues.iter_mut() {
        if let Some(replacement) = replacements.remove(&cue.id()) {
            *cue = replacement;
        } else if let Some(children) = cue.child_cues_mut() {
            replace_cues_recursive_batch(children, replacements);
        }
    }
}

fn referenced_by_workspace(workspace: &crate::show::Workspace, path: &Path, project_dir: Option<&Path>) -> bool {
    workspace.cue_lists.iter().any(|list| {
        fn walk(cues: &[Box<dyn crate::cue::traits::Cue>], path: &Path, base: Option<&Path>) -> bool {
            cues.iter().any(|cue| {
                cue.media_file_path().is_some_and(|source| {
                    resolve_media_path(source, base).canonicalize().ok().is_some_and(|resolved| same_path(&resolved, path))
                }) || cue.child_cues().is_some_and(|children| walk(children, path, base))
            })
        }
        walk(&list.cues, path, project_dir)
    })
}

fn validate_current_source(
    workspace: &crate::show::Workspace,
    snapshot: &ExportSnapshot,
    scope: ExportScope,
) -> Result<(), String> {
    let cue = workspace.active_cue_list()
        .and_then(|list| list.get_recursive(&snapshot.cue_id))
        .ok_or("STALE_SOURCE: cue was removed during export")?;
    let stored = cue.media_file_path().ok_or("STALE_SOURCE: cue media was removed during export")?;
    let project_dir = workspace.file_path.as_deref().and_then(Path::parent);
    let current_path = resolve_media_path(stored, project_dir).canonicalize()
        .map_err(|_| "STALE_SOURCE: source media is no longer available")?;
    let revision = media_source_revision(&current_path, project_dir)
        .ok_or("STALE_SOURCE: current media revision is unavailable")?;
    let json = cue.serialize();
    let trim_start = json.get("start_time_ms").and_then(serde_json::Value::as_u64);
    let trim_end = json.get("end_time_ms").and_then(serde_json::Value::as_u64);
    if cue.cue_type() != snapshot.cue_type || !same_path(&current_path, &snapshot.source_path) || revision != snapshot.source_revision {
        return Err("STALE_SOURCE: cue media changed during export".into());
    }
    if scope == ExportScope::Trimmed && (trim_start != snapshot.trim_start_ms || trim_end != snapshot.trim_end_ms) {
        return Err("STALE_SOURCE: cue trim changed during export".into());
    }
    Ok(())
}

fn validate_destination_snapshot(
    destination: &Path,
    expected_exists: bool,
    expected_revision: Option<&str>,
) -> Result<(), String> {
    let exists = destination.exists();
    if exists != expected_exists {
        return Err("TARGET_CHANGED: destination existence changed during export; choose it again".into());
    }
    if expected_exists {
        let current = media_source_revision(destination, None).ok_or("TARGET_CHANGED: destination is no longer a regular file")?;
        if Some(current.as_str()) != expected_revision {
            return Err("TARGET_CHANGED: destination file changed during export; confirm it again".into());
        }
    }
    Ok(())
}

fn validate_overwrite_aliases(
    state: &AppState,
    workspace: &crate::show::Workspace,
    snapshot: &ExportSnapshot,
) -> Result<(), String> {
    let current = collect_media_aliases(workspace, &snapshot.source_path, snapshot.project_dir.as_deref());
    if current.iter().any(|alias| alias.active) {
        return Err("ACTIVE_ALIAS: stop the cue and its active or preloaded Group, Number, or Playlist before replacing this source".into());
    }
    if current != snapshot.aliases {
        return Err("STALE_SOURCE: cue references or authored settings changed during export".into());
    }
    let loading = state.loading_cues.lock().map_err(|_| "ANALYSIS_FAILED: cue loading state is unavailable")?;
    if current.iter().any(|alias| loading.contains(&alias.cue_id))
        || media_alias_has_loading_ancestor(workspace, &snapshot.source_path, snapshot.project_dir.as_deref(), &loading)
    {
        return Err("ACTIVE_ALIAS: wait for media loading to finish before replacing this source".into());
    }
    if state.preview_session.lock().map_err(|_| "ANALYSIS_FAILED: preview state is unavailable")?.is_some() {
        return Err("ACTIVE_ALIAS: stop headphone preview before replacing this source".into());
    }
    Ok(())
}

fn media_alias_has_loading_ancestor(
    workspace: &crate::show::Workspace,
    wanted_path: &Path,
    project_dir: Option<&Path>,
    loading: &std::collections::HashSet<Uuid>,
) -> bool {
    fn walk(cues: &[Box<dyn crate::cue::traits::Cue>], base: Option<&Path>, wanted: &Path, parent_loading: bool, loading: &std::collections::HashSet<Uuid>) -> bool {
        cues.iter().any(|cue| {
            let is_loading = parent_loading || loading.contains(&cue.id()) || cue.is_preloaded_or_loading();
            let matching_source = cue.media_file_path().is_some_and(|path| {
                resolve_media_path(path, base).canonicalize().ok().is_some_and(|resolved| same_path(&resolved, wanted))
            });
            (matching_source && is_loading)
                || cue.child_cues().is_some_and(|children| walk(children, base, wanted, is_loading, loading))
        })
    }
    workspace.cue_lists.iter().any(|list| walk(&list.cues, project_dir, wanted_path, false, loading))
}

struct PreparedExport {
    temp_path: PathBuf,
    profile: NormalizationProfile,
    audio_channels: u16,
    sample_rate: u32,
    duration_seconds: Option<f64>,
}

impl Drop for PreparedExport {
    fn drop(&mut self) { let _ = fs::remove_file(&self.temp_path); }
}

struct TempOutput(Option<PathBuf>);

impl Drop for TempOutput {
    fn drop(&mut self) {
        if let Some(path) = self.0.as_ref() { let _ = fs::remove_file(path); }
    }
}

fn prepare_export(
    snapshot: &ExportSnapshot,
    destination: &Path,
    plan: &ExportCodecPlan,
    replacing_source: bool,
    options: NormalizationOptions,
    cancel: Arc<AtomicBool>,
) -> Result<PreparedExport, String> {
    let ffmpeg = find_ffmpeg_runtime().ok_or("MISSING_RUNTIME: verified FFmpeg runtime was not found")?;
    let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let start_ms = snapshot.export_start_ms;
    let end_ms = snapshot.export_end_ms;
    let profile = analyze_blocking(
        &snapshot.source_path,
        snapshot.project_dir.as_deref(),
        snapshot.source_revision.clone(),
        start_ms,
        end_ms,
        1.0,
        options,
        snapshot.cache_scope.clone(),
        MeasurementChannels::All,
        cancel.clone(),
    )?;
    let source = probe_export_media(&ffprobe, &snapshot.source_path, &cancel)?;
    if snapshot.cue_type == CueType::Video && !source.streams.iter().any(|stream| stream.codec_type.as_deref() == Some("video")) {
        return Err("NO_VIDEO_TRACK: Video Cue source has no video stream".into());
    }
    let first_audio = source.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("audio"))
        .ok_or("NO_AUDIO_TRACK: source media has no audio stream")?;
    let audio_channels = first_audio.channels.unwrap_or(0);
    let sample_rate = first_audio.sample_rate.as_deref().and_then(|rate| rate.parse::<u32>().ok()).unwrap_or(0);
    if audio_channels == 0 || sample_rate == 0 {
        return Err("ANALYSIS_FAILED: source audio stream metadata is incomplete".into());
    }
    if start_ms.zip(end_ms).is_some_and(|(start, end)| start >= end) {
        return Err("INVALID_SETTINGS: selected trim range is empty".into());
    }
    let extension = destination.extension().and_then(OsStr::to_str).filter(|value| !value.is_empty())
        .ok_or("UNSUPPORTED_CONTAINER: destination needs a supported file extension")?;
    let temp_path = destination.with_file_name(format!(".qlisa-normalization-{}.{}", Uuid::new_v4(), extension));
    let mut temp_guard = TempOutput(Some(temp_path.clone()));
    let args = build_export_args(&snapshot.source_path, &temp_path, &source, plan, snapshot.cue_type == CueType::Video, replacing_source, start_ms, end_ms, profile.gain_db);
    let string_args: Vec<&str> = args.iter().map(String::as_str).collect();
    let render = run_managed(&ffmpeg, &string_args, &cancel, EXPORT_TIMEOUT);
    if let Err(error) = render {
        let _ = fs::remove_file(&temp_path);
        return Err(if error.starts_with("CANCELLED:") || error.starts_with("MISSING_RUNTIME:") { error } else { format!("RENDER_FAILED: FFmpeg could not render normalized media: {error}") });
    }
    if cancel.load(Ordering::Acquire) {
        let _ = fs::remove_file(&temp_path);
        return Err("CANCELLED: export was cancelled".into());
    }
    let output = match probe_export_media(&ffprobe, &temp_path, &cancel) {
        Ok(output) => output,
        Err(error) => { let _ = fs::remove_file(&temp_path); return Err(error); }
    };
    if let Err(error) = validate_export_output(&source, &output, plan, snapshot.cue_type == CueType::Video, replacing_source, start_ms, end_ms) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    let decode = run_managed(&ffmpeg, &[
        "-hide_banner", "-v", "error", "-xerror", "-i", temp_path.to_string_lossy().as_ref(), "-f", "null", "-",
    ], &cancel, EXPORT_TIMEOUT);
    if let Err(error) = decode {
        let _ = fs::remove_file(&temp_path);
        return Err(if error.starts_with("CANCELLED:") { error } else { format!("VALIDATION_FAILED: rendered media did not decode: {error}") });
    }
    let current_revision = media_source_revision(&snapshot.source_path, snapshot.project_dir.as_deref())
        .ok_or("STALE_SOURCE: source disappeared after rendering")?;
    if current_revision != snapshot.source_revision {
        let _ = fs::remove_file(&temp_path);
        return Err("STALE_SOURCE: source file changed during render".into());
    }
    let output_audio = output.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("audio"))
        .ok_or("VALIDATION_FAILED: rendered file has no audio stream")?;
    let output_channels = output_audio.channels.unwrap_or(audio_channels);
    let output_rate = output_audio.sample_rate.as_deref().and_then(|value| value.parse::<u32>().ok()).unwrap_or(sample_rate);
    Ok(PreparedExport {
        temp_path: temp_guard.0.take().expect("temporary output path is present"),
        profile,
        audio_channels: output_channels,
        sample_rate: output_rate,
        duration_seconds: media_duration(&output),
    })
}

fn probe_export_media(ffprobe: &Path, path: &Path, cancel: &AtomicBool) -> Result<ProbeOutput, String> {
    let output = run_managed(ffprobe, &[
        "-v", "error", "-show_entries",
        "stream=codec_type,codec_name,channels,sample_rate,duration:stream_disposition=attached_pic:format=duration",
        "-of", "json", path.to_string_lossy().as_ref(),
    ], cancel, Duration::from_secs(60))?;
    serde_json::from_slice(&output.stdout).map_err(|error| format!("VALIDATION_FAILED: ffprobe returned invalid metadata: {error}"))
}

fn media_duration(probe: &ProbeOutput) -> Option<f64> {
    probe.format.as_ref().and_then(|format| format.duration.as_deref())
        .and_then(|value| value.parse::<f64>().ok()).filter(|value| value.is_finite() && *value > 0.0)
        .or_else(|| probe.streams.iter().filter_map(|stream| stream.duration.as_deref())
            .filter_map(|value| value.parse::<f64>().ok()).find(|value| value.is_finite() && *value > 0.0))
}

fn build_export_args(
    source_path: &Path,
    temp_path: &Path,
    source: &ProbeOutput,
    plan: &ExportCodecPlan,
    is_video: bool,
    preserve_all_streams: bool,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    gain_db: f64,
) -> Vec<String> {
    let mut args = vec![
        "-hide_banner".into(), "-loglevel".into(), "error".into(), "-progress".into(), "pipe:1".into(),
        "-nostats".into(), "-y".into(), "-i".into(), source_path.to_string_lossy().into_owned(),
    ];
    if preserve_all_streams {
        args.extend(["-map".into(), "0".into(), "-c".into(), "copy".into()]);
    } else if is_video {
        args.extend(["-map".into(), "0:v:0".into()]);
    } else {
        args.extend(["-vn".into()]);
    }
    if !preserve_all_streams {
        args.extend(["-map".into(), "0:a:0".into()]);
    }
    args.extend(["-map_metadata".into(), "0".into(), "-map_chapters".into(), "0".into()]);
    let mut audio_output_index = 1_u32;
    if !preserve_all_streams && start_ms.is_none() && end_ms.is_none() {
        let mut input_audio_index = 0_u32;
        for stream in source.streams.iter().filter(|stream| stream.codec_type.as_deref() == Some("audio")) {
            if input_audio_index > 0 && stream.codec_name.as_deref().is_some_and(|codec| plan.can_copy_audio_codec(codec)) {
                args.extend(["-map".into(), format!("0:a:{input_audio_index}")]);
                args.extend([format!("-c:a:{audio_output_index}"), "copy".into()]);
                audio_output_index += 1;
            }
            input_audio_index += 1;
        }
    }
    if is_video {
        if start_ms.is_some() || end_ms.is_some() {
            let start = start_ms.unwrap_or(0) as f64 / 1000.0;
            let end = end_ms.map(|value| value as f64 / 1000.0);
            let trim = match end {
                Some(end) => format!("trim=start={start:.3}:end={end:.3},setpts=PTS-STARTPTS"),
                None => format!("trim=start={start:.3},setpts=PTS-STARTPTS"),
            };
            args.extend(["-vf".into(), trim]);
            args.extend(["-c:v".into(), "libx264".into(), "-preset".into(), "medium".into(), "-crf".into(), "18".into(), "-pix_fmt".into(), "yuv420p".into()]);
        } else if !preserve_all_streams {
            args.extend(["-c:v".into(), "copy".into()]);
        }
    }
    let audio_filter = match (start_ms, end_ms) {
        (Some(start), Some(end)) => format!("atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS,volume={gain_db:.6}dB", start as f64 / 1000.0, end as f64 / 1000.0),
        (Some(start), None) => format!("atrim=start={:.3},asetpts=PTS-STARTPTS,volume={gain_db:.6}dB", start as f64 / 1000.0),
        (None, Some(end)) => format!("atrim=end={:.3},asetpts=PTS-STARTPTS,volume={gain_db:.6}dB", end as f64 / 1000.0),
        (None, None) => format!("volume={gain_db:.6}dB"),
    };
    args.extend(["-filter:a:0".into(), audio_filter, "-c:a:0".into(), plan.audio_encoder.into()]);
    args.extend(plan.audio_encoder_args.iter().map(|part| (*part).to_string()));
    if matches!(plan.container, ExportContainer::Mp4 | ExportContainer::Mov) { args.extend(["-movflags".into(), "+faststart".into()]); }
    args.extend(["-f".into(), plan.muxer_name().into(), temp_path.to_string_lossy().into_owned()]);
    args
}

fn validate_export_output(
    source: &ProbeOutput,
    output: &ProbeOutput,
    plan: &ExportCodecPlan,
    is_video: bool,
    preserve_all_streams: bool,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
) -> Result<(), String> {
    let output_audio = output.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("audio"))
        .ok_or("VALIDATION_FAILED: rendered file has no audio stream")?;
    if output_audio.codec_name.as_deref() != Some(plan.output_audio_codec) {
        return Err(format!("VALIDATION_FAILED: rendered audio codec was {:?}, expected {}", output_audio.codec_name, plan.output_audio_codec));
    }
    let source_audio = source.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("audio"))
        .ok_or("NO_AUDIO_TRACK: source media has no audio stream")?;
    if output_audio.channels != source_audio.channels || output_audio.sample_rate != source_audio.sample_rate {
        return Err("VALIDATION_FAILED: export changed the source audio channel count or sample rate".into());
    }
    if preserve_all_streams {
        if source.streams.len() != output.streams.len() {
            return Err("VALIDATION_FAILED: overwrite changed the number of source streams".into());
        }
        let mut first_audio_seen = false;
        for (source_stream, output_stream) in source.streams.iter().zip(&output.streams) {
            if source_stream.codec_type != output_stream.codec_type {
                return Err("VALIDATION_FAILED: overwrite changed source stream types".into());
            }
            let normalized_audio = !first_audio_seen && source_stream.codec_type.as_deref() == Some("audio");
            if source_stream.codec_type.as_deref() == Some("audio") { first_audio_seen = true; }
            let expected_codec = if normalized_audio { plan.output_audio_codec } else { source_stream.codec_name.as_deref().unwrap_or("") };
            if output_stream.codec_name.as_deref() != Some(expected_codec) {
                return Err("VALIDATION_FAILED: overwrite dropped or changed an unprocessed stream".into());
            }
            let source_attached = source_stream.disposition.as_ref().and_then(|d| d.attached_pic).unwrap_or(0);
            let output_attached = output_stream.disposition.as_ref().and_then(|d| d.attached_pic).unwrap_or(0);
            if source_attached != output_attached {
                return Err("VALIDATION_FAILED: overwrite changed an attached cover-image stream".into());
            }
        }
    }
    if is_video {
        let source_video = source.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("video"))
            .ok_or("NO_VIDEO_TRACK: source media has no video stream")?;
        let output_video = output.streams.iter().find(|stream| stream.codec_type.as_deref() == Some("video"))
            .ok_or("VALIDATION_FAILED: rendered file has no video stream")?;
        let expected_codec = if plan.video_encoder.is_some() { "h264" } else { source_video.codec_name.as_deref().unwrap_or("") };
        if output_video.codec_name.as_deref() != Some(expected_codec) {
            return Err("VALIDATION_FAILED: rendered video stream codec does not match the selected export mode".into());
        }
    }
    let source_duration = media_duration(source).ok_or("VALIDATION_FAILED: source duration is unavailable")?;
    let output_duration = media_duration(output).ok_or("VALIDATION_FAILED: output duration is unavailable")?;
    let expected_duration = if start_ms.is_some() || end_ms.is_some() {
        let start = (start_ms.unwrap_or(0) as f64 / 1000.0).min(source_duration);
        let end = end_ms.map(|value| value as f64 / 1000.0).unwrap_or(source_duration).min(source_duration);
        (end - start).max(0.0)
    } else { source_duration };
    if (output_duration - expected_duration).abs() > 0.20_f64.max(expected_duration * 0.01) {
        return Err(format!("VALIDATION_FAILED: output duration {:.3}s does not match expected {:.3}s", output_duration, expected_duration));
    }
    Ok(())
}

fn atomic_install(
    staged: &Path,
    destination: &Path,
    allow_overwrite: bool,
    expected_exists: bool,
    expected_revision: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    if !staged.is_file() { return Err("OUTPUT_FAILED: staged media file is missing".into()); }
    fs::OpenOptions::new().read(true).write(true).open(staged)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("OUTPUT_FAILED: could not flush staged media before commit: {error}"))?;
    validate_destination_snapshot(destination, expected_exists, expected_revision)?;
    let backup = if expected_exists {
        if !allow_overwrite { return Err("OVERWRITE_CONFIRMATION_REQUIRED: destination file already exists".into()); }
        Some(destination.with_file_name(format!(".qlisa-normalization-backup-{}", Uuid::new_v4())))
    } else { None };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let from: Vec<u16> = staged.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = destination.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = unsafe {
            if let Some(backup_path) = backup.as_ref() {
                let backup_wide: Vec<u16> = backup_path.as_os_str().encode_wide().chain(Some(0)).collect();
                windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                    to.as_ptr(), from.as_ptr(), backup_wide.as_ptr(),
                    0, std::ptr::null(), std::ptr::null(),
                )
            } else {
                windows_sys::Win32::Storage::FileSystem::MoveFileExW(
                    from.as_ptr(), to.as_ptr(), windows_sys::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH,
                )
            }
        };
        if ok == 0 {
            let error = std::io::Error::last_os_error();
            if let Some(backup_path) = backup.as_ref().filter(|path| path.exists()) {
                if !destination.exists() {
                    if let Err(restore_error) = restore_backup_without_replacing_destination(destination, backup_path) {
                        return Err(format!("OUTPUT_FAILED: atomic replacement failed ({error}); original remains in backup {} because recovery failed: {restore_error}", backup_path.display()));
                    }
                } else {
                    return Err(format!("OUTPUT_FAILED: atomic replacement failed ({error}); original backup was preserved at {}", backup_path.display()));
                }
            }
            return Err(format!("OUTPUT_FAILED: atomic file replacement failed: {error}"));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(backup_path) = backup.as_ref() {
            fs::copy(destination, backup_path).map_err(|error| format!("OUTPUT_FAILED: could not back up existing destination: {error}"))?;
            if let Err(error) = fs::rename(staged, destination) {
                let _ = fs::remove_file(backup_path);
                return Err(format!("OUTPUT_FAILED: atomic file replacement failed: {error}"));
            }
        } else {
            fs::hard_link(staged, destination).map_err(|error| format!("OUTPUT_FAILED: could not install new output: {error}"))?;
            fs::remove_file(staged).map_err(|error| format!("OUTPUT_FAILED: could not finalize new output: {error}"))?;
        }
    }
    Ok(backup)
}

fn restore_backup_without_replacing_destination(destination: &Path, backup: &Path) -> Result<(), String> {
    if destination.exists() {
        return Err("destination now exists; refusing to replace it".into());
    }
    if !backup.is_file() {
        return Err("original backup is missing".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let from: Vec<u16> = backup.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = destination.as_os_str().encode_wide().chain(Some(0)).collect();
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::MoveFileExW(from.as_ptr(), to.as_ptr(), 0)
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    #[cfg(not(windows))]
    {
        fs::hard_link(backup, destination).map_err(|error| error.to_string())?;
        fs::remove_file(backup).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct ProbeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    channels: Option<u16>,
    sample_rate: Option<String>,
    duration: Option<String>,
    disposition: Option<ProbeDisposition>,
}

#[derive(Deserialize)]
struct ProbeDisposition {
    attached_pic: Option<u8>,
}

#[derive(Deserialize)]
struct ProbeOutput {
    streams: Vec<ProbeStream>,
    format: Option<ProbeFormat>,
}

#[derive(Deserialize)]
struct ProbeFormat {
    duration: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MeasurementChannels {
    Playback,
    All,
}

impl MeasurementChannels {
    fn cache_key(self) -> &'static str {
        match self {
            Self::Playback => "playback_channels",
            Self::All => "all_source_channels",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ExportScope {
    Whole,
    Trimmed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioNormalizationExportResult {
    pub output_path: String,
    pub replaced_source: bool,
    pub gain_db: f64,
    pub measured_lufs: Option<f64>,
    pub limited: bool,
    pub updated_cue_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct AliasSnapshot {
    list_id: Uuid,
    cue_id: Uuid,
    cue_type: CueType,
    path: PathBuf,
    serialized: serde_json::Value,
    active: bool,
}

#[derive(Debug, Clone)]
struct ExportSnapshot {
    cue_id: Uuid,
    cue_type: CueType,
    source_path: PathBuf,
    project_dir: Option<PathBuf>,
    source_revision: String,
    trim_start_ms: Option<u64>,
    trim_end_ms: Option<u64>,
    export_start_ms: Option<u64>,
    export_end_ms: Option<u64>,
    cache_scope: crate::engine::media_cache::CacheScope,
    aliases: Vec<AliasSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExportContainer {
    Wav,
    Flac,
    Aiff,
    Mp3,
    Aac,
    Mp4,
    Mov,
    Matroska,
    Webm,
    Ogg,
    Avi,
    MpegTs,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExportCodecPlan {
    container: ExportContainer,
    audio_encoder: &'static str,
    output_audio_codec: &'static str,
    audio_encoder_args: &'static [&'static str],
    lossy_audio: bool,
    video_encoder: Option<&'static str>,
}

impl ExportCodecPlan {
    fn for_extension(extension: &str, is_video: bool, trimmed: bool) -> Result<Self, String> {
        let extension = extension.to_ascii_lowercase();
        if is_video && !matches!(extension.as_str(), "mp4" | "m4v" | "mov" | "mkv" | "webm" | "avi" | "mts" | "m2ts") {
            return Err(format!("UNSUPPORTED_CONTAINER: video export does not support .{extension}; use Save As MKV"));
        }
        if !is_video && matches!(extension.as_str(), "avi" | "mts" | "m2ts") {
            return Err(format!("UNSUPPORTED_CONTAINER: audio export does not support .{extension}; use Save As WAV"));
        }
        let (container, audio_encoder, output_audio_codec, audio_encoder_args, lossy_audio) = match extension.as_str() {
            "wav" => (ExportContainer::Wav, "pcm_s24le", "pcm_s24le", &[][..], false),
            "flac" => (ExportContainer::Flac, "flac", "flac", &["-compression_level", "8"][..], false),
            "aif" | "aiff" | "aifc" => (ExportContainer::Aiff, "pcm_s24be", "pcm_s24be", &[][..], false),
            "mp3" => (ExportContainer::Mp3, "libmp3lame", "mp3", &["-q:a", "0"][..], true),
            "aac" => (ExportContainer::Aac, "aac", "aac", &["-b:a", "320k"][..], true),
            "m4a" | "mp4" | "m4v" => (ExportContainer::Mp4, "aac", "aac", &["-b:a", "320k"][..], true),
            "mov" => (ExportContainer::Mov, "aac", "aac", &["-b:a", "320k"][..], true),
            "mkv" => (ExportContainer::Matroska, "flac", "flac", &[][..], false),
            "ogg" if !is_video => (ExportContainer::Ogg, "libvorbis", "vorbis", &["-q:a", "10"][..], true),
            "webm" => (ExportContainer::Webm, "libopus", "opus", &["-b:a", "256k"][..], true),
            "avi" if is_video => (ExportContainer::Avi, "pcm_s24le", "pcm_s24le", &[][..], false),
            "mts" | "m2ts" if is_video => (ExportContainer::MpegTs, "aac", "aac", &["-b:a", "320k"][..], true),
            _ => return Err(format!("UNSUPPORTED_CONTAINER: normalization export does not support .{extension}; use Save As WAV or MKV")),
        };
        if trimmed && is_video && !matches!(container, ExportContainer::Mp4 | ExportContainer::Mov | ExportContainer::Matroska) {
            return Err("UNSUPPORTED_CONTAINER: trimmed video export supports MP4, MOV, or MKV; use Save As".into());
        }
        Ok(Self {
            container,
            audio_encoder,
            output_audio_codec,
            audio_encoder_args,
            lossy_audio,
            video_encoder: (is_video && trimmed).then_some("libx264"),
        })
    }

    fn muxer_name(&self) -> &'static str {
        match self.container {
            ExportContainer::Wav => "wav",
            ExportContainer::Flac => "flac",
            ExportContainer::Aiff => "aiff",
            ExportContainer::Mp3 => "mp3",
            ExportContainer::Aac => "adts",
            ExportContainer::Mp4 => "mp4",
            ExportContainer::Mov => "mov",
            ExportContainer::Matroska => "matroska",
            ExportContainer::Webm => "webm",
            ExportContainer::Ogg => "ogg",
            ExportContainer::Avi => "avi",
            ExportContainer::MpegTs => "mpegts",
        }
    }

    fn can_copy_audio_codec(&self, codec: &str) -> bool {
        match self.container {
            ExportContainer::Matroska => matches!(codec, "aac" | "mp3" | "flac" | "vorbis" | "opus" | "ac3" | "eac3") || codec.starts_with("pcm_"),
            ExportContainer::Mp4 => matches!(codec, "aac" | "mp3" | "alac" | "ac3" | "eac3"),
            ExportContainer::Mov => matches!(codec, "aac" | "mp3" | "alac" | "ac3" | "eac3"),
            ExportContainer::Webm => matches!(codec, "opus" | "vorbis"),
            ExportContainer::Ogg => matches!(codec, "opus" | "vorbis"),
            ExportContainer::Wav => codec.starts_with("pcm_"),
            ExportContainer::Flac => codec == "flac",
            ExportContainer::Aiff => codec.starts_with("pcm_"),
            ExportContainer::Mp3 => codec == "mp3",
            ExportContainer::Aac => codec == "aac",
            ExportContainer::Avi => codec.starts_with("pcm_") || codec == "mp3",
            ExportContainer::MpegTs => matches!(codec, "aac" | "mp2" | "ac3"),
        }
    }
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
struct RawMeasurements {
    measured_peak_db: f64,
    measured_true_peak_db: f64,
    measured_lufs: Option<f64>,
}

impl RawMeasurements {
    fn validate(&self) -> bool {
        self.measured_peak_db.is_finite()
            && self.measured_true_peak_db.is_finite()
            && self.measured_lufs.is_none_or(f64::is_finite)
    }
}

fn analyze_blocking(
    path: &Path,
    project_dir: Option<&Path>,
    source_revision: String,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    rate: f64,
    options: NormalizationOptions,
    scope: crate::engine::media_cache::CacheScope,
    channels: MeasurementChannels,
    cancel: Arc<AtomicBool>,
) -> Result<NormalizationProfile, String> {
    if cancel.load(Ordering::Acquire) { return Err("CANCELLED: analysis was cancelled".into()); }
    let ffmpeg = find_ffmpeg_runtime().ok_or("MISSING_RUNTIME: verified FFmpeg runtime was not found")?;
    let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let params = serde_json::json!({ "version": 2, "start_ms": start_ms, "end_ms": end_ms, "rate": rate, "channels": channels.cache_key() }).to_string();
    let generation_error = Arc::new(Mutex::new(None::<String>));
    let generation_error_copy = generation_error.clone();
    if let Some(cached) = scope.get_or_generate_validated(
        path, "normalization-measurements-v2", &params, "json", |bytes| {
            serde_json::from_slice::<RawMeasurements>(bytes).is_ok_and(|raw| raw.validate())
        },
        || {
            match analyze_uncached(&ffmpeg, &ffprobe, path, project_dir, &source_revision, start_ms, end_ms, rate, channels, &cancel) {
                Ok(raw) => serde_json::to_vec(&raw).ok(),
                Err(error) => { if let Ok(mut slot) = generation_error_copy.lock() { *slot = Some(error); } None }
            }
        },
    ) {
        if cancel.load(Ordering::Acquire) { return Err("CANCELLED: analysis was cancelled".into()); }
        let raw: RawMeasurements = serde_json::from_slice(&cached)
            .map_err(|e| format!("ANALYSIS_FAILED: cached measurements are invalid: {e}"))?;
        let latest_revision = media_source_revision(path, project_dir).ok_or("STALE_SOURCE: media file is missing after analysis")?;
        if latest_revision != source_revision {
            return Err("STALE_SOURCE: media file changed during analysis".into());
        }
        let (gain_db, limited) = normalization::calculate_gain_db(
            &options, raw.measured_peak_db, raw.measured_true_peak_db, raw.measured_lufs,
        )?;
        return Ok(NormalizationProfile {
            enabled: true, mode: options.mode, target_db: options.target_db,
            peak_limit_db: options.peak_limit_db, gain_db,
            measured_peak_db: raw.measured_peak_db, measured_true_peak_db: raw.measured_true_peak_db,
            measured_lufs: raw.measured_lufs, source_revision, start_time_ms: start_ms,
            end_time_ms: end_ms, rate, limited,
        });
    }
    Err(generation_error.lock().ok().and_then(|mut error| error.take())
        .unwrap_or_else(|| "ANALYSIS_FAILED: could not generate or cache analysis".into()))
}

fn analyze_uncached(
    ffmpeg: &Path,
    ffprobe: &Path,
    path: &Path,
    project_dir: Option<&Path>,
    revision: &str,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    rate: f64,
    channels_mode: MeasurementChannels,
    cancel: &AtomicBool,
) -> Result<RawMeasurements, String> {
    let probe = run_managed(ffprobe, &[
        "-v", "error", "-select_streams", "a", "-show_entries", "stream=channels,sample_rate",
        "-of", "json", path.to_string_lossy().as_ref(),
    ], cancel, Duration::from_secs(20))?;
    let probe: ProbeOutput = serde_json::from_slice(&probe.stdout)
        .map_err(|e| format!("ANALYSIS_FAILED: ffprobe returned invalid stream data: {e}"))?;
    let stream = probe.streams.first().ok_or("NO_AUDIO_TRACK: media has no audio stream")?;
    let channels = stream.channels.unwrap_or(0);
    let sample_rate: u32 = stream.sample_rate.as_deref().unwrap_or("0").parse().unwrap_or(0);
    if channels == 0 || sample_rate == 0 { return Err("ANALYSIS_FAILED: audio stream metadata is incomplete".into()); }
    let mut source_filters = Vec::new();
    if let Some(start) = start_ms { source_filters.push(format!("atrim=start={:.3}", start as f64 / 1000.0)); }
    if let Some(end) = end_ms { source_filters.push(format!("atrim=end={:.3}", end as f64 / 1000.0)); }
    source_filters.push("asetpts=PTS-STARTPTS".into());
    if (rate - 1.0).abs() > f64::EPSILON {
        source_filters.push(format!("asetrate={:.6}*{}", sample_rate, rate));
        source_filters.push(format!("aresample={sample_rate}"));
    }
    if channels_mode == MeasurementChannels::Playback && channels > 2 {
        source_filters.push("pan=stereo|c0=c0|c1=c1".into());
    }
    source_filters.push("astats=metadata=1:reset=0".into());
    source_filters.push("ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-".into());
    // Keep EBU R128 on the authored sample rate. The following loudnorm filter
    // asks for 192 kHz and would otherwise insert a resampler before ebur128,
    // which shifts integrated loudness on transient-heavy material.
    source_filters.push(format!("aformat=sample_fmts=dbl:sample_rates={sample_rate}"));
    source_filters.push("ebur128=peak=true:metadata=1".into());
    source_filters.push("ametadata=mode=print:key=lavfi.r128.I:file=-".into());
    source_filters.push("loudnorm=I=-18:TP=-1:print_format=json".into());
    let filter = source_filters.join(",");
    let ffmpeg_output = run_managed(ffmpeg, &[
        "-hide_banner", "-nostats", "-v", "info", "-i", path.to_string_lossy().as_ref(),
        "-map", "0:a:0", "-vn", "-sn", "-dn", "-af", &filter, "-f", "null", "-",
    ], cancel, ANALYSIS_TIMEOUT)?;
    let stderr = String::from_utf8_lossy(&ffmpeg_output.stderr);
    let stdout = String::from_utf8_lossy(&ffmpeg_output.stdout);
    let measured_peak_db = stdout.lines().filter_map(|line| line.split("lavfi.astats.Overall.Peak_level=").nth(1))
        .filter_map(|value| value.trim().parse::<f64>().ok()).last()
        .ok_or("ANALYSIS_FAILED: FFmpeg did not return the astats floating sample-peak metadata")?;
    if !measured_peak_db.is_finite() { return Err("SILENT_AUDIO: selected audio segment is silent".into()); }

    let measured_lufs = stdout.lines().filter_map(|line| line.split("lavfi.r128.I=").nth(1))
        .filter_map(|value| value.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .last()
        .filter(|value| *value > -70.0);
    let loudnorm_json = last_json_object(&stderr)
        .ok_or("ANALYSIS_FAILED: FFmpeg did not return true-peak measurements")?;
    let measured_true_peak_db = loudnorm_json.get("input_tp").and_then(serde_json::Value::as_str)
        .and_then(|value| value.parse::<f64>().ok()).filter(|value| value.is_finite())
        .map(|true_peak| true_peak.max(measured_peak_db)).unwrap_or(measured_peak_db);
    let raw = RawMeasurements { measured_peak_db, measured_true_peak_db, measured_lufs };
    if !raw.validate() { return Err("ANALYSIS_FAILED: FFmpeg returned invalid measurements".into()); }
    let latest_revision = media_source_revision(path, project_dir).ok_or("STALE_SOURCE: media file is missing after analysis")?;
    if latest_revision != revision { return Err("STALE_SOURCE: media file changed during analysis".into()); }
    Ok(raw)
}

fn last_json_object(text: &str) -> Option<serde_json::Value> {
    let end = text.rfind('}')? + 1;
    let start = text[..end].rfind('{')?;
    serde_json::from_str(&text[start..end]).ok()
}

#[derive(Debug)]
struct ProcessOutput { stdout: Vec<u8>, stderr: Vec<u8> }

fn run_managed(executable: &Path, args: &[&str], cancel: &AtomicBool, timeout: Duration) -> Result<ProcessOutput, String> {
    let mut command = Command::new(executable);
    command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = spawn_managed_ffmpeg(&mut command)
        .map_err(|e| format!("MISSING_RUNTIME: could not start verified media runtime: {e}"))?;
    let stdout = child.stdout.take().ok_or("ANALYSIS_FAILED: stdout pipe unavailable")?;
    let stderr = child.stderr.take().ok_or("ANALYSIS_FAILED: stderr pipe unavailable")?;
    let stdout_capture = Arc::new(Mutex::new(Vec::new()));
    let stderr_capture = Arc::new(Mutex::new(Vec::new()));
    let out_thread = drain_bounded(stdout, stdout_capture.clone());
    let err_thread = drain_bounded(stderr, stderr_capture.clone());
    let deadline = Instant::now() + timeout;
    loop {
        if cancel.load(Ordering::Acquire) {
            let _ = child.kill(); let _ = child.wait();
            let _ = out_thread.join(); let _ = err_thread.join();
            return Err("CANCELLED: analysis was cancelled".into());
        }
        if Instant::now() >= deadline {
            let _ = child.kill(); let _ = child.wait();
            let _ = out_thread.join(); let _ = err_thread.join();
            return Err("ANALYSIS_FAILED: media analysis timed out".into());
        }
        match child.try_wait().map_err(|e| format!("ANALYSIS_FAILED: could not poll media runtime: {e}"))? {
            Some(status) => {
                let _ = out_thread.join(); let _ = err_thread.join();
                let stdout = stdout_capture.lock().map_err(|_| "ANALYSIS_FAILED: stdout capture unavailable")?.clone();
                let stderr = stderr_capture.lock().map_err(|_| "ANALYSIS_FAILED: stderr capture unavailable")?.clone();
                if !status.success() {
                    return Err(format!("ANALYSIS_FAILED: media analysis failed ({status}): {}", String::from_utf8_lossy(&stderr)));
                }
                return Ok(ProcessOutput { stdout, stderr });
            }
            None => thread::sleep(Duration::from_millis(25)),
        }
    }
}

fn drain_bounded<R: Read + Send + 'static>(mut reader: R, capture: Arc<Mutex<Vec<u8>>>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(count) = reader.read(&mut chunk) {
            if count == 0 { break; }
            if let Ok(mut bytes) = capture.lock() {
                bytes.extend_from_slice(&chunk[..count]);
                if bytes.len() > MAX_CAPTURE_BYTES { let excess = bytes.len() - MAX_CAPTURE_BYTES; bytes.drain(..excess); }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct TempFixture(PathBuf);

    impl TempFixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("qlisa-normalization-test-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create fixture dir");
            Self(path)
        }
        fn path(&self, name: &str) -> PathBuf { self.0.join(name) }
    }

    impl Drop for TempFixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    fn write_pcm16_wav(path: &Path, samples: &[i16], sample_rate: u32) {
        let data_bytes = (samples.len() * 2) as u32;
        let mut file = std::fs::File::create(path).expect("create wav");
        use std::io::Write;
        file.write_all(b"RIFF").unwrap();
        file.write_all(&(36 + data_bytes).to_le_bytes()).unwrap();
        file.write_all(b"WAVEfmt ").unwrap();
        file.write_all(&16u32.to_le_bytes()).unwrap();
        file.write_all(&1u16.to_le_bytes()).unwrap();
        file.write_all(&1u16.to_le_bytes()).unwrap();
        file.write_all(&sample_rate.to_le_bytes()).unwrap();
        file.write_all(&(sample_rate * 2).to_le_bytes()).unwrap();
        file.write_all(&2u16.to_le_bytes()).unwrap();
        file.write_all(&16u16.to_le_bytes()).unwrap();
        file.write_all(b"data").unwrap();
        file.write_all(&data_bytes.to_le_bytes()).unwrap();
        for sample in samples { file.write_all(&sample.to_le_bytes()).unwrap(); }
    }

    fn write_short_peak_lufs_fixture(path: &Path) {
        use std::io::Write;
        const RATE: u32 = 48_000;
        const FRAMES: usize = 8 * RATE as usize;
        let data_bytes = (FRAMES * 4) as u32;
        let mut file = std::fs::File::create(path).expect("create stereo wav");
        file.write_all(b"RIFF").unwrap();
        file.write_all(&(36 + data_bytes).to_le_bytes()).unwrap();
        file.write_all(b"WAVEfmt ").unwrap();
        file.write_all(&16u32.to_le_bytes()).unwrap();
        file.write_all(&1u16.to_le_bytes()).unwrap();
        file.write_all(&2u16.to_le_bytes()).unwrap();
        file.write_all(&RATE.to_le_bytes()).unwrap();
        file.write_all(&(RATE * 4).to_le_bytes()).unwrap();
        file.write_all(&4u16.to_le_bytes()).unwrap();
        file.write_all(&16u16.to_le_bytes()).unwrap();
        file.write_all(b"data").unwrap();
        file.write_all(&data_bytes.to_le_bytes()).unwrap();
        for frame in 0..FRAMES {
            let time = frame as f64 / f64::from(RATE);
            let base = 0.0355 * (std::f64::consts::TAU * 220.0 * time).sin();
            let peak = if (3.0..3.1).contains(&time) {
                0.80 * (std::f64::consts::TAU * 997.0 * time).sin()
            } else { 0.0 };
            let left = (base + peak) * 32767.0;
            let right = (base + peak) * 0.82 * 32767.0;
            file.write_all(&(left.round().clamp(-32768.0, 32767.0) as i16).to_le_bytes()).unwrap();
            file.write_all(&(right.round().clamp(-32768.0, 32767.0) as i16).to_le_bytes()).unwrap();
        }
    }

    fn runtime_pair() -> (PathBuf, PathBuf) {
        let ffmpeg = find_ffmpeg_runtime().expect("verified FFmpeg is required for analyzer tests");
        let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
        assert!(ffprobe.is_file(), "paired ffprobe is required for analyzer tests");
        (ffmpeg, ffprobe)
    }

    fn analyze(path: &Path, start: Option<u64>, end: Option<u64>, options: &NormalizationOptions) -> Result<RawMeasurements, String> {
        let (ffmpeg, ffprobe) = runtime_pair();
        let revision = media_source_revision(path, None).expect("fixture revision");
        analyze_uncached(&ffmpeg, &ffprobe, path, None, &revision, start, end, 1.0, MeasurementChannels::Playback, &AtomicBool::new(false))
            .and_then(|raw| {
                normalization::calculate_gain_db(options, raw.measured_peak_db, raw.measured_true_peak_db, raw.measured_lufs)?;
                Ok(raw)
            })
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn analyzer_measures_only_the_trimmed_region_and_accepts_short_peak_audio() {
        let fixture = TempFixture::new();
        let path = fixture.path("trim.wav");
        let mut samples = vec![16_000i16; 48_000];
        samples.extend(vec![1_600i16; 48_000]);
        write_pcm16_wav(&path, &samples, 48_000);
        let options = NormalizationOptions::default();
        let raw = analyze(&path, Some(1_000), Some(2_000), &options).expect("trimmed peak analysis");
        assert!((raw.measured_peak_db - (-26.2)).abs() < 0.2, "trimmed peak was {} dB", raw.measured_peak_db);

        let short_path = fixture.path("short.wav");
        write_pcm16_wav(&short_path, &vec![8_000i16; 4_800], 48_000);
        let short = analyze(&short_path, None, None, &options).expect("Peak must work without LUFS");
        assert!(short.measured_peak_db.is_finite());
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn analyzer_lufs_uses_ebur128_integrated_metadata_not_loudnorm_input_i() {
        let fixture = TempFixture::new();
        let path = std::env::var_os("QLISA_NORMALIZATION_LUFS_FIXTURE")
            .map(PathBuf::from)
            .filter(|path| path.is_file())
            .unwrap_or_else(|| {
                let path = fixture.path("lufs_short_peak_8s.wav");
                write_short_peak_lufs_fixture(&path);
                path
            });
        let (ffmpeg, ffprobe) = runtime_pair();
        let revision = media_source_revision(&path, None).expect("fixture revision");
        let raw = analyze_uncached(
            &ffmpeg,
            &ffprobe,
            &path,
            None,
            &revision,
            None,
            None,
            1.0,
            MeasurementChannels::Playback,
            &AtomicBool::new(false),
        ).expect("LUFS analysis");
        let measured_lufs = raw.measured_lufs.expect("ebur128 should return integrated loudness");
        let ebur_reference = run_managed(&ffmpeg, &[
            "-hide_banner", "-nostats", "-v", "info", "-i", path.to_string_lossy().as_ref(),
            "-map", "0:a:0", "-af", "ebur128=peak=true:metadata=1,ametadata=mode=print:key=lavfi.r128.I:file=-",
            "-f", "null", "-",
        ], &AtomicBool::new(false), ANALYSIS_TIMEOUT).expect("standalone ebur128 reference");
        let ebur_stdout = String::from_utf8_lossy(&ebur_reference.stdout);
        let reference_lufs = ebur_stdout.lines().filter_map(|line| line.split("lavfi.r128.I=").nth(1))
            .filter_map(|value| value.trim().parse::<f64>().ok()).filter(|value| value.is_finite()).last()
            .expect("standalone ebur128 I metadata");
        assert!((measured_lufs - reference_lufs).abs() < 0.001,
            "analyzer I={measured_lufs:.3} LUFS must match standalone ebur128 I={reference_lufs:.3} LUFS");
        if std::env::var_os("QLISA_NORMALIZATION_LUFS_FIXTURE").is_some() {
            assert!((measured_lufs - (-21.078)).abs() < 0.02, "QA fixture ebur128 I was {measured_lufs:.3} LUFS");
        }
        let loudnorm_reference = run_managed(&ffmpeg, &[
            "-hide_banner", "-nostats", "-v", "info", "-i", path.to_string_lossy().as_ref(),
            "-map", "0:a:0", "-af", "loudnorm=I=-18:TP=-1:print_format=json", "-f", "null", "-",
        ], &AtomicBool::new(false), ANALYSIS_TIMEOUT).expect("standalone loudnorm reference");
        let loudnorm_stderr = String::from_utf8_lossy(&loudnorm_reference.stderr);
        let loudnorm_input_i = last_json_object(&loudnorm_stderr).unwrap()["input_i"].as_str().unwrap().parse::<f64>().unwrap();
        assert!((measured_lufs - loudnorm_input_i).abs() > 1.0,
            "fixture must guard against loudnorm I={loudnorm_input_i:.2}, measured I={measured_lufs:.3}");
        assert!(raw.measured_true_peak_db >= raw.measured_peak_db, "true peak metadata must not undercut sample peak");
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn analyzer_classifies_silence_video_without_audio_and_invalid_media() {
        let fixture = TempFixture::new();
        let silent = fixture.path("silent.wav");
        write_pcm16_wav(&silent, &vec![0i16; 4_800], 48_000);
        assert!(analyze(&silent, None, None, &NormalizationOptions::default()).unwrap_err().contains("SILENT_AUDIO"));

        let (ffmpeg, ffprobe) = runtime_pair();
        let video_only = fixture.path("video-only.mp4");
        run_managed(&ffmpeg, &[
            "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=0.2",
            "-an", "-c:v", "mpeg4", video_only.to_string_lossy().as_ref(),
        ], &AtomicBool::new(false), Duration::from_secs(20)).expect("create video fixture");
        let revision = media_source_revision(&video_only, None).unwrap();
        let no_audio = analyze_uncached(&ffmpeg, &ffprobe, &video_only, None, &revision, None, None, 1.0, MeasurementChannels::Playback, &AtomicBool::new(false));
        assert!(no_audio.unwrap_err().contains("NO_AUDIO_TRACK"));

        let invalid = fixture.path("invalid.wav");
        std::fs::write(&invalid, b"not media").unwrap();
        let revision = media_source_revision(&invalid, None).unwrap();
        let failure = analyze_uncached(&ffmpeg, &ffprobe, &invalid, None, &revision, None, None, 1.0, MeasurementChannels::Playback, &AtomicBool::new(false));
        assert!(failure.unwrap_err().contains("ANALYSIS_FAILED"));
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn analyzer_process_cancellation_kills_managed_child() {
        let (ffmpeg, _) = runtime_pair();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_later = cancel.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            cancel_later.store(true, Ordering::Release);
        });
        let result = run_managed(&ffmpeg, &[
            "-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
            "-t", "3600", "-f", "null", "-",
        ], &cancel, Duration::from_secs(10));
        thread.join().unwrap();
        assert!(result.unwrap_err().contains("CANCELLED"));
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn source_overwrite_keeps_video_secondary_audio_and_subtitle_streams_for_audio_cue() {
        let fixture = TempFixture::new();
        let source_path = fixture.path("audio-cue-av-source.mkv");
        let output_path = fixture.path("audio-cue-av-output.mkv");
        let subtitle_path = fixture.path("extra.srt");
        std::fs::write(&subtitle_path, "1\n00:00:00,000 --> 00:00:01,000\nextra subtitle\n").unwrap();
        let (ffmpeg, ffprobe) = runtime_pair();
        run_managed(&ffmpeg, &[
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=black:s=32x32:r=10:d=1.5",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5",
            "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1.5",
            "-i", subtitle_path.to_string_lossy().as_ref(),
            "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0", "-map", "3:s:0",
            "-c:v", "mpeg4", "-q:v", "5", "-c:a:0", "flac", "-c:a:1", "aac", "-c:s", "srt",
            "-shortest", source_path.to_string_lossy().as_ref(),
        ], &AtomicBool::new(false), Duration::from_secs(30)).expect("create multi-stream source");

        let source = probe_export_media(&ffprobe, &source_path, &AtomicBool::new(false)).expect("probe source");
        assert_eq!(source.streams.len(), 4, "fixture has video, two audio tracks, and one subtitle");
        let plan = ExportCodecPlan::for_extension("mkv", false, false).unwrap();
        let args = build_export_args(&source_path, &output_path, &source, &plan, false, true, None, None, 3.0);
        let string_args: Vec<&str> = args.iter().map(String::as_str).collect();
        run_managed(&ffmpeg, &string_args, &AtomicBool::new(false), Duration::from_secs(30))
            .expect("render source overwrite into temporary output");

        let output = probe_export_media(&ffprobe, &output_path, &AtomicBool::new(false)).expect("probe output");
        validate_export_output(&source, &output, &plan, false, true, None, None)
            .expect("source overwrite must preserve every stream");
        assert_eq!(
            output.streams.iter().map(|stream| stream.codec_type.as_deref()).collect::<Vec<_>>(),
            vec![Some("video"), Some("audio"), Some("audio"), Some("subtitle")],
            "stream order and types must survive the audio cue export",
        );
        assert_eq!(output.streams[0].codec_name, source.streams[0].codec_name, "video bitstream must be copied");
        assert_eq!(output.streams[2].codec_name, source.streams[2].codec_name, "secondary audio must be copied");
        assert_eq!(output.streams[3].codec_name, source.streams[3].codec_name, "subtitle must be copied");
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn trimmed_audio_save_as_renders_only_the_selected_fragment_and_preserves_source() {
        let fixture = TempFixture::new();
        let source_path = fixture.path("source.wav");
        let output_path = fixture.path("fragment.wav");
        let samples: Vec<i16> = (0..48_000).map(|frame| {
            (8_000.0 * (std::f64::consts::TAU * 440.0 * frame as f64 / 48_000.0).sin()) as i16
        }).collect();
        write_pcm16_wav(&source_path, &samples, 48_000);
        let original_bytes = std::fs::read(&source_path).unwrap();
        let (ffmpeg, ffprobe) = runtime_pair();
        let source = probe_export_media(&ffprobe, &source_path, &AtomicBool::new(false)).unwrap();
        let plan = ExportCodecPlan::for_extension("wav", false, false).unwrap();
        let args = build_export_args(&source_path, &output_path, &source, &plan, false, false, Some(250), Some(750), 0.0);
        let string_args: Vec<&str> = args.iter().map(String::as_str).collect();
        run_managed(&ffmpeg, &string_args, &AtomicBool::new(false), Duration::from_secs(30)).expect("render trimmed Save As");
        let output = probe_export_media(&ffprobe, &output_path, &AtomicBool::new(false)).unwrap();
        validate_export_output(&source, &output, &plan, false, false, Some(250), Some(750)).unwrap();

        assert!((media_duration(&output).unwrap() - 0.5).abs() < 0.05);
        assert_eq!(std::fs::read(&source_path).unwrap(), original_bytes, "Save As must not modify its source");
    }

    #[test]
    #[ignore = "requires the verified bundled FFmpeg runtime; run explicitly with --ignored"]
    fn repeated_file_normalization_remeasures_and_does_not_apply_gain_twice() {
        let fixture = TempFixture::new();
        let source_path = fixture.path("source.wav");
        let first_output = fixture.path("first.wav");
        let second_output = fixture.path("second.wav");
        let samples: Vec<i16> = (0..48_000).map(|frame| {
            (8_000.0 * (std::f64::consts::TAU * 440.0 * frame as f64 / 48_000.0).sin()) as i16
        }).collect();
        write_pcm16_wav(&source_path, &samples, 48_000);
        let (ffmpeg, ffprobe) = runtime_pair();
        let options = NormalizationOptions { mode: normalization::NormalizationMode::Peak, target_db: -6.0, peak_limit_db: -1.0 };
        let plan = ExportCodecPlan::for_extension("wav", false, false).unwrap();

        let source_probe = probe_export_media(&ffprobe, &source_path, &AtomicBool::new(false)).unwrap();
        let first_measurement = analyze(&source_path, None, None, &options).unwrap();
        let first_gain = normalization::calculate_gain_db(
            &options, first_measurement.measured_peak_db, first_measurement.measured_true_peak_db, first_measurement.measured_lufs,
        ).unwrap().0;
        let first_args = build_export_args(&source_path, &first_output, &source_probe, &plan, false, false, None, None, first_gain);
        let first_args: Vec<&str> = first_args.iter().map(String::as_str).collect();
        run_managed(&ffmpeg, &first_args, &AtomicBool::new(false), Duration::from_secs(30)).expect("first normalization render");

        let first_measurement = analyze(&first_output, None, None, &options).unwrap();
        let second_gain = normalization::calculate_gain_db(
            &options, first_measurement.measured_peak_db, first_measurement.measured_true_peak_db, first_measurement.measured_lufs,
        ).unwrap().0;
        assert!(second_gain.abs() < 0.15, "second export should need near-zero gain, got {second_gain:.3} dB");
        let first_probe = probe_export_media(&ffprobe, &first_output, &AtomicBool::new(false)).unwrap();
        let second_args = build_export_args(&first_output, &second_output, &first_probe, &plan, false, false, None, None, second_gain);
        let second_args: Vec<&str> = second_args.iter().map(String::as_str).collect();
        run_managed(&ffmpeg, &second_args, &AtomicBool::new(false), Duration::from_secs(30)).expect("second normalization render");

        let final_measurement = analyze(&second_output, None, None, &options).unwrap();
        assert!((final_measurement.measured_peak_db - options.target_db).abs() < 0.15,
            "repeated normalization should remain at target, got {} dBFS", final_measurement.measured_peak_db);
    }

    #[test]
    fn replacement_recovery_restores_backup_only_when_destination_is_missing() {
        let fixture = TempFixture::new();
        let destination = fixture.path("source.wav");
        let backup = fixture.path("source.backup");
        std::fs::write(&backup, b"original source").unwrap();

        restore_backup_without_replacing_destination(&destination, &backup).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"original source");
        assert!(!backup.exists());

        std::fs::write(&backup, b"older original").unwrap();
        std::fs::write(&destination, b"new external file").unwrap();
        assert!(restore_backup_without_replacing_destination(&destination, &backup).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"new external file");
        assert_eq!(std::fs::read(&backup).unwrap(), b"older original");
    }

    #[test]
    fn atomic_install_keeps_original_in_backup_after_successful_replacement() {
        let fixture = TempFixture::new();
        let destination = fixture.path("source.wav");
        let staged = fixture.path("staged.wav");
        std::fs::write(&destination, b"original source").unwrap();
        std::fs::write(&staged, b"normalized source").unwrap();
        let revision = media_source_revision(&destination, None).unwrap();

        let backup = atomic_install(&staged, &destination, true, true, Some(&revision)).unwrap().unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"normalized source");
        assert_eq!(std::fs::read(&backup).unwrap(), b"original source");
        std::fs::remove_file(backup).unwrap();
    }
}
