//! Show transport — GO, STOP, PAUSE, and continue mode chaining.
//!
//! The [`Transport`] struct is the primary interface between the UI commands
//! and the cue execution system.  It holds a reference to the active
//! [`CueList`] and a [`CueContext`] so it can drive cue lifecycle methods.

use anyhow::{anyhow, Result};
use std::collections::HashSet;

use crate::cue::{
    context::CueContext,
    control_cue::ControlAction,
    traits::plan_visual_crossfade,
    types::{ContinueMode, CueId, CueState, CueType, NumberStartStopMode},
};
use crate::engine::ring_command::{FadeCurve, VoiceId};

use super::cue_list::{ContinuationPlan, CueList};

/// Result returned by [`Transport::go`].
pub struct GoResult {
    /// IDs of all cues triggered by this GO (including chained Auto-Continue /
    /// Auto-Follow cues).  The first element is always the primary cue.
    pub triggered: Vec<CueId>,
    /// IDs of cues whose `go()` was successfully invoked, including nested
    /// Group children and successful Start targets.
    pub fired: Vec<CueId>,
    /// IDs of cues stopped by a Stop Cue's action during this GO.
    pub stopped: Vec<CueId>,
}

#[derive(Default)]
struct ActionDispatchResult {
    triggered: Vec<CueId>,
    fired: Vec<CueId>,
    stopped: Vec<CueId>,
    cancelled_actions: HashSet<CueId>,
    started_targets: HashSet<CueId>,
}

/// Manages playback state for a single [`CueList`].
pub struct Transport {
    pub context: CueContext,
}

fn collect_running_ids(cue: &dyn crate::cue::traits::Cue, out: &mut Vec<CueId>) {
    if cue.is_running() || cue.is_paused() {
        out.push(cue.id());
    }
    if let Some(children) = cue.child_cues() {
        for child in children {
            collect_running_ids(child.as_ref(), out);
        }
    }
}

fn collect_retained_output_ids(cue: &dyn crate::cue::traits::Cue, out: &mut Vec<CueId>) {
    if cue.has_retained_output() {
        out.push(cue.id());
    }
    if let Some(children) = cue.child_cues() {
        for child in children {
            collect_retained_output_ids(child.as_ref(), out);
        }
    }
}

fn collect_subtree_ids(cue: &dyn crate::cue::traits::Cue, out: &mut HashSet<CueId>) {
    out.insert(cue.id());
    if let Some(children) = cue.child_cues() {
        for child in children {
            collect_subtree_ids(child.as_ref(), out);
        }
    }
}

fn collect_unprotected_subtree_ids(cue: &dyn crate::cue::traits::Cue, inherited: bool, out: &mut HashSet<CueId>) {
    let protected = inherited || cue.background_screensaver();
    if protected { return; }
    out.insert(cue.id());
    if let Some(children) = cue.child_cues() { for child in children { collect_unprotected_subtree_ids(child.as_ref(), false, out); } }
}

fn cue_tree_contains_background(cue: &dyn crate::cue::traits::Cue, inherited: bool) -> bool {
    let protected = inherited || cue.background_screensaver();
    protected || cue.child_cues().is_some_and(|children| children.iter().any(|child| cue_tree_contains_background(child.as_ref(), protected)))
}

fn id_is_background_protected(cues: &[Box<dyn crate::cue::traits::Cue>], target: CueId, inherited: bool) -> bool {
    cues.iter().any(|cue| {
        let protected = inherited || cue.background_screensaver();
        (cue.id() == target && protected) || cue.child_cues().is_some_and(|children| id_is_background_protected(children, target, protected))
    })
}

fn clear_unprotected_continuation_plans(cue_list: &mut CueList) {
    for id in cue_list.all_cue_ids() {
        if !id_is_background_protected(&cue_list.cues, id, false) { cue_list.remove_continuation_plan(id); }
    }
}

fn collect_protected_voices(cue: &dyn crate::cue::traits::Cue, inherited: bool, context: &CueContext, audio: &mut Vec<VoiceId>, visual: &mut Vec<VoiceId>) {
    let protected = inherited || cue.background_screensaver();
    if let Some(children) = cue.child_cues() {
        for child in children { collect_protected_voices(child.as_ref(), protected, context, audio, visual); }
        return;
    }
    if !protected { return; }
    let ids = cue.all_voice_ids();
    if cue.cue_type() == CueType::Timer {
        // Timer overlays use the cue UUID as their runtime owner key. Keep it
        // in the visual set so the output-engine panic-stop does not erase an
        // overlay protected by a background Group or Number.
        visual.push(cue.id());
        audio.extend(ids);
        return;
    }
    if matches!(cue.cue_type(), CueType::Video | CueType::Image | CueType::Camera | CueType::Text | CueType::Browser) {
        for id in &ids {
            visual.push(*id);
            if let Some(audio_id) = context.output_engine.video_audio_voice(*id).or_else(|| context.output_engine.attached_cue_audio_voice(*id)) { audio.push(audio_id); }
        }
    } else { audio.extend(ids); }
}

fn stop_preserving_background_inner(
    cue: &mut dyn crate::cue::traits::Cue,
    context: &CueContext,
    hard: bool,
    propagate_errors: bool,
) -> Result<Vec<CueId>> {
    if cue.background_screensaver() { return Ok(Vec::new()); }
    if cue.child_cues().is_some_and(|children| children.iter().any(|child| cue_tree_contains_background(child.as_ref(), false))) {
        let mut stopped = Vec::new();
        cue.halt_automatic_flow_for_protected_children();
        if let Some(children) = cue.child_cues_mut() {
            for child in children {
                stopped.extend(stop_preserving_background_inner(child.as_mut(), context, hard, propagate_errors)?);
            }
        }
        Ok(stopped)
    } else {
        let mut stopped = Vec::new();
        collect_running_ids(cue, &mut stopped);
        let result = if hard { cue.hard_stop(context) } else { cue.stop(context) };
        if propagate_errors { result?; } else { let _ = result; }
        Ok(stopped)
    }
}

fn stop_preserving_background(cue: &mut dyn crate::cue::traits::Cue, context: &CueContext, hard: bool) -> Vec<CueId> {
    stop_preserving_background_inner(cue, context, hard, false).unwrap_or_default()
}

fn stop_preserving_background_result(
    cue: &mut dyn crate::cue::traits::Cue,
    context: &CueContext,
    hard: bool,
) -> Result<Vec<CueId>> {
    stop_preserving_background_inner(cue, context, hard, true)
}

fn reset_preserving_background(cue: &mut dyn crate::cue::traits::Cue, context: &CueContext) -> Vec<CueId> {
    if cue.background_screensaver() { return Vec::new(); }
    if cue.child_cues().is_some_and(|children| children.iter().any(|child| cue_tree_contains_background(child.as_ref(), false))) {
        let mut stopped = Vec::new();
        cue.halt_automatic_flow_for_protected_children();
        if let Some(children) = cue.child_cues_mut() { for child in children { stopped.extend(reset_preserving_background(child.as_mut(), context)); } }
        stopped
    } else {
        let mut stopped = Vec::new();
        collect_running_ids(cue, &mut stopped);
        let _ = cue.hard_stop(context);
        let _ = cue.reset();
        stopped
    }
}

fn collect_active_browser_ids(cues: &[Box<dyn crate::cue::traits::Cue>], out: &mut Vec<CueId>) {
    for cue in cues {
        if cue.cue_type() == CueType::Browser && (cue.is_running() || cue.is_paused()) {
            out.push(cue.id());
        }
        if let Some(children) = cue.child_cues() {
            collect_active_browser_ids(children, out);
        }
    }
}

fn cue_tree_is_active(cue: &dyn crate::cue::traits::Cue) -> bool {
    cue.is_running()
        || cue.is_paused()
        || cue.child_cues().is_some_and(|children| {
            children
                .iter()
                .any(|child| cue_tree_is_active(child.as_ref()))
        })
}

fn collect_number_media_targets(
    cue: &dyn crate::cue::traits::Cue,
    cue_type: CueType,
    out: &mut Vec<CueId>,
) {
    if cue.cue_type() == cue_type && (cue.is_running() || cue.is_paused()) {
        out.push(cue.id());
    }
    if let Some(children) = cue.child_cues() {
        for child in children {
            collect_number_media_targets(child.as_ref(), cue_type.clone(), out);
        }
    }
}

