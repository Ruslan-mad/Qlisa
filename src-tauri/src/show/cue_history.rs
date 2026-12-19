use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use super::undo_stack::{CueSnapshot, Snapshot};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ChangeKind {
    Added,
    Removed,
    Moved,
    Edited,
    Normalized,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HistoryError {
    Stale,
    Missing,
    Conflict,
    Reference,
    Active,
    Restore,
}

type Parent = Option<Uuid>;

struct CueEntry<'a> {
    json: &'a Value,
    parent: Parent,
}

#[derive(Default)]
struct CueTree<'a> {
    cues: BTreeMap<Uuid, CueEntry<'a>>,
    siblings: BTreeMap<Parent, Vec<Uuid>>,
}

impl<'a> CueTree<'a> {
    fn new(snapshot: &'a Snapshot) -> Self {
        let mut tree = Self::default();
        tree.visit(snapshot.cues.iter().map(|cue| &cue.json), None);
        tree
    }

    fn visit(&mut self, values: impl Iterator<Item = &'a Value>, parent: Parent) {
        for json in values {
            let Some(id) = json["id"].as_str().and_then(|id| id.parse().ok()) else {
                continue;
            };
            self.siblings.entry(parent).or_default().push(id);
            self.cues.insert(id, CueEntry { json, parent });
            if let Some(children) = json["children"].as_array() {
                self.visit(children.iter(), Some(id));
            }
        }
    }

    fn children(&self, parent: Parent) -> &[Uuid] {
        self.siblings
            .get(&parent)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

// Cue factories normalize the default empty slice list to one play count.
fn empty_slices(value: Option<&Value>) -> bool {
    value.is_some_and(|slices| {
        slices["markers"].as_array().is_some_and(Vec::is_empty)
            && slices["play_counts"].as_array().is_some_and(|counts| {
                counts.is_empty() || (counts.len() == 1 && counts[0].as_u64() == Some(1))
            })
    })
}
fn fields<'a>(before: &'a Value, after: &'a Value) -> BTreeSet<&'a str> {
    before
        .as_object()
        .into_iter()
        .chain(after.as_object())
        .flat_map(|object| object.keys().map(String::as_str))
        .filter(|key| {
            !matches!(
                *key,
                "children"
                    | "cached_duration_ms"
                    | "sequence_duration_ms"
                    | "track_count"
                    | "channels"
                    | "parse_error"
            ) && before.get(key) != after.get(key)
                && !(*key == "slices"
                    && empty_slices(before.get(key))
                    && empty_slices(after.get(key)))
        })
        .collect()
}

#[derive(Default)]
struct Change<'a> {
    added: BTreeSet<Uuid>,
    removed: BTreeSet<Uuid>,
    relocated: BTreeSet<Uuid>,
    reordered: BTreeSet<Parent>,
    fields: BTreeMap<Uuid, BTreeSet<&'a str>>,
}

impl<'a> Change<'a> {
    fn between(before: &CueTree<'a>, after: &CueTree<'a>) -> Self {
        let mut change = Self::default();
        for (&id, cue) in &after.cues {
            let Some(old) = before.cues.get(&id) else {
                change.added.insert(id);
                continue;
            };
            if old.parent != cue.parent {
                change.relocated.insert(id);
            }
            let keys = fields(old.json, cue.json);
            if !keys.is_empty() {
                change.fields.insert(id, keys);
            }
        }
        change
            .removed
            .extend(before.cues.keys().filter(|id| !after.cues.contains_key(id)));
        for &parent in before.siblings.keys() {
            let old = before.children(parent);
            let new = after.children(parent);
            // Added, removed and reparented cues do not count as sibling reorders.
            let common = |ids: &[Uuid], other: &[Uuid]| {
                ids.iter()
                    .copied()
                    .filter(|id| other.contains(id))
                    .collect::<Vec<_>>()
            };
            if common(old, new) != common(new, old) {
                change.reordered.insert(parent);
            }
        }
        change
    }

