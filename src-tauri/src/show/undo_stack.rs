use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
    time::Duration,
};

use serde::Serialize;
use uuid::Uuid;

use super::cue_history::{describe_change, invert_change, ChangeKind, CueChange};
pub(crate) use super::cue_history::{references, HistoryError};

const MAX_UNDO: usize = 50;

#[derive(Clone)]
pub struct CueSnapshot {
    pub json: serde_json::Value,
}

/// Decoded PCM is retained independently from the serialized cue hierarchy.
pub type DecodedAudio = (Arc<Vec<f32>>, u16, u32, Duration);

#[derive(Clone)]
pub struct Snapshot {
    pub cue_list_id: Uuid,
    pub cues: Vec<CueSnapshot>,
    pub decoded_audio: HashMap<Uuid, DecodedAudio>,
    pub playhead_id: Option<Uuid>,
}

#[derive(Clone)]
struct Action {
    id: u64,
    created_at_ms: i64,
    snapshot: Arc<Snapshot>,
}

#[derive(Serialize)]
pub struct CueHistoryEntry {
    id: u64,
    kind: ChangeKind,
    cues: Vec<CueChange>,
    created_at_ms: i64,
}

#[derive(Default)]
pub struct UndoStack {
    past: Vec<Action>,
    future: Vec<Action>,
    last_action_id: u64,
}

impl UndoStack {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.past.clear();
        self.future.clear();
    }

    pub fn remove_list(&mut self, cue_list_id: Uuid) {
        self.past
            .retain(|action| action.snapshot.cue_list_id != cue_list_id);
        self.future
            .retain(|action| action.snapshot.cue_list_id != cue_list_id);
    }

    pub fn push_action(&mut self, snapshot: Snapshot) {
        self.future
            .retain(|action| action.snapshot.cue_list_id != snapshot.cue_list_id);
        self.last_action_id += 1;
        self.past.push(Action {
            id: self.last_action_id,
            created_at_ms: chrono::Utc::now().timestamp_millis(),
            snapshot: Arc::new(snapshot),
        });
        if self.past.len() + self.future.len() > MAX_UNDO {
            if self.past.len() > 1 {
                self.past.remove(0);
            } else {
                // Furthest redo state for its list. Earlier redo states still form a prefix.
                self.future.remove(0);
            }
        }
    }

    pub fn capture_history(&self, cue_list_id: Uuid) -> HistoryView {
        HistoryView(
            self.past
                .iter()
                .filter(|action| action.snapshot.cue_list_id == cue_list_id)
                .cloned()
                .collect(),
        )
    }

    #[cfg(test)]
    fn history(&self, current: &Snapshot) -> Vec<CueHistoryEntry> {
        self.capture_history(current.cue_list_id).entries(current)
    }

    pub(crate) fn undo_history_action(
        &self,
        current: &Snapshot,
        expected_head_id: u64,
        target_id: u64,
    ) -> Result<(Snapshot, BTreeSet<Uuid>, Option<usize>), HistoryError> {
        let head = self
            .latest_undo_target(current)
            .ok_or(HistoryError::Stale)?;
        if self.past[head].id != expected_head_id {
            return Err(HistoryError::Stale);
        }
        let index = self
            .past
            .iter()
            .position(|action| {
                action.id == target_id && action.snapshot.cue_list_id == current.cue_list_id
            })
            .ok_or(HistoryError::Missing)?;
        let before = self.past[index].snapshot.as_ref();
        let mut following = self.past[index + 1..]
            .iter()
            .filter(|action| action.snapshot.cue_list_id == current.cue_list_id)
            .map(|action| action.snapshot.as_ref())
            .chain(std::iter::once(current));
        let after = following.next().unwrap();
        if describe_change(before, after).is_none() {
            return Err(HistoryError::Missing);
        }

        let (snapshot, removed) = invert_change(before, after, following, current)?;
        Ok((snapshot, removed, (index == head).then_some(index)))
    }
    pub fn latest_undo_target(&self, current: &Snapshot) -> Option<usize> {
        let mut after = current;
        for (index, action) in self.past.iter().enumerate().rev() {
            if action.snapshot.cue_list_id != current.cue_list_id {
                continue;
            }
            if describe_change(&action.snapshot, after).is_some() {
                return Some(index);
            }
            after = &action.snapshot;
        }
        None
    }

    pub fn undo_snapshot(&self, target: usize) -> &Snapshot {
        &self.past[target].snapshot
    }

    pub fn redo_snapshot(&self, cue_list_id: Uuid) -> Option<&Snapshot> {
        self.future
            .iter()
            .rev()
            .find(|action| action.snapshot.cue_list_id == cue_list_id)
            .map(|action| action.snapshot.as_ref())
    }

    /// Transfer the latest action to redo and discard trailing no-op snapshots.
    pub fn finish_undo(&mut self, target: usize, current: Snapshot) {
        let cue_list_id = current.cue_list_id;
        let action = self.past.remove(target);
        for index in (target..self.past.len()).rev() {
            if self.past[index].snapshot.cue_list_id == cue_list_id {
                self.past.remove(index);
            }
        }
        self.future.push(Action {
            snapshot: Arc::new(current),
            ..action
        });
    }
    pub fn finish_redo(&mut self, current: Snapshot) {
        if let Some(index) = self
            .future
            .iter()
            .rposition(|action| action.snapshot.cue_list_id == current.cue_list_id)
        {
            let action = self.future.remove(index);
            self.past.push(Action {
                snapshot: Arc::new(current),
                ..action
            });
        }
    }
}