fn number_start_stop_targets(
    cue_list: &CueList,
    source_id: CueId,
    mode: NumberStartStopMode,
    selected: &[CueId],
) -> Vec<CueId> {
    // Persisted settings may predate the inspector guard. Do not let a Number
    // stop itself or one of its own children before it has started.
    let source_tree_ids: HashSet<CueId> = cue_list
        .get_recursive(&source_id)
        .map(|cue| {
            let mut ids = HashSet::new();
            collect_subtree_ids(cue, &mut ids);
            ids
        })
        .unwrap_or_default();
    let mut ids = Vec::new();
    match mode {
        NumberStartStopMode::None => {}
        NumberStartStopMode::All => ids.extend(
            cue_list
                .cues
                .iter()
                .filter(|cue| cue.id() != source_id && cue_tree_is_active(cue.as_ref()))
                .map(|cue| cue.id()),
        ),
        NumberStartStopMode::Audio => {
            for cue in &cue_list.cues {
                if cue.id() != source_id {
                    collect_number_media_targets(cue.as_ref(), CueType::Audio, &mut ids);
                }
            }
        }
        NumberStartStopMode::Video => {
            for cue in &cue_list.cues {
                if cue.id() != source_id {
                    collect_number_media_targets(cue.as_ref(), CueType::Video, &mut ids);
                }
            }
        }
        NumberStartStopMode::Selected => ids.extend(
            selected.iter().copied().filter(|id| {
                is_external_number_flow_target(&source_tree_ids, *id)
                    && cue_list
                        .get_recursive(id)
                        .is_some_and(|cue| cue_tree_is_active(cue))
            }),
        ),
    }
    dedup_ids(&mut ids);
    ids
}

fn number_start_stop_targets_in_workspace(
    cue_lists: &[CueList],
    source_list: usize,
    source_id: CueId,
    mode: NumberStartStopMode,
    selected: &[CueId],
) -> Vec<CueId> {
    let Some(list) = cue_lists.get(source_list) else { return Vec::new(); };
    let mut ids = number_start_stop_targets(list, source_id, mode, selected);
    if mode == NumberStartStopMode::Selected {
        let source_tree: HashSet<CueId> = list.get_recursive(&source_id).map(|cue| {
            let mut tree = HashSet::new();
            collect_subtree_ids(cue, &mut tree);
            tree
        }).unwrap_or_default();
        for id in selected.iter().copied() {
            if source_tree.contains(&id) { continue; }
            let Some(target) = cue_lists.iter().find_map(|list| list.get_recursive(&id)) else { continue; };
            if cue_tree_is_active(target) { ids.push(id); }
        }
    }
    dedup_ids(&mut ids);
    ids
}

fn is_external_number_flow_target(source_tree_ids: &HashSet<CueId>, target_id: CueId) -> bool {
    !source_tree_ids.contains(&target_id)
}

fn cue_has_descendant(cue: &dyn crate::cue::traits::Cue, descendant_id: CueId) -> bool {
    cue.child_cues().is_some_and(|children| {
        children.iter().any(|child| {
            child.id() == descendant_id || cue_has_descendant(child.as_ref(), descendant_id)
        })
    })
}

fn dedup_ids(ids: &mut Vec<CueId>) {
    let mut seen = HashSet::new();
    ids.retain(|id| seen.insert(*id));
}

/// Hard-stop one cue tree before its objects are removed from a cue list.
///
/// Cue lifecycle methods normally own the voice IDs they created. Deletion is
/// different: once the cue is detached, no later transport tick can reach it.
/// Capture every recursively-owned voice first, hard-stop the cue tree, then
/// issue direct engine stops as a backstop for stale cue bookkeeping. The
/// output engine also stops a Video voice's paired audio voice.
pub fn hard_stop_cue_tree(
    context: &CueContext,
    cue: &mut dyn crate::cue::traits::Cue,
) -> Result<()> {
    let voice_ids = cue.all_voice_ids();
    let paired_audio_ids: Vec<VoiceId> = voice_ids
        .iter()
        .filter_map(|voice_id| context.output_engine.video_audio_voice(*voice_id))
        .collect();
    let mut first_error = None;

    if let Err(error) = cue.hard_stop(context) {
        first_error = Some(error);
    }

    for voice_id in voice_ids.into_iter().chain(paired_audio_ids.into_iter()) {
        if let Err(error) = context
            .audio_engine
            .stop_voice(voice_id, 0, FadeCurve::Linear)
        {
            first_error.get_or_insert(error);
        }
        if let Err(error) = context.output_engine.stop_voice(voice_id, 0) {
            first_error.get_or_insert(error);
        }
    }

    first_error.map_or(Ok(()), Err)
}

/// Set the playhead of the innermost Group containing `target`, then park each
/// ancestor on that Group so the next GO reaches the nested target.
fn set_nested_group_playhead(
    cues: &mut [Box<dyn crate::cue::traits::Cue>],
    target_id: CueId,
) -> bool {
    for cue in cues.iter_mut() {
        if cue
            .child_cues()
            .is_some_and(|children| children.iter().any(|child| child.id() == target_id))
        {
            return cue.set_active_child(&target_id);
        }
        if let Some(children) = cue.child_cues_mut() {
            if let Some(nested_group_id) = set_nested_group_playhead_in(children, target_id) {
                return cue.set_active_child(&nested_group_id);
            }
        }
    }
    false
}

fn set_nested_group_playhead_in(
    cues: &mut [Box<dyn crate::cue::traits::Cue>],
    target_id: CueId,
) -> Option<CueId> {
    for cue in cues.iter_mut() {
        let cue_id = cue.id();
        if cue
            .child_cues()
            .is_some_and(|children| children.iter().any(|child| child.id() == target_id))
        {
            return cue.set_active_child(&target_id).then_some(cue_id);
        }
        if let Some(children) = cue.child_cues_mut() {
            if let Some(nested_group_id) = set_nested_group_playhead_in(children, target_id) {
                return cue.set_active_child(&nested_group_id).then_some(cue_id);
            }
        }
    }
    None
}

impl Transport {
    /// Create a new transport bound to the given context.
    pub fn new(context: CueContext) -> Self {
        Self { context }
    }

    fn fire_immediate_continuation(
        &mut self,
        cue_lists: &mut [CueList],
        list_index: usize,
        source_id: CueId,
        dispatched: &mut HashSet<CueId>,
        continuation_guard: &mut HashSet<CueId>,
    ) -> Result<GoResult> {
        let Some((mode, post_wait, still_running, generation)) = cue_lists[list_index]
            .get_recursive(&source_id)
            .map(|cue| (cue.continue_mode(), cue.post_wait(), cue.is_running(), cue.play_generation())) else {
            return Ok(Self::empty_go_result());
        };
        let immediate = mode == ContinueMode::AutoContinue && post_wait.is_zero()
            || mode == ContinueMode::AutoFollow && !still_running && post_wait.is_zero();
        if !immediate { return Ok(Self::empty_go_result()); }
        if mode == ContinueMode::AutoContinue {
            if let Some(source) = cue_lists[list_index].get_mut_recursive(&source_id) {
                source.mark_auto_continue_fired();
            }
        }
        let Some(plan) = cue_lists[list_index].continuation_plan(source_id)
            .filter(|plan| plan.source_generation == generation).cloned() else {
            return Ok(Self::empty_go_result());
        };
        let Some(target_id) = cue_lists[list_index].next_continuation_target(&plan) else {
            cue_lists[list_index].remove_continuation_plan(source_id);
            return Ok(Self::empty_go_result());
        };
        cue_lists[list_index].take_continuation_plan(source_id);
        cue_lists[list_index].playhead_cue_id = Some(target_id);
        self.go_in_lists_with_guards(cue_lists, list_index, dispatched, continuation_guard)
    }

    fn empty_go_result() -> GoResult {
        GoResult {
            triggered: Vec::new(),
            fired: Vec::new(),
            stopped: Vec::new(),
        }
    }

    /// Reconcile the lifecycle of every Browser cue after an actual shared
    /// surface start. This runs after the new owner has taken the WebView, so
    /// stopping an older cue cannot hide the new owner: BrowserCue::stop uses
    /// the manager's owner check. The recursive walk also covers Group
    /// children and nested Groups, where the ordinary top-level GO filter
    /// cannot see the running cue.
    fn reconcile_browser_ownership(&self, cue_lists: &mut [CueList]) -> Vec<CueId> {
        let starts = self.context.take_browser_starts();
        if starts.is_empty() {
            return Vec::new();
        }
        let Some(owner_id) = starts.last().copied() else {
            return Vec::new();
        };
        let Some(owner_list) = cue_lists.iter().position(|list| list.get_recursive(&owner_id).is_some()) else {
            return Vec::new();
        };
        let is_active_browser = cue_lists[owner_list]
            .get_recursive(&owner_id)
            .is_some_and(|cue| cue.cue_type() == CueType::Browser && cue.is_running());
        if !is_active_browser {
            return Vec::new();
        }
        let mut stopped = Vec::new();
        let mut active_ids = Vec::new();
        for cue_list in cue_lists.iter() {
            collect_active_browser_ids(&cue_list.cues, &mut active_ids);
        }
        for old_id in active_ids.into_iter().filter(|id| *id != owner_id) {
            for cue_list in cue_lists.iter_mut() {
                if let Some(old) = cue_list.get_mut_recursive(&old_id) {
                    if old.cue_type() == CueType::Browser && (old.is_running() || old.is_paused()) {
                        let _ = old.stop(&self.context);
                        stopped.push(old_id);
                    }
                    cue_list.remove_continuation_plan(old_id);
                    break;
                }
            }
        }
        dedup_ids(&mut stopped);
        stopped
    }