    fn changes_membership(&self, id: &Uuid) -> bool {
        self.added.contains(id) || self.removed.contains(id) || self.relocated.contains(id)
    }
}

#[derive(Serialize)]
pub(super) struct CueChange {
    id: Uuid,
    name: String,
    changes: Vec<String>,
}

pub(super) fn describe_change(
    before: &Snapshot,
    after: &Snapshot,
) -> Option<(ChangeKind, Vec<CueChange>)> {
    let old = CueTree::new(before);
    let new = CueTree::new(after);
    let change = Change::between(&old, &new);
    let mut changes = BTreeMap::<Uuid, BTreeSet<&str>>::new();
    for (&id, keys) in &change.fields {
        let labels = changes.entry(id).or_default();
        for &key in keys {
            if key == "normalization" {
                let enabled = |tree: &CueTree<'_>| {
                    tree.cues[&id].json["normalization"]["enabled"].as_bool() == Some(true)
                };
                labels.insert(match (enabled(&old), enabled(&new)) {
                    (false, true) => "normalization_enabled",
                    (true, false) => "normalization_disabled",
                    _ => "normalization",
                });
            } else {
                labels.insert(key);
            }
        }
    }
    for id in &change.added {
        if new.cues[id]
            .parent
            .is_none_or(|parent| !change.added.contains(&parent))
        {
            changes.entry(*id).or_default().insert("added");
        }
    }
    for id in &change.removed {
        if old.cues[id]
            .parent
            .is_none_or(|parent| !change.removed.contains(&parent))
        {
            changes.entry(*id).or_default().insert("removed");
        }
    }
    for id in &change.relocated {
        changes.entry(*id).or_default().insert("moved");
    }
    for &parent in &change.reordered {
        let old_order = old
            .children(parent)
            .iter()
            .filter(|id| new.children(parent).contains(id));
        let new_order = new
            .children(parent)
            .iter()
            .filter(|id| old.children(parent).contains(id));
        for (old_id, new_id) in old_order.zip(new_order) {
            if old_id != new_id {
                changes.entry(*new_id).or_default().insert("moved");
            }
        }
    }
    if changes.is_empty() {
        return None;
    }
    let kind = if !change.added.is_empty() {
        ChangeKind::Added
    } else if !change.removed.is_empty() {
        ChangeKind::Removed
    } else if !change.relocated.is_empty() || !change.reordered.is_empty() {
        ChangeKind::Moved
    } else if changes
        .values()
        .any(|labels| labels.contains("normalization_enabled"))
    {
        ChangeKind::Normalized
    } else {
        ChangeKind::Edited
    };