pub struct HistoryView(Vec<Action>);

impl HistoryView {
    pub fn entries(&self, current: &Snapshot) -> Vec<CueHistoryEntry> {
        let mut after = current;
        let mut entries = Vec::new();
        for action in self.0.iter().rev() {
            if let Some((kind, cues)) = describe_change(&action.snapshot, after) {
                entries.push(CueHistoryEntry {
                    id: action.id,
                    kind,
                    cues,
                    created_at_ms: action.created_at_ms,
                });
            }
            after = &action.snapshot;
        }
        entries
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn cue(id: Uuid, name: &str) -> CueSnapshot {
        CueSnapshot {
            json: json!({ "id": id, "type": "audio", "name": name, "volume_db": 0.0 }),
        }
    }

    fn snapshot(cues: Vec<CueSnapshot>) -> Snapshot {
        Snapshot {
            cue_list_id: Uuid::new_v4(),
            cues,
            playhead_id: None,
            decoded_audio: HashMap::new(),
        }
    }

    #[test]
    fn history_undo_keeps_other_fields_and_cues_and_itself_has_undo_and_redo() {
        let audio = Uuid::new_v4();
        let other = Uuid::new_v4();
        let base = snapshot(vec![cue(audio, "Music"), cue(other, "Image")]);
        let mut renamed = base.clone();
        renamed.cues[0].json["name"] = json!("Intro");
        let mut edited = renamed.clone();
        edited.cues[0].json["volume_db"] = json!(2.0);
        edited.cues[1].json["name"] = json!("Logo");
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(renamed.clone());
        let history = stack.history(&edited);
        let row = serde_json::to_value(&history[0]).unwrap();
        assert_eq!(row["cues"][0]["changes"], json!(["volume_db"]));
        assert_eq!(row["cues"][1]["name"], "Logo");

        let (reverted, _, latest) = stack
            .undo_history_action(&edited, history[0].id, history[1].id)
            .unwrap();
        assert!(latest.is_none());
        assert_eq!(reverted.cues[0].json["name"], "Music");
        assert_eq!(reverted.cues[0].json["volume_db"], 2.0);
        assert_eq!(reverted.cues[1].json["name"], "Logo");
        stack.push_action(edited.clone());

        let history = stack.history(&reverted);
        assert!(matches!(
            stack.undo_history_action(&reverted, history[0].id, history[2].id),
            Err(HistoryError::Conflict)
        ));

        let index = stack.latest_undo_target(&reverted).unwrap();
        let undo_result = stack.undo_snapshot(index).clone();
        assert_eq!(undo_result.cues[0].json, edited.cues[0].json);
        assert_eq!(undo_result.cues[1].json, edited.cues[1].json);
        stack.finish_undo(index, reverted.clone());
        let index = stack.latest_undo_target(&undo_result).unwrap();
        assert_eq!(
            stack.undo_snapshot(index).cues[0].json,
            renamed.cues[0].json
        );
        stack.finish_undo(index, undo_result);
        assert_eq!(
            stack.redo_snapshot(reverted.cue_list_id).unwrap().cues[1].json,
            edited.cues[1].json
        );
        stack.finish_redo(renamed);
        assert_eq!(
            stack.redo_snapshot(reverted.cue_list_id).unwrap().cues[0].json,
            reverted.cues[0].json
        );
    }

    #[test]
    fn history_rejects_repeated_fields_even_when_their_current_value_matches() {
        let base = snapshot(vec![cue(Uuid::new_v4(), "A")]);
        let mut renamed = base.clone();
        renamed.cues[0].json["name"] = json!("B");
        let mut edited = renamed.clone();
        edited.cues[0].json["name"] = json!("C");
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(renamed.clone());
        stack.push_action(edited);
        let history = stack.history(&renamed);
        assert!(matches!(
            stack.undo_history_action(&renamed, history[0].id, history[2].id),
            Err(HistoryError::Conflict)
        ));
        assert!(matches!(
            stack.undo_history_action(&renamed, history[1].id, history[2].id),
            Err(HistoryError::Stale)
        ));
    }

    #[test]
    fn removing_an_added_cue_preserves_newer_cues_and_rejects_new_references() {
        let audio = Uuid::new_v4();
        let logo = Uuid::new_v4();
        let base = snapshot(vec![]);
        let mut added = base.clone();
        added.cues.push(cue(audio, "Music"));
        let mut current = added.clone();
        current.playhead_id = Some(audio);
        current.cues.push(cue(logo, "Logo"));
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(added);
        let history = stack.history(&current);
        let (reverted, removed, _) = stack
            .undo_history_action(&current, history[0].id, history[1].id)
            .unwrap();
        assert_eq!(removed, BTreeSet::from([audio]));
        assert_eq!(reverted.cues[0].json, current.cues[1].json);
        assert_eq!(reverted.playhead_id, Some(logo));

        current.cues[1].json["target_cue_ids"] = json!([audio]);
        assert!(matches!(
            stack.undo_history_action(&current, history[0].id, history[1].id),
            Err(HistoryError::Reference)
        ));
    }

    #[test]
    fn cannot_restore_a_deleted_cue_when_its_target_was_deleted_later() {
        let target = cue(Uuid::new_v4(), "Target");
        let mut fade = cue(Uuid::new_v4(), "Fade");
        fade.json["target_cue_ids"] = json!([target.json["id"]]);
        let base = snapshot(vec![target, fade]);
        let mut deleted = base.clone();
        deleted.cues.pop();
        let mut current = deleted.clone();
        current.cues.clear();
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(deleted);
        let history = stack.history(&current);
        assert!(matches!(
            stack.undo_history_action(&current, history[0].id, history[1].id),
            Err(HistoryError::Reference)
        ));
    }
    #[test]
    fn undo_deletion_restores_nested_cue_order_and_reuses_decoded_audio() {
        let group = Uuid::new_v4();
        let audio = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        let added = Uuid::new_v4();
        let base_group = CueSnapshot {
            json: json!({"id": group, "children": [cue(audio, "Music").json, cue(sibling, "Next").json]}),
        };
        let mut base = snapshot(vec![base_group]);
        let samples = Arc::new(vec![0.0_f32; 16]);
        base.decoded_audio
            .insert(audio, (samples.clone(), 2, 48_000, Duration::from_secs(1)));
        let mut deleted = base.clone();
        deleted.cues[0].json["children"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        deleted.decoded_audio.clear();
        let mut current = deleted.clone();
        current.cues[0].json["children"]
            .as_array_mut()
            .unwrap()
            .push(cue(added, "New").json);
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(deleted);
        let history = stack.history(&current);
        let (reverted, _, _) = stack
            .undo_history_action(&current, history[0].id, history[1].id)
            .unwrap();
        let ids = reverted.cues[0].json["children"]
            .as_array()
            .unwrap()
            .iter()
            .map(|child| child["id"].clone())
            .collect::<Vec<Value>>();
        assert_eq!(ids, vec![json!(audio), json!(sibling), json!(added)]);
        assert!(Arc::ptr_eq(&reverted.decoded_audio[&audio].0, &samples));
    }

    #[test]
    fn normalization_history_distinguishes_toggle_direction_and_detects_rate_dependency() {
        let mut base = snapshot(vec![cue(Uuid::new_v4(), "Music")]);
        base.cues[0].json["normalization"] = json!({"enabled": true, "gain_db": 3.0});
        let mut disabled = base.clone();
        disabled.cues[0].json["normalization"]["enabled"] = json!(false);
        let mut changed = disabled.clone();
        changed.cues[0].json["loop_count"] = json!(3);
        let mut stack = UndoStack::new();
        stack.push_action(base);
        stack.push_action(disabled);
        let history = stack.history(&changed);
        let row = serde_json::to_value(&history[1]).unwrap();
        assert_eq!(row["cues"][0]["changes"], json!(["normalization_disabled"]));
        let (reverted, _, _) = stack
            .undo_history_action(&changed, history[0].id, history[1].id)
            .unwrap();
        assert_eq!(reverted.cues[0].json["normalization"]["enabled"], true);
        assert_eq!(reverted.cues[0].json["loop_count"], 3);
        changed.cues[0].json["rate"] = json!(1.25);
        assert!(matches!(
            stack.undo_history_action(&changed, history[0].id, history[1].id),
            Err(HistoryError::Conflict)
        ));
    }

    #[test]
    fn normalization_history_ignores_factory_roundtrip_of_default_slices() {
        let mut before = snapshot(vec![cue(Uuid::new_v4(), "Mono")]);
        before.cues[0].json["normalization"] = json!({"enabled": true, "gain_db": 3.0});
        before.cues[0].json["slices"] = json!({"markers": [], "play_counts": []});
        let mut after = before.clone();
        after.cues[0].json["normalization"] = Value::Null;
        after.cues[0].json["slices"]["play_counts"] = json!([1]);
        let mut stack = UndoStack::new();
        stack.push_action(before);
        let history = stack.history(&after);
        let row = serde_json::to_value(&history[0]).unwrap();
        assert_eq!(row["cues"][0]["changes"], json!(["normalization_disabled"]));

        after.cues[0].json["slices"] = json!({"markers": [500], "play_counts": [1, 2]});
        let history = stack.history(&after);
        let row = serde_json::to_value(&history[0]).unwrap();
        assert_eq!(
            row["cues"][0]["changes"],
            json!(["normalization_disabled", "slices"])
        );
    }
    #[test]
    fn playhead_and_async_duration_probes_do_not_create_cue_history() {
        let id = Uuid::new_v4();
        let before = snapshot(vec![cue(id, "Audio")]);
        let mut after = before.clone();
        after.playhead_id = Some(id);
        after.cues[0].json["cached_duration_ms"] = json!(1000);
        let mut stack = UndoStack::new();
        stack.push_action(before);
        assert!(stack.history(&after).is_empty());
        assert!(stack.latest_undo_target(&after).is_none());
    }
}