    fn go_to_continuation_target(
        &mut self,
        cue_list: &mut CueList,
        plan: &ContinuationPlan,
    ) -> Result<GoResult> {
        let Some(target_id) = cue_list.next_continuation_target(plan) else {
            return Ok(Self::empty_go_result());
        };
        cue_list.playhead_cue_id = Some(target_id);
        self.go(cue_list)
    }

    /// Dispatch a continuation whose source has reached its Auto-Continue or
    /// Auto-Follow boundary. Source generation and plan token protect against
    /// stale deadlines; the current UI Playhead is deliberately irrelevant.
    pub fn continue_from_source(
        &mut self,
        cue_list: &mut CueList,
        source_id: CueId,
        token: u64,
    ) -> Result<GoResult> {
        let Some(plan) = cue_list.continuation_plan(source_id).cloned() else {
            return Ok(Self::empty_go_result());
        };
        if plan.token != token || plan.source_id != source_id {
            return Ok(Self::empty_go_result());
        }
        let source_valid = cue_list.get_recursive(&source_id).is_some_and(|source| {
            source.play_generation() == plan.source_generation
                && source.continue_mode() != ContinueMode::DoNotContinue
                && source.auto_continue_marker() != Some(false)
        });
        if !source_valid {
            cue_list.remove_continuation_plan(source_id);
            return Ok(Self::empty_go_result());
        }
        let Some(plan) = cue_list.take_continuation_plan(source_id) else {
            return Ok(Self::empty_go_result());
        };
        self.go_to_continuation_target(cue_list, &plan)
    }

    /// Apply action specifications for cues started by GO, including children
    /// started later by a Group tick. All cue types share this dispatcher so a
    /// nested Stop/Fade/Devamp/Control cue gets the same recursive semantics.
    pub(crate) fn dispatch_fired_cues(
        &mut self,
        cue_list: &mut CueList,
        fired_ids: &[CueId],
    ) -> GoResult {
        self.dispatch_fired_cues_in_lists(std::slice::from_mut(cue_list), 0, fired_ids, &mut HashSet::new(), &mut HashSet::new())
    }

    /// Workspace version of the existing action dispatcher. Every recursive
    /// hop resolves the UUID to its owning list, while cycle and dedup guards
    /// remain shared for the full dispatch tree.
    pub(crate) fn dispatch_fired_cues_in_workspace(
        &mut self,
        cue_lists: &mut [CueList],
        owner_list: usize,
        fired_ids: &[CueId],
    ) -> GoResult {
        self.dispatch_fired_cues_with_guards(cue_lists, owner_list, fired_ids, &mut HashSet::new(), &mut HashSet::new())
    }

    fn dispatch_fired_cues_with_guards(
        &mut self,
        cue_lists: &mut [CueList],
        owner_list: usize,
        fired_ids: &[CueId],
        dispatched: &mut HashSet<CueId>,
        continuation_guard: &mut HashSet<CueId>,
    ) -> GoResult {
        self.dispatch_fired_cues_in_lists(cue_lists, owner_list, fired_ids, dispatched, continuation_guard)
    }

    fn dispatch_fired_cues_in_lists(
        &mut self,
        cue_lists: &mut [CueList],
        owner_list: usize,
        fired_ids: &[CueId],
        dispatched: &mut HashSet<CueId>,
        continuation_guard: &mut HashSet<CueId>,
    ) -> GoResult {
        let mut result = ActionDispatchResult::default();
        result.started_targets.extend(fired_ids.iter().copied());
        let mut path = HashSet::new();
        for cue_id in fired_ids.iter().copied() {
            // A previous action in the same Group batch may have stopped or
            // reset this cue. Do not run its action spec after cancellation.
            if result.cancelled_actions.contains(&cue_id) {
                continue;
            }
            self.dispatch_action_recursive(cue_lists, cue_id, &mut path, dispatched, continuation_guard, &mut result);
        }
        dedup_ids(&mut result.fired);
        dedup_ids(&mut result.triggered);
        dedup_ids(&mut result.stopped);
        result.stopped.extend(self.reconcile_browser_ownership(cue_lists));
        dedup_ids(&mut result.stopped);
        let _ = owner_list;
        GoResult {
            triggered: result.triggered,
            fired: result.fired,
            stopped: result.stopped,
        }
    }