    let mut details = Vec::new();
    for id in after_order(&new).chain(after_order(&old)) {
        let Some(labels) = changes.remove(&id) else {
            continue;
        };
        let json = new.cues.get(&id).unwrap_or_else(|| &old.cues[&id]).json;
        let name = json["name"]
            .as_str()
            .filter(|name| !name.is_empty())
            .or_else(|| json["number"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| id.to_string());
        details.push(CueChange {
            id,
            name,
            changes: labels.into_iter().map(str::to_owned).collect(),
        });
    }

    Some((kind, details))
}

fn after_order<'a>(tree: &'a CueTree<'_>) -> impl Iterator<Item = Uuid> + 'a {
    tree.siblings.values().flatten().copied()
}

fn dependent_fields(cue_type: Option<&str>, old: &str, new: &str) -> bool {
    if old == new {
        return true;
    }
    const GROUPS: &[&[&str]] = &[
        &["type", "cue_type"],
        &[
            "target_cue_id",
            "target_cue_ids",
            "target_cue_number",
            "target_cue_numbers",
        ],
        &[
            "output_id",
            "output_ids",
            "output_surface_id",
            "geometry_by_output",
            "screen_index",
        ],
        &["output_patch_id", "level_matrix"],
        &["input_patch_id", "input_channels"],
        &["fade_in_ms", "fade_in_curve"],
        &["fade_out_ms", "fade_out_curve"],
        &["video_fade_in_ms", "video_fade_in_curve"],
        &["video_fade_out_ms", "video_fade_out_curve"],
        &["fade_curve", "fade_shapes"],
        &["source", "ndi_quality"],
    ];
    const MEDIA: &[&str] = &[
        "file_path",
        "start_time_ms",
        "end_time_ms",
        "rate",
        "normalization",
    ];
    GROUPS
        .iter()
        .any(|group| group.contains(&old) && group.contains(&new))
        || (matches!(cue_type, Some("audio" | "video"))
            && ((MEDIA.contains(&old) && MEDIA.contains(&new))
                || (matches!(old, "file_path" | "start_time_ms" | "end_time_ms")
                    && matches!(new, "slices" | "loop_count"))
                || (matches!(new, "file_path" | "start_time_ms" | "end_time_ms")
                    && matches!(old, "slices" | "loop_count"))))
}

pub(crate) fn references(value: &Value, removed: &BTreeSet<Uuid>) -> bool {
    match value {
        Value::Object(object) => object
            .iter()
            .any(|(key, value)| key != "id" && references(value, removed)),
        Value::Array(values) => values.iter().any(|value| references(value, removed)),
        Value::String(value) => value.parse::<Uuid>().is_ok_and(|id| removed.contains(&id)),
        _ => false,
    }
}

/// Apply only the selected inverse. Compare every intervening change so an
/// edit that changed a field and later put it back still conflicts.
pub(super) fn invert_change<'a>(
    before: &'a Snapshot,
    after: &'a Snapshot,
    later: impl IntoIterator<Item = &'a Snapshot>,
    current: &'a Snapshot,
) -> Result<(Snapshot, BTreeSet<Uuid>), HistoryError> {
    let old = CueTree::new(before);
    let new = CueTree::new(after);
    let change = Change::between(&old, &new);
    let mut previous = new;
    for snapshot in later {
        let next = CueTree::new(snapshot);
        let subsequent = Change::between(&previous, &next);
        let affected_members = change
            .added
            .iter()
            .chain(&change.removed)
            .chain(&change.relocated);
        if affected_members
            .clone()
            .any(|id| subsequent.changes_membership(id))
            || change
                .added
                .iter()
                .any(|id| subsequent.fields.contains_key(id))
            || change.fields.iter().any(|(id, keys)| {
                subsequent.added.contains(id)
                    || subsequent.removed.contains(id)
                    || subsequent.fields.get(id).is_some_and(|future| {
                        let cue_type = previous.cues[id].json["type"].as_str();
                        keys.iter().any(|old_key| {
                            future
                                .iter()
                                .any(|new_key| dependent_fields(cue_type, old_key, new_key))
                        })
                    })
            })
        {
            return Err(HistoryError::Conflict);
        }
        let subsequent_parents = subsequent
            .added
            .iter()
            .map(|id| next.cues[id].parent)
            .chain(subsequent.removed.iter().map(|id| previous.cues[id].parent))
            .chain(
                subsequent
                    .relocated
                    .iter()
                    .flat_map(|id| [previous.cues[id].parent, next.cues[id].parent]),
            )
            .chain(subsequent.reordered.iter().copied());
        if subsequent_parents.clone().any(|parent| {
            parent.is_some_and(|id| change.added.contains(&id))
                || change.reordered.contains(&parent)
        }) || change.removed.iter().chain(&change.relocated).any(|id| {
            let parent = old.cues[id].parent;
            subsequent.reordered.contains(&parent)
                || parent.is_some_and(|parent| subsequent.removed.contains(&parent))
        }) || change
            .added
            .iter()
            .chain(&change.relocated)
            .any(|id| subsequent.reordered.contains(&previous.cues[id].parent))
        {
            return Err(HistoryError::Conflict);
        }
        previous = next;
    }

    let live = CueTree::new(current);
    let unavailable_targets: BTreeSet<_> = old
        .cues
        .keys()
        .copied()
        .filter(|id| !live.cues.contains_key(id) && !change.removed.contains(id))
        .collect();
    if !unavailable_targets.is_empty()
        && (change.removed.iter().any(|id| {
            old.cues[id].json.as_object().is_some_and(|object| {
                object.iter().any(|(key, value)| {
                    key != "children" && key != "id" && references(value, &unavailable_targets)
                })
            })
        }) || change.fields.iter().any(|(id, keys)| {
            keys.iter().any(|key| {
                old.cues[id]
                    .json
                    .get(key)
                    .is_some_and(|value| references(value, &unavailable_targets))
            })
        }))
    {
        return Err(HistoryError::Reference);
    }
    let mut nodes: BTreeMap<_, _> = live
        .cues
        .iter()
        .filter(|(id, _)| !change.added.contains(id))
        .map(|(&id, cue)| (id, cue.json.clone()))
        .collect();
    let mut decoded_audio = current.decoded_audio.clone();
    for id in &change.added {
        decoded_audio.remove(id);
    }
    for (&id, keys) in &change.fields {
        let json = nodes.get_mut(&id).ok_or(HistoryError::Conflict)?;
        let object = json.as_object_mut().ok_or(HistoryError::Restore)?;
        for &key in keys {
            if let Some(value) = old.cues[&id].json.get(key) {
                object.insert(key.into(), value.clone());
            } else {
                object.remove(key);
            }
        }
        if keys.contains("file_path") {
            if let Some(value) = old.cues[&id].json.get("cached_duration_ms") {
                object.insert("cached_duration_ms".into(), value.clone());
            }
            decoded_audio.remove(&id);
            if let Some(audio) = before.decoded_audio.get(&id) {
                decoded_audio.insert(id, audio.clone());
            }
        }
    }
    for &id in &change.removed {
        nodes.insert(id, old.cues[&id].json.clone());
        if let Some(audio) = before.decoded_audio.get(&id) {
            decoded_audio.insert(id, audio.clone());
        }
    }

    let mut order = live.siblings.clone();
    for siblings in order.values_mut() {
        siblings.retain(|id| !change.added.contains(id) && !change.relocated.contains(id));
    }
    for (&parent, original) in &old.siblings {
        if change.reordered.contains(&parent) {
            order.insert(parent, original.clone());
            continue;
        }
        let siblings = order.entry(parent).or_default();
        // Insert in reverse so a restored sibling can anchor the previous one.
        for (index, id) in original.iter().copied().enumerate().rev() {
            if !change.removed.contains(&id) && !change.relocated.contains(&id) {
                continue;
            }
            let index_after = original[index + 1..]
                .iter()
                .find_map(|sibling| siblings.iter().position(|id| id == sibling));
            let index_before = original[..index]
                .iter()
                .rev()
                .find_map(|sibling| siblings.iter().position(|id| id == sibling));
            let insert_at = index_after
                .or_else(|| index_before.map(|index| index + 1))
                .unwrap_or(0);
            siblings.insert(insert_at, id);
        }
    }

    fn rebuild(
        ids: &[Uuid],
        order: &BTreeMap<Parent, Vec<Uuid>>,
        nodes: &mut BTreeMap<Uuid, Value>,
    ) -> Result<Vec<Value>, HistoryError> {
        ids.iter()
            .map(|id| {
                let mut json = nodes.remove(id).ok_or(HistoryError::Conflict)?;
                if json.get("children").is_some() {
                    let children = order.get(&Some(*id)).map(Vec::as_slice).unwrap_or_default();
                    json["children"] = Value::Array(rebuild(children, order, nodes)?);
                }
                Ok(json)
            })
            .collect()
    }
    let root_ids = order.get(&None).map(Vec::as_slice).unwrap_or_default();
    let cues = rebuild(root_ids, &order, &mut nodes)?;
    if !nodes.is_empty() {
        return Err(HistoryError::Conflict);
    }
    if !change.added.is_empty() && cues.iter().any(|cue| references(cue, &change.added)) {
        return Err(HistoryError::Reference);
    }
    let playhead_id = current
        .playhead_id
        .and_then(|id| {
            if root_ids.contains(&id) {
                return Some(id);
            }
            let old_index = live
                .children(None)
                .iter()
                .position(|current| *current == id)?;
            live.children(None)[old_index + 1..]
                .iter()
                .find(|id| root_ids.contains(id))
                .copied()
                .or_else(|| root_ids.last().copied())
        })
        .or_else(|| {
            before
                .playhead_id
                .filter(|id| root_ids.contains(id) && change.removed.contains(id))
        });

    Ok((
        Snapshot {
            cue_list_id: current.cue_list_id,
            cues: cues.into_iter().map(|json| CueSnapshot { json }).collect(),
            decoded_audio,
            playhead_id,
        },
        change.added,
    ))
}