    fn dispatch_action_recursive(
        &mut self,
        cue_lists: &mut [CueList],
        cue_id: CueId,
        path: &mut HashSet<CueId>,
        dispatched: &mut HashSet<CueId>,
        continuation_guard: &mut HashSet<CueId>,
        result: &mut ActionDispatchResult,
    ) {
        if result.cancelled_actions.contains(&cue_id)
            || path.contains(&cue_id)
            || !dispatched.insert(cue_id)
        {
            return;
        }
        let Some(list_index) = cue_lists.iter().position(|list| list.get_recursive(&cue_id).is_some()) else { return; };
        let specs = cue_lists[list_index].get_recursive(&cue_id).map(|cue| {
            (
                cue.fade_specification(),
                cue.devamp_specification(),
                cue.stop_specification(),
                cue.control_specification(),
            )
        });
        let Some((fade_spec, devamp_spec, stop_spec, control_spec)) = specs else {
            return;
        };
        path.insert(cue_id);

        if let Some(spec) = fade_spec {
            let mut voice_infos: Vec<(VoiceId, f32, f32)> = Vec::new();
            let mut visual_targets: Vec<(VoiceId, f32)> = Vec::new();
            for target_id in &spec.target_cue_ids {
                let Some(target_index) = cue_lists.iter().position(|list| list.get_recursive(target_id).is_some()) else { continue; };
                let Some(target) = cue_lists[target_index].get_recursive(target_id) else {
                    continue;
                };
                if target.is_visual() {
                    let Some(voice) = target.playing_voice_id() else {
                        continue;
                    };
                    visual_targets
                        .push((voice, self.context.output_engine.get_voice_opacity(voice)));
                    if target.cue_type() == CueType::Video {
                        if let Some(audio_id) = self.context.output_engine.video_audio_voice(voice)
                        {
                            voice_infos.push((
                                audio_id,
                                self.context.audio_engine.get_voice_gain(audio_id),
                                self.context.audio_engine.get_voice_pan(audio_id),
                            ));
                        }
                    }
                } else {
                    for voice in target.all_voice_ids() {
                        voice_infos.push((
                            voice,
                            self.context.audio_engine.get_voice_gain(voice),
                            self.context.audio_engine.get_voice_pan(voice),
                        ));
                    }
                }
            }
            let opacity = spec
                .target_visual_alpha
                .map(|alpha| 1.0 - alpha as f32 / 255.0)
                .unwrap_or_else(|| spec.target_gain_linear.clamp(0.0, 1.0));
            if let Some(cue) = cue_lists[list_index].get_mut_recursive(&cue_id) {
                cue.set_fade_voices(voice_infos, visual_targets, opacity);
            }
        }

        if let Some((stop_at_end, target_ids)) = devamp_spec {
            for target_id in target_ids {
                let Some(target_index) = cue_lists.iter().position(|list| list.get_recursive(&target_id).is_some()) else { continue; };
                let Some(target) = cue_lists[target_index].get_recursive(&target_id) else {
                    continue;
                };
                if target.is_visual() {
                    if let Some(voice) = target.playing_voice_id() {
                        self.context.output_engine.devamp_voice(voice, stop_at_end);
                        if let Some(audio_id) = self.context.output_engine.video_audio_voice(voice)
                        {
                            let _ = self
                                .context
                                .audio_engine
                                .devamp_voice(audio_id, stop_at_end);
                        }
                    }
                } else {
                    for voice in target.all_voice_ids() {
                        let _ = self.context.audio_engine.devamp_voice(voice, stop_at_end);
                    }
                }
            }
        }

        if let Some((hard, target_ids)) = stop_spec {
            let stop_all = target_ids.is_empty();
            let ids_to_stop: Vec<CueId> = if target_ids.is_empty() {
                cue_lists[list_index]
                    .cues
                    .iter()
                    .filter(|cue| cue_tree_is_active(cue.as_ref()) && cue.id() != cue_id)
                    .map(|cue| cue.id())
                    .collect()
            } else {
                target_ids.into_iter().filter(|id| *id != cue_id).collect()
            };
            for target_id in ids_to_stop {
                if let Some(target_index) = cue_lists.iter().position(|list| list.get_recursive(&target_id).is_some()) {
                  if id_is_background_protected(&cue_lists[target_index].cues, target_id, false) { continue; }
                  if let Some(target) = cue_lists[target_index].get_mut_recursive(&target_id) {
                    collect_unprotected_subtree_ids(target, false, &mut result.cancelled_actions);
                    result.stopped.extend(stop_preserving_background(target, &self.context, hard));
                  }
                  let cancelled: Vec<CueId> = result.cancelled_actions.iter().copied().collect();
                  for cancelled_id in cancelled { for list in cue_lists.iter_mut() { list.remove_continuation_plan(cancelled_id); } }
                  if !id_is_background_protected(&cue_lists[target_index].cues, target_id, false) { cue_lists[target_index].remove_continuation_plan(target_id); }
                }
            }
            if stop_all {
                // A source may already be reset to Standby while its delayed
                // Auto-Follow is pending. Stop All still cancels that chain.
                clear_unprotected_continuation_plans(&mut cue_lists[list_index]);
            }
            dedup_ids(&mut result.stopped);
        }

        if let Some((action, target_ids)) = control_spec {
            for target_id in target_ids.into_iter().filter(|id| *id != cue_id) {
                let Some(target_index) = cue_lists.iter().position(|list| list.get_recursive(&target_id).is_some()) else { continue; };
                if action == ControlAction::Goto {
                    let goto_succeeded = if cue_lists[target_index].index_of(&target_id).is_some() {
                        cue_lists[target_index].playhead_cue_id = Some(target_id);
                        true
                    } else {
                        // A nested Goto changes the selection path, not target
                        // cue execution; keep GoResult's fired semantics.
                        set_nested_group_playhead(&mut cue_lists[target_index].cues, target_id)
                    };
                    if goto_succeeded {
                        // Explicit Goto is a flow change and cancels existing
                        // delayed chains. Transport::go may bind a fresh plan
                        // for this Goto cue after action dispatch completes.
                        clear_unprotected_continuation_plans(&mut cue_lists[target_index]);
                    }
                    continue;
                }

                let target_successors = if action == ControlAction::Start {
                    cue_lists[target_index].continuation_successors(target_id)
                } else {
                    None
                };
                let mut nested_fired = Vec::new();
                let mut target_started = false;
                let mut target_generation_before = None;
                let target_protected = id_is_background_protected(&cue_lists[target_index].cues, target_id, false);
                let nested_context = cue_lists[target_index].get(&target_id).is_none()
                    .then(|| self.context.for_visual_child(None));
                let target_context = nested_context.as_ref().unwrap_or(&self.context);
                if let Some(target) = cue_lists[target_index].get_mut_recursive(&target_id) {
                    match action {
                        ControlAction::Start
                            if !path.contains(&target_id)
                                && !target.is_disabled()
                                && !result.started_targets.contains(&target_id)
                                && !cue_has_descendant(&*target, cue_id) =>
                        {
                            target_generation_before = Some(target.play_generation());
                            if target.go(target_context).is_ok() {
                                target_started = true;
                                result.started_targets.insert(target_id);
                                nested_fired.extend(target.take_fired_cue_ids());
                            }
                        }
                        ControlAction::Start => continue,
                        ControlAction::Pause => {
                            let _ = target.pause(&self.context);
                        }
                        ControlAction::Resume => {
                            let _ = target.resume(&self.context);
                        }
                        ControlAction::Load => {
                            let _ = target.preload(&self.context);
                        }
                        ControlAction::Reset => {
                            if target_protected { continue; }
                            collect_unprotected_subtree_ids(target, false, &mut result.cancelled_actions);
                            result.stopped.extend(reset_preserving_background(target, &self.context));
                        }
                        ControlAction::Arm => target.set_disabled(false),
                        ControlAction::Disarm => target.set_disabled(true),
                        ControlAction::Goto => unreachable!("handled above"),
                    }
                    result.triggered.push(target_id);
                }
                if target_started {
                    let new_target_execution = target_generation_before.is_some_and(|before| {
                        cue_lists[target_index]
                            .get_recursive(&target_id)
                            .is_some_and(|target| target.play_generation() != before)
                    });
                    if new_target_execution {
                        if let Some(successors) = target_successors {
                            let continuation =
                                cue_lists[target_index].get_recursive(&target_id).and_then(|target| {
                                    (target.continue_mode() != ContinueMode::DoNotContinue)
                                        .then_some(target.play_generation())
                                });
                            if let Some(generation) = continuation {
                                cue_lists[target_index].bind_continuation(target_id, generation, successors);
                            } else {
                                cue_lists[target_index].remove_continuation_plan(target_id);
                            }
                        }
                    }
                    result.fired.push(target_id);
                    result.fired.extend(nested_fired.iter().copied());
                    for nested_id in nested_fired {
                        self.dispatch_action_recursive(cue_lists, nested_id, path, dispatched, continuation_guard, result);
                    }
                    self.dispatch_action_recursive(cue_lists, target_id, path, dispatched, continuation_guard, result);
                    if let Ok(chained) = self.fire_immediate_continuation(cue_lists, target_index, target_id, dispatched, continuation_guard) {
                        result.fired.extend(chained.fired);
                        result.triggered.extend(chained.triggered);
                        result.stopped.extend(chained.stopped);
                    }
                }
                if action == ControlAction::Reset && !target_protected {
                    if !target_protected { cue_lists[target_index].remove_continuation_plan(target_id); }
                    let cancelled: Vec<CueId> = result.cancelled_actions.iter().copied().collect();
                    for cancelled_id in cancelled {
                        for list in cue_lists.iter_mut() { list.remove_continuation_plan(cancelled_id); }
                    }
                }
            }
        }
        path.remove(&cue_id);
    }

    // -----------------------------------------------------------------------
    // GO
    // -----------------------------------------------------------------------

    /// Trigger the cue at the Playhead.
    ///
    /// Returns a [`GoResult`] containing:
    /// - `triggered`: IDs of **all** cues fired in this call (primary + chains).
    /// - `stopped`: IDs of cues stopped by a Stop Cue action.
    ///
    /// Sequence:
    /// 1. Read the cue at the Playhead.
    /// 2. Advance the Playhead to the next cue.
    /// 3. Stop any running cues with `stop_on_next_go()` (visual-only logic).
    /// 4. Call `cue.go()`.
    /// 5. Execute any stop action declared by `cue.stop_specification()` — this
    ///    runs **before** chain evaluation so Auto-Follow cannot start a cue that
    ///    the Stop Cue would immediately kill.
    /// 6. Chain via Auto-Continue (post_wait = 0) or instant Auto-Follow.
    pub fn go(&mut self, cue_list: &mut CueList) -> Result<GoResult> {
        self.go_in_lists(std::slice::from_mut(cue_list), 0)
    }

    /// Run the active Playhead in one list while allowing its action specs to
    /// address cues in every list in the workspace.
    pub fn go_in_workspace(&mut self, cue_lists: &mut [CueList], owner_list: usize) -> Result<GoResult> {
        self.go_in_lists(cue_lists, owner_list)
    }

    fn go_in_lists(&mut self, cue_lists: &mut [CueList], list_index: usize) -> Result<GoResult> {
        self.go_in_lists_with_guards(cue_lists, list_index, &mut HashSet::new(), &mut HashSet::new())
    }

    fn go_in_lists_with_guards(
        &mut self,
        cue_lists: &mut [CueList],
        list_index: usize,
        dispatched: &mut HashSet<CueId>,
        continuation_guard: &mut HashSet<CueId>,
    ) -> Result<GoResult> {
        if list_index >= cue_lists.len() { return Ok(Self::empty_go_result()); }
        let cue_id = match cue_lists[list_index].playhead_cue_id {
            Some(id) => id,
            None => {
                return Ok(GoResult {
                    triggered: vec![],
                    fired: vec![],
                    stopped: vec![],
                })
            }
        };

        // If the cue at the playhead is disabled (e.g., toggled while the
        // playhead was parked on it), advance past it and retry.
        if cue_lists[list_index].get(&cue_id).is_some_and(|c| c.is_disabled()) {
            cue_lists[list_index].advance_playhead();
            return self.go_in_lists_with_guards(cue_lists, list_index, dispatched, continuation_guard);
        }

        // If the cue wants to absorb this GO (e.g., a Sequential Group paused
        // mid-sequence), delegate to the cue and skip outer Playhead advancement.
        if cue_lists[list_index].get(&cue_id).is_some_and(|c| c.absorbs_go()) {
            if let Some(cue) = cue_lists[list_index].get_mut(&cue_id) {
                cue.go(&self.context)?;
            }
            let mut fired = vec![cue_id];
            if let Some(cue) = cue_lists[list_index].get_mut(&cue_id) {
                fired.extend(cue.take_fired_cue_ids());
            }
            let action_result = self.dispatch_fired_cues_with_guards(cue_lists, list_index, &fired, dispatched, continuation_guard);
            fired.extend(action_result.fired);
            let mut triggered = vec![cue_id];
            triggered.extend(action_result.triggered);
            let mut stopped = action_result.stopped;
            // If that GO fired the group's last child, release the outer Playhead
            // to the cue after the group so the next GO continues the outer list.
            if cue_lists[list_index].get(&cue_id).is_some_and(|c| c.released_playhead()) {
                cue_lists[list_index].advance_playhead();
            }
            dedup_ids(&mut fired);
            dedup_ids(&mut triggered);
            dedup_ids(&mut stopped);
            return Ok(GoResult {
                triggered,
                fired,
                stopped,
            });
        }

        // Freeze this execution's successor path before advancing the visible
        // Playhead or dispatching actions (a Goto action may move it).
        let continuation_successors = cue_lists[list_index].continuation_successors(cue_id);
        let (source_was_active, source_generation_before) = cue_lists[list_index]
            .get(&cue_id)
            .map(|cue| {
                (
                    cue.state() == CueState::Running || cue.state() == CueState::Paused,
                    cue.play_generation(),
                )
            })
            .unwrap_or((false, 0));

        // Advance playhead before triggering (matches QLab behaviour).
        cue_lists[list_index].advance_playhead();

        // Stop any running cues that should automatically stop on the next GO.
        // Visual cues that opt in only stop when the incoming cue is visual.
        let incoming_is_timer = cue_lists[list_index].get(&cue_id).is_some_and(|c| c.cue_type() == CueType::Timer);
        let incoming_is_visual = cue_lists[list_index]
            .get(&cue_id)
            .map(|c| c.is_visual())
            .unwrap_or(false);

        let top_level_stop_ids: Vec<CueId> = cue_lists[list_index]
            .cues
            .iter()
            .filter(|c| {
                if incoming_is_timer { return false; }
                if !c.is_running() || c.id() == cue_id || !c.stop_on_next_go() {
                    return false;
                }
                !c.is_visual() || incoming_is_visual
            })
            .map(|c| c.id())
            .collect();
        let mut top_level_stopped = Vec::new();
        for id in &top_level_stop_ids {
            if id_is_background_protected(&cue_lists[list_index].cues, *id, false) { continue; }
            if let Some(cue) = cue_lists[list_index].get_mut(id) {
                top_level_stopped.extend(stop_preserving_background(cue, &self.context, false));
            }
            cue_lists[list_index].remove_continuation_plan(*id);
        }

        // Number can optionally clear currently-running media before its
        // master starts. Resolve targets against the full recursive list so
        // selected nested cues work exactly like command targets.
        let number_start_stop_ids = cue_lists[list_index]
            .get(&cue_id)
            .and_then(|cue| cue.number_start_stop_specification())
            .map(|(mode, selected)| number_start_stop_targets_in_workspace(cue_lists, list_index, cue_id, mode, &selected))
            .unwrap_or_default();
        let mut number_stopped_ids = Vec::new();
        for id in &number_start_stop_ids {
            if let Some(target_index) = cue_lists.iter().position(|list| list.get_recursive(id).is_some()) {
              if id_is_background_protected(&cue_lists[target_index].cues, *id, false) { continue; }
              if let Some(cue) = cue_lists[target_index].get_mut_recursive(id) {
                number_stopped_ids.extend(stop_preserving_background(cue, &self.context, false));
              }
              cue_lists[target_index].remove_continuation_plan(*id);
            }
        }

        // Trigger the cue.
        {
            let cue = cue_lists[list_index]
                .get_mut(&cue_id)
                .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
            cue.go(&self.context)?;
        }
        let mut fired = vec![cue_id];
        if let Some(cue) = cue_lists[list_index].get_mut(&cue_id) {
            fired.extend(cue.take_fired_cue_ids());
        }

        // All action cue side effects use the shared recursive dispatcher.
        let action_result = self.dispatch_fired_cues_with_guards(cue_lists, list_index, &fired, dispatched, continuation_guard);
        fired.extend(action_result.fired);
        let mut stopped = top_level_stopped;
        stopped.extend(number_stopped_ids);
        stopped.extend(action_result.stopped);
        let commanded = action_result.triggered;

        // Read continue-mode metadata after go() (state may have changed for
        // instant cues that complete synchronously).
        let (continue_mode, post_wait, is_still_running, holds_playhead) = cue_lists[list_index]
            .cues
            .iter()
            .find(|c| c.id() == cue_id)
            .map(|c| {
                (
                    c.continue_mode(),
                    c.post_wait(),
                    c.state() == CueState::Running,
                    c.holds_playhead(),
                )
            })
            .ok_or_else(|| anyhow!("Cue not found after go: {:?}", cue_id))?;
        let source_generation = cue_lists[list_index]
            .get(&cue_id)
            .map(|cue| cue.play_generation())
            .unwrap_or(0);
        let execution_started = !source_was_active || source_generation != source_generation_before;

        let continuation_token =
            if execution_started && continue_mode != ContinueMode::DoNotContinue {
                match (continuation_successors, Some(source_generation)) {
                    (Some(successors), Some(generation)) => {
                        Some(cue_lists[list_index].bind_continuation(cue_id, generation, successors))
                    }
                    _ => {
                        cue_lists[list_index].remove_continuation_plan(cue_id);
                        None
                    }
                }
            } else if execution_started {
                cue_lists[list_index].remove_continuation_plan(cue_id);
                None
            } else {
                None
            };

        // Sequential groups retain the outer Playhead while running so that
        // subsequent GOs are routed into the group's internal sequence via
        // absorbs_go().  The advance_playhead() already moved the Playhead
        // forward; we move it back here.  The event loop will advance it again
        // once the group completes.
        if is_still_running && holds_playhead {
            cue_lists[list_index].playhead_cue_id = Some(cue_id);
        }

        // Determine whether to chain immediately:
        //
        // • AutoContinue + post_wait = 0 → always chain now (audio or instant).
        //   Mark the flag so the event loop skips this cue.
        // • AutoFollow on an instant cue  → chain now (cue already completed).
        //   Audio AutoFollow is handled by the event loop on voice completion.
        let chain_now = execution_started
            && ((continue_mode == ContinueMode::AutoContinue && post_wait.is_zero())
                || (!is_still_running
                    && continue_mode == ContinueMode::AutoFollow
                    && post_wait.is_zero()));

        if execution_started && continue_mode == ContinueMode::AutoContinue && post_wait.is_zero() {
            if let Some(cue) = cue_lists[list_index].get_mut(&cue_id) {
                cue.mark_auto_continue_fired();
            }
        }

        // Cues a Command cue acted on are reported as triggered so the UI
        // refreshes their row — their state changed without them being GO'd.
        let mut triggered = vec![cue_id];
        triggered.extend(commanded);

        if chain_now {
            let mut rest = if let Some(token) = continuation_token {
                let plan = cue_lists[list_index]
                    .continuation_plan(cue_id)
                    .filter(|plan| plan.token == token)
                    .cloned();
                if let Some(plan) = plan {
                    cue_lists[list_index].take_continuation_plan(cue_id);
                    if let Some(target_id) = cue_lists[list_index].next_continuation_target(&plan) {
                        cue_lists[list_index].playhead_cue_id = Some(target_id);
                        if continuation_guard.insert(cue_id) {
                            self.go_in_lists_with_guards(cue_lists, list_index, dispatched, continuation_guard)?
                        } else { Self::empty_go_result() }
                    } else { Self::empty_go_result() }
                } else {
                    Self::empty_go_result()
                }
            } else {
                Self::empty_go_result()
            };
            triggered.append(&mut rest.triggered);
            fired.append(&mut rest.fired);
            stopped.extend(rest.stopped);
        }

        dedup_ids(&mut fired);
        dedup_ids(&mut triggered);
        dedup_ids(&mut stopped);
        Ok(GoResult {
            triggered,
            fired,
            stopped,
        })
    }

    // -----------------------------------------------------------------------
    // CART MODE — trigger by ID
    // -----------------------------------------------------------------------

    /// Trigger a specific cue by ID (Cart Mode).
    ///
    /// Parks the Playhead on `cue_id` then fires it via the normal GO path so
    /// Auto-Continue / Auto-Follow chains still work.
    pub fn go_by_id(&mut self, cue_list: &mut CueList, cue_id: &CueId) -> Result<GoResult> {
        cue_list.set_playhead(Some(*cue_id))?;
        self.go(cue_list)
    }

    /// Park the owning list on a UUID-resolved cue and run the normal GO path.
    /// Cart, MIDI, and timecode triggers must keep ordinary GO side effects.
    pub fn go_by_id_in_workspace(
        &mut self,
        cue_lists: &mut [CueList],
        cue_id: &CueId,
    ) -> Result<GoResult> {
        let list_index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        cue_lists[list_index].set_playhead(Some(*cue_id))?;
        self.go_in_lists(cue_lists, list_index)
    }

    /// Hard-stop selected Fade targets wherever they live. Return the active
    /// cue IDs that changed so the event loop can publish their exact states.
    pub(crate) fn hard_stop_targets_in_workspace(
        &mut self,
        cue_lists: &mut [CueList],
        target_ids: &[CueId],
    ) -> Vec<CueId> {
        let mut stopped = Vec::new();
        let mut seen = HashSet::new();
        for target_id in target_ids.iter().copied() {
            if !seen.insert(target_id) { continue; }
            let Some(list_index) = cue_lists.iter().position(|list| list.get_recursive(&target_id).is_some()) else { continue; };
            if id_is_background_protected(&cue_lists[list_index].cues, target_id, false) { continue; }
            let mut subtree_ids = HashSet::new();
            let mut active_ids = Vec::new();
            if let Some(target) = cue_lists[list_index].get_recursive(&target_id) {
                collect_subtree_ids(target, &mut subtree_ids);
                collect_running_ids(target, &mut active_ids);
            }
            if !active_ids.is_empty() {
                if let Some(target) = cue_lists[list_index].get_mut_recursive(&target_id) {
                    stopped.extend(stop_preserving_background(target, &self.context, true));
                }
            }
            for id in subtree_ids {
                if !id_is_background_protected(&cue_lists[list_index].cues, id, false) { cue_lists[list_index].remove_continuation_plan(id); }
            }
        }
        dedup_ids(&mut stopped);
        stopped
    }

    pub fn stop_cue_in_workspace(&mut self, cue_lists: &mut [CueList], cue_id: &CueId) -> Result<()> {
        let index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        if id_is_background_protected(&cue_lists[index].cues, *cue_id, false) { return Ok(()); }
        let mut affected = HashSet::new();
        if let Some(cue) = cue_lists[index].get_recursive(cue_id) { collect_unprotected_subtree_ids(cue, false, &mut affected); }
        let _ = stop_preserving_background_result(cue_lists[index].get_mut_recursive(cue_id).unwrap(), &self.context, false)?;
        for id in affected { cue_lists[index].remove_continuation_plan(id); }
        Ok(())
    }

    pub fn stop_cue_explicit_in_workspace(&mut self, cue_lists: &mut [CueList], cue_id: &CueId) -> Result<()> {
        let index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        let mut affected = HashSet::new();
        if let Some(cue) = cue_lists[index].get_recursive(cue_id) { collect_subtree_ids(cue, &mut affected); }
        cue_lists[index].get_mut_recursive(cue_id).unwrap().stop(&self.context)?;
        for id in affected { cue_lists[index].remove_continuation_plan(id); }
        Ok(())
    }

    pub fn hard_stop_cue_in_workspace(&mut self, cue_lists: &mut [CueList], cue_id: &CueId) -> Result<()> {
        let index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        if id_is_background_protected(&cue_lists[index].cues, *cue_id, false) { return Ok(()); }
        let mut affected = HashSet::new();
        if let Some(cue) = cue_lists[index].get_recursive(cue_id) { collect_unprotected_subtree_ids(cue, false, &mut affected); }
        let _ = stop_preserving_background_result(cue_lists[index].get_mut_recursive(cue_id).unwrap(), &self.context, true)?;
        for id in affected { cue_lists[index].remove_continuation_plan(id); }
        Ok(())
    }

    pub fn pause_cue_in_workspace(&mut self, cue_lists: &mut [CueList], cue_id: &CueId) -> Result<()> {
        let index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        cue_lists[index].get_mut_recursive(cue_id).unwrap().pause(&self.context)
    }

    pub fn resume_cue_in_workspace(&mut self, cue_lists: &mut [CueList], cue_id: &CueId) -> Result<()> {
        let index = cue_lists.iter().position(|list| list.get_recursive(cue_id).is_some())
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        cue_lists[index].get_mut_recursive(cue_id).unwrap().resume(&self.context)
    }

    /// Start targets requested by a Number after its final post-wait. This is
    /// deliberately separate from outer Playhead GO: the Number has already
    /// completed and the selected targets must not move the Playhead.
    pub fn start_number_targets(
        &mut self,
        cue_list: &mut CueList,
        source_id: CueId,
        target_ids: &[CueId],
    ) -> GoResult {
        let source_descendants: HashSet<CueId> = cue_list
            .get_recursive(&source_id)
            .map(|cue| {
                let mut ids = HashSet::new();
                collect_subtree_ids(cue, &mut ids);
                ids
            })
            .unwrap_or_default();
        let mut fired = Vec::new();
        let mut triggered = Vec::new();
        let mut stopped = Vec::new();
        let mut seen = HashSet::new();
        for target_id in target_ids.iter().copied() {
            if !seen.insert(target_id) || source_descendants.contains(&target_id) {
                continue;
            }
            let nested_context = cue_list.get(&target_id).is_none()
                .then(|| self.context.for_visual_child(None));
            let target_context = nested_context.as_ref().unwrap_or(&self.context);
            let started = if let Some(target) = cue_list.get_mut_recursive(&target_id) {
                if target.is_disabled() || target.is_running() || target.is_paused() {
                    false
                } else if target.go(target_context).is_ok() {
                    fired.push(target_id);
                    fired.extend(target.take_fired_cue_ids());
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if started {
                triggered.push(target_id);
            }
        }
        if !fired.is_empty() {
            let result = self.dispatch_fired_cues(cue_list, &fired);
            fired.extend(result.fired);
            triggered.extend(result.triggered);
            stopped.extend(result.stopped);
        }
        dedup_ids(&mut fired);
        dedup_ids(&mut triggered);
        dedup_ids(&mut stopped);
        GoResult { triggered, fired, stopped }
    }

    pub(crate) fn continue_visual_crossfade(
        &mut self,
        cue_lists: &mut [CueList],
        list_index: usize,
        source_id: CueId,
    ) -> Result<GoResult> {
        let list = &cue_lists[list_index];
        let fade_target = (|| {
            let plan = list.continuation_plan(source_id)?;
            let source = list.get(&source_id)?;
            if source.continue_mode() != ContinueMode::AutoFollow
                || source.play_generation() != plan.source_generation
            {
                return None;
            }
            let target_id = list.next_continuation_target(plan)?;
            let target = list.get(&target_id)?;
            Some((target_id, plan_visual_crossfade(source, target, &self.context)?))
        })();
        let Some((target_id, fade)) = fade_target else {
            return Ok(Self::empty_go_result());
        };
        let playhead = list.playhead_cue_id;
        cue_lists[list_index].playhead_cue_id = Some(target_id);
        let mut transport = Transport::new(self.context.with_automatic_visual_crossfade(target_id, fade));
        let result = transport.go_in_lists(cue_lists, list_index);
        if result.is_ok() {
            cue_lists[list_index].take_continuation_plan(source_id);
        } else {
            cue_lists[list_index].playhead_cue_id = playhead;
        }
        result
    }

    /// Dispatch a delayed continuation from its source list. The source's
    /// generation and token are checked before the frozen successor is read.
    pub fn continue_from_source_in_workspace(
        &mut self,
        cue_lists: &mut [CueList],
        source_list: usize,
        source_id: CueId,
        token: u64,
    ) -> Result<GoResult> {
        let Some(list) = cue_lists.get(source_list) else { return Ok(Self::empty_go_result()); };
        let Some(plan) = list.continuation_plan(source_id).cloned() else { return Ok(Self::empty_go_result()); };
        if plan.token != token || plan.source_id != source_id { return Ok(Self::empty_go_result()); }
        let valid = list.get_recursive(&source_id).is_some_and(|source| {
            source.play_generation() == plan.source_generation
                && source.continue_mode() != ContinueMode::DoNotContinue
                && source.auto_continue_marker() != Some(false)
        });
        if !valid { cue_lists[source_list].remove_continuation_plan(source_id); return Ok(Self::empty_go_result()); }
        cue_lists[source_list].take_continuation_plan(source_id);
        let Some(target_id) = cue_lists[source_list].next_continuation_target(&plan) else { return Ok(Self::empty_go_result()); };
        cue_lists[source_list].playhead_cue_id = Some(target_id);
        self.go_in_lists(cue_lists, source_list)
    }

    /// Start delayed Number targets across the workspace. Preserve the saved
    /// target order and reject every cue inside the Number's own Group tree.
    pub fn start_number_targets_in_workspace(
        &mut self,
        cue_lists: &mut [CueList],
        source_list: usize,
        source_id: CueId,
        target_ids: &[CueId],
    ) -> GoResult {
        let source_tree: HashSet<CueId> = cue_lists.get(source_list)
            .and_then(|list| list.get_recursive(&source_id))
            .map(|cue| { let mut ids = HashSet::new(); collect_subtree_ids(cue, &mut ids); ids })
            .unwrap_or_default();
        let mut ordered = target_ids.to_vec();
        dedup_ids(&mut ordered);
        let mut fired = Vec::new();
        let mut triggered = Vec::new();
        let mut started_ids = Vec::new();
        let mut dispatched = HashSet::new();
        let mut continuation_guard = HashSet::new();
        for id in ordered.into_iter().filter(|id| !source_tree.contains(id)) {
            let Some(index) = cue_lists.iter().position(|list| list.get_recursive(&id).is_some()) else { continue; };
            let successors = cue_lists[index].continuation_successors(id);
            let Some((generation_before, allowed)) = cue_lists[index].get_recursive(&id)
                .map(|target| (target.play_generation(), !target.is_disabled() && !target.is_running() && !target.is_paused())) else { continue; };
            if !allowed { continue; }
            let mut nested = Vec::new();
            let nested_context = cue_lists[index].get(&id).is_none()
                .then(|| self.context.for_visual_child(None));
            let target_context = nested_context.as_ref().unwrap_or(&self.context);
            let started = if let Some(target) = cue_lists[index].get_mut_recursive(&id) {
                if target.go(target_context).is_ok() { nested.extend(target.take_fired_cue_ids()); true } else { false }
            } else { false };
            if started {
                let continuation = cue_lists[index].get_recursive(&id).and_then(|target| {
                    (target.play_generation() != generation_before && target.continue_mode() != ContinueMode::DoNotContinue)
                        .then_some(target.play_generation())
                });
                if let (Some(generation), Some(successors)) = (continuation, successors) {
                    cue_lists[index].bind_continuation(id, generation, successors);
                } else { cue_lists[index].remove_continuation_plan(id); }
                fired.push(id);
                fired.extend(nested);
                triggered.push(id);
                started_ids.push((index, id));
            }
        }
        let mut result = self.dispatch_fired_cues_with_guards(cue_lists, source_list, &fired, &mut dispatched, &mut continuation_guard);
        result.fired.extend(fired);
        result.triggered.extend(triggered);
        for (index, source_id) in started_ids {
            if let Ok(mut chained) = self.fire_immediate_continuation(cue_lists, index, source_id, &mut dispatched, &mut continuation_guard) {
                result.fired.append(&mut chained.fired);
                result.triggered.append(&mut chained.triggered);
                result.stopped.append(&mut chained.stopped);
            }
        }
        dedup_ids(&mut result.fired);
        dedup_ids(&mut result.triggered);
        result
    }

    // -----------------------------------------------------------------------
    // STOP / PAUSE / RESUME
    // -----------------------------------------------------------------------

    /// Stop a specific cue (with soft fade-out).
    pub fn stop_cue(&mut self, cue_list: &mut CueList, cue_id: &CueId) -> Result<()> {
        if id_is_background_protected(&cue_list.cues, *cue_id, false) { return Ok(()); }
        let cue = cue_list
            .get_mut_recursive(cue_id)
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        let mut affected = HashSet::new();
        collect_unprotected_subtree_ids(cue, false, &mut affected);
        let _ = stop_preserving_background_result(cue, &self.context, false)?;
        for id in affected { cue_list.remove_continuation_plan(id); }
        Ok(())
    }

    /// Hard-stop a specific cue (immediate cut, no fade).
    pub fn hard_stop_cue(&mut self, cue_list: &mut CueList, cue_id: &CueId) -> Result<()> {
        if id_is_background_protected(&cue_list.cues, *cue_id, false) { return Ok(()); }
        let cue = cue_list
            .get_mut_recursive(cue_id)
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        let mut affected = HashSet::new();
        collect_unprotected_subtree_ids(cue, false, &mut affected);
        let _ = stop_preserving_background_result(cue, &self.context, true)?;
        for id in affected { cue_list.remove_continuation_plan(id); }
        Ok(())
    }

    /// Stop all running cues with a soft fade-out.
    pub fn stop_all(&mut self, cue_list: &mut CueList) -> Result<()> {
        // Release held visual layers first. Stopping a containing Group also
        // resets its children, so their retained handles must be consumed now.
        let mut retained_ids = Vec::new();
        for cue in &cue_list.cues {
            collect_retained_output_ids(cue.as_ref(), &mut retained_ids);
        }
        for id in retained_ids {
            if id_is_background_protected(&cue_list.cues, id, false) { continue; }
            if let Some(cue) = cue_list.get_mut_recursive(&id) {
                let _ = stop_preserving_background(cue, &self.context, false);
            }
            cue_list.remove_continuation_plan(id);
        }

        let running_ids: Vec<CueId> = cue_list
            .cues
            .iter()
            .filter(|c| c.is_running() || c.is_paused())
            .map(|c| c.id())
            .collect();

        for id in running_ids {
            if let Some(cue) = cue_list.get_mut(&id) {
                let _ = stop_preserving_background(cue, &self.context, false);
            }
            if !id_is_background_protected(&cue_list.cues, id, false) { cue_list.remove_continuation_plan(id); }
        }
        clear_unprotected_continuation_plans(cue_list);
        Ok(())
    }

    /// Panic stop (double-Escape): hard-stop all running cues in every list,
    /// then cut everything the engines output regardless of cue bookkeeping.
    ///
    /// The per-cue pass alone is not enough: a cue whose state desynced from
    /// its engine voice (state says Standby/Completed but the voice still
    /// plays) is invisible to the `is_running()` filter and unstoppable
    /// through its own `hard_stop()`. The engine-level backstop silences those
    /// too, and the reset pass clears stale bookkeeping in every list.
    pub fn hard_stop_all(&mut self, cue_lists: &mut [CueList]) -> Result<()> {
        for cue_list in cue_lists.iter_mut() {
            let cue_ids = cue_list.all_cue_ids();
            for id in cue_ids {
                if id_is_background_protected(&cue_list.cues, id, false) { continue; }
                let cue_is_active = cue_list
                    .get_recursive(&id)
                    .is_some_and(|cue| cue.is_running() || cue.is_paused());
                if cue_is_active {
                    if let Some(cue) = cue_list.get_mut_recursive(&id) {
                        let _ = stop_preserving_background(cue, &self.context, true);
                    }
                }
                cue_list.remove_continuation_plan(id);
            }
            for cue in cue_list.cues.iter_mut() {
                let _ = reset_preserving_background(cue.as_mut(), &self.context);
            }
            for id in cue_list.all_cue_ids() {
                if !id_is_background_protected(&cue_list.cues, id, false) { cue_list.remove_continuation_plan(id); }
            }
        }

        let mut keep_audio = Vec::new();
        let mut keep_visual = Vec::new();
        for cue_list in cue_lists.iter() {
            for cue in &cue_list.cues { collect_protected_voices(cue.as_ref(), false, &self.context, &mut keep_audio, &mut keep_visual); }
        }
        dedup_ids(&mut keep_audio);
        dedup_ids(&mut keep_visual);
        let _ = self.context.audio_engine.panic_stop_all_except(&keep_audio);
        self.context.output_engine.panic_stop_except(&keep_audio, &keep_visual);
        let protected_browser_owner = self.context.output_engine.browser_surface_owner_id().is_some_and(|owner_id| {
            cue_lists.iter().any(|list| id_is_background_protected(&list.cues, owner_id, false))
        });
        if !protected_browser_owner { let _ = self.context.output_engine.clear_browser_surface(true); }
        Ok(())
    }

    /// Pause a specific cue.
    pub fn pause_cue(&mut self, cue_list: &mut CueList, cue_id: &CueId) -> Result<()> {
        let cue = cue_list
            .get_mut_recursive(cue_id)
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        cue.pause(&self.context)
    }

    /// Resume a paused cue.
    pub fn resume_cue(&mut self, cue_list: &mut CueList, cue_id: &CueId) -> Result<()> {
        let cue = cue_list
            .get_mut_recursive(cue_id)
            .ok_or_else(|| anyhow!("Cue not found: {:?}", cue_id))?;
        cue.resume(&self.context)
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use anyhow::Result;
    use crossbeam_channel::unbounded;
    use uuid::Uuid;

    use crate::{
        cue::{group_cue::GroupCue, text_cue::TextCue, timer_cue::TimerCue, video_cue::VideoCue, traits::{Cue, RuntimeState}, types::CueState},
        engine::{audio_engine::AudioEngine, dmx_engine::DmxEngine, engine_traits::OutputEngineApi, output_engine::ContentRequest},
        preferences::MachineAudioConfig,
    };

    #[derive(Default)]
    struct RecordingOutput {
        position_ms: std::sync::atomic::AtomicU64,
        starts: std::sync::Mutex<Vec<(VoiceId, bool, Option<crate::engine::output_engine::AutomaticVisualCrossfade>)>>,
    }

    impl OutputEngineApi for RecordingOutput {
        fn show_content(&self, req: ContentRequest<'_>) -> Result<Uuid> {
            let voice = Uuid::new_v4();
            self.starts.lock().unwrap().push((voice, req.preload, req.automatic_crossfade));
            Ok(voice)
        }
        fn can_automatically_crossfade(
            &self, outgoing: VoiceId, route: crate::engine::output_engine::VisualCrossfadeRoute<'_>, _needs_slot: bool,
        ) -> bool {
            route.output_id == Some("main") && self.starts.lock().unwrap().iter().any(|(voice, _, _)| *voice == outgoing)
        }
        fn crossfade_video_position(&self, _voice: VoiceId) -> Option<u64> {
            Some(self.position_ms.load(std::sync::atomic::Ordering::Relaxed))
        }
        fn crossfade_preloaded(
            &self, incoming: VoiceId, fade: crate::engine::output_engine::AutomaticVisualCrossfade,
            _style: crate::engine::output_engine::LayerStyle,
        ) -> bool {
            self.starts.lock().unwrap().push((incoming, false, Some(fade)));
            true
        }
        fn stop_content(&self, _voice_id: Uuid, _visual_fade_ms: u32, _audio_fade_ms: u32) {}
        fn hard_stop_current(&self) {}
        fn panic_stop(&self) {}
        fn video_audio_voice(&self, _voice_id: Uuid) -> Option<Uuid> { None }
        fn resync_audio_to_video(&self, _voice_id: Uuid) {}
        fn get_voice_opacity(&self, _voice_id: Uuid) -> f32 { 1.0 }
        fn set_voice_opacity(&self, _voice_id: Uuid, _opacity: f32) {}
        fn stop_voice(&self, _voice_id: Uuid, _fade_ms: u32) -> Result<()> { Ok(()) }
        fn pause_voice(&self, _voice_id: Uuid) -> Result<()> { Ok(()) }
        fn resume_voice(&self, _voice_id: Uuid) -> Result<()> { Ok(()) }
        fn seek_voice_ms(&self, _voice_id: Uuid, _position_ms: u64) {}
        fn show_text_overlay(&self, _ass_text: &str, _screen_index: Option<u32>) {}
        fn clear_text_overlay(&self) {}
        fn begin_eof_fade_out(&self, _voice_id: Uuid, _fade_ms: u32) -> bool { false }
        fn devamp_voice(&self, _voice_id: Uuid, _stop_at_end: bool) {}
        fn start_preloaded(&self, _voice_id: Uuid) -> bool { false }
    }

    fn test_context() -> CueContext {
        context_with_output(Arc::new(RecordingOutput::default()))
    }

    fn context_with_output(output: Arc<RecordingOutput>) -> CueContext {
        let (events, _receiver) = unbounded();
        CueContext::new(
            AudioEngine::new_silent(&MachineAudioConfig::default()), output, events, 0,
            Vec::new(), None, None, Vec::new(), Arc::new(DmxEngine::new()),
            Vec::new(), Vec::new(), Vec::new(), 256,
        )
    }

    #[test]
    fn automatic_crossfade_go_starts_the_next_video_once_with_or_without_preload() {
        use std::{sync::atomic::Ordering, time::Duration};

        for preloaded in [false, true] {
            let output = Arc::new(RecordingOutput::default());
            let context = context_with_output(output.clone());
            let mut transport = Transport::new(context.clone());
            let mut source = VideoCue::new();
            source.file_path = Some("first.mp4".into());
            source.output_id = Some("main".into());
            source.start_time = Some(Duration::from_secs(3));
            source.end_time = Some(Duration::from_secs(9));
            source.set_runtime_duration(Duration::from_secs(10));
            source.accept_preloaded_audio(Arc::new(vec![0.0; 480_000]), 1, 48_000, Duration::from_secs(10));
            source.set_continue_mode(ContinueMode::AutoFollow);
            source.crossfade.out_ms = 1_000;
            let source_id = source.id();

            let mut target = VideoCue::new();
            target.file_path = Some("second.mp4".into());
            target.output_id = Some("main".into());
            target.set_runtime_duration(Duration::from_secs(10));
            target.accept_preloaded_audio(Arc::new(vec![0.0; 480_000]), 1, 48_000, Duration::from_secs(10));
            target.set_continue_mode(ContinueMode::AutoFollow);
            if preloaded {
                target.preload(&context).unwrap();
            }
            let target_id = target.id();

            let mut overlay = TextCue::new();
            overlay.text = "Overlay".into();
            let overlay_id = overlay.id();
            let mut list = CueList::new("Crossfade");
            list.push(Box::new(source));
            list.push(Box::new(target));
            list.push(Box::new(overlay));
            let mut lists = [list];
            assert_eq!(transport.go_in_lists(&mut lists, 0).unwrap().fired, [source_id]);
            lists[0].get_mut(&overlay_id).unwrap().go(&context).unwrap();
            let outgoing = lists[0].get(&source_id).unwrap().playing_voice_id().unwrap();
            output.position_ms.store(7_999, Ordering::Relaxed);
            assert!(transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap().fired.is_empty());

            output.position_ms.store(8_250, Ordering::Relaxed);
            {
                let source = lists[0].get_mut(&source_id).unwrap();
                source.pause(&context).unwrap();
            }
            assert!(transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap().fired.is_empty());
            lists[0].get_mut(&source_id).unwrap().resume(&context).unwrap();
            lists[0].get_mut(&target_id).unwrap().set_pre_wait(Duration::from_millis(100));
            assert!(transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap().fired.is_empty());
            lists[0].get_mut(&target_id).unwrap().set_pre_wait(Duration::ZERO);
            lists[0].get_mut(&source_id).unwrap().set_post_wait(Duration::from_millis(100));
            assert!(transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap().fired.is_empty());
            lists[0].get_mut(&source_id).unwrap().set_post_wait(Duration::ZERO);

            assert_eq!(lists[0].get(&overlay_id).unwrap().state(), CueState::Running);
            let result = transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap();
            assert_eq!(result.fired, [target_id]);
            assert_eq!(result.triggered, [target_id]);
            assert_eq!(result.stopped, [overlay_id]);
            assert_eq!(lists[0].get(&overlay_id).unwrap().state(), CueState::Standby);
            assert_eq!(lists[0].get(&source_id).unwrap().state(), CueState::Running);
            assert_eq!(lists[0].get(&target_id).unwrap().state(), CueState::Running);
            assert!(lists[0].continuation_plan(source_id).is_none());
            assert!(transport.continue_visual_crossfade(&mut lists, 0, source_id).unwrap().fired.is_empty());
            let starts = output.starts.lock().unwrap();
            assert_eq!(starts.len(), if preloaded { 3 } else { 2 });
            let (incoming, _, fade) = starts.last().unwrap();
            if preloaded {
                assert_eq!(*incoming, starts[0].0);
            }
            let fade = fade.unwrap();
            assert_eq!(fade.outgoing, outgoing);
            assert_eq!(fade.duration_ms, 750);
        }
    }

    #[test]
    fn persisted_number_flow_targets_exclude_the_number_tree() {
        let number_id = Uuid::new_v4();
        let nested_action_id = Uuid::new_v4();
        let external_id = Uuid::new_v4();
        let source_tree_ids = HashSet::from([number_id, nested_action_id]);

        assert!(!is_external_number_flow_target(&source_tree_ids, number_id));
        assert!(!is_external_number_flow_target(&source_tree_ids, nested_action_id));
        assert!(is_external_number_flow_target(&source_tree_ids, external_id));
    }

    #[test]
    fn protected_number_keeps_nested_timer_overlay_and_signal_voice() {
        let mut timer = TimerCue::new();
        let timer_id = timer.id();
        let sound_id = Uuid::new_v4();
        timer.restore_runtime_state(RuntimeState {
            state: CueState::Running,
            voice_id: Some(sound_id),
            started_at: None,
            action_started_at: None,
        });
        let mut nested = GroupCue::new();
        nested.children.push(Box::new(timer));
        let mut number = GroupCue::new_number();
        number.set_background_screensaver(true);
        number.children.push(Box::new(nested));

        let mut audio = Vec::new();
        let mut visual = Vec::new();
        collect_protected_voices(&number, false, &test_context(), &mut audio, &mut visual);

        assert!(visual.contains(&timer_id), "Timer owner UUID must reach panic_stop_except keep_visual");
        assert!(audio.contains(&sound_id), "active Timer signal voice must reach keep_audio");
    }
}
