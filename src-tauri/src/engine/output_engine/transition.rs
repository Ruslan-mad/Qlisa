//! Eligibility rules for replacing one visual cue with another.
//!
//! The compositor can safely fade only a single outgoing voice when the two
//! cues address the exact same output set and authored layer. Number children,
//! screensavers and cues already stopping are excluded.

#[derive(Debug, Clone)]
pub(crate) struct VisualCandidate<T> {
    pub voice: T,
    pub output_ids: Vec<String>,
    pub authored_layer: Option<u32>,
    pub standalone: bool,
    pub screensaver: bool,
    pub stopping: bool,
    pub crossfade_out_ms: Option<u32>,
    pub start_order: u64,
}

pub(crate) fn select_outgoing<T: Copy>(
    incoming_outputs: &[String],
    incoming_layer: Option<u32>,
    incoming_standalone: bool,
    incoming_screensaver: bool,
    candidates: impl IntoIterator<Item = VisualCandidate<T>>,
) -> Option<(T, u32)> {
    if !incoming_standalone || incoming_screensaver {
        return None;
    }
    let incoming = normalized_route(incoming_outputs);
    if incoming.is_empty() {
        return None;
    }

    candidates
        .into_iter()
        .filter_map(|candidate| {
            let duration = candidate.crossfade_out_ms?;
            if duration == 0
                || candidate.stopping
                || candidate.screensaver
                || !candidate.standalone
                || candidate.authored_layer != incoming_layer
            {
                return None;
            }
            let outputs = normalized_route(&candidate.output_ids);
            (outputs == incoming).then_some((
                candidate.voice,
                duration.min(60_000),
                candidate.start_order,
            ))
        })
        .max_by_key(|(_, _, order)| *order)
        .map(|(voice, duration, _)| (voice, duration))
}

fn normalized_route(ids: &[String]) -> Vec<&str> {
    let mut route: Vec<_> = ids
        .iter()
        .map(|id| id.trim())
        .filter(|id| !id.is_empty())
        .collect();
    route.sort_unstable();
    route.dedup();
    route
}

#[cfg(test)]
mod tests {
    use super::{select_outgoing, VisualCandidate};

    fn candidate(voice: u8, ids: &[&str], order: u64) -> VisualCandidate<u8> {
        VisualCandidate {
            voice,
            output_ids: ids.iter().map(|id| (*id).to_string()).collect(),
            authored_layer: Some(5),
            standalone: true,
            screensaver: false,
            stopping: false,
            crossfade_out_ms: Some(1200),
            start_order: order,
        }
    }

    #[test]
    fn selects_nearest_matching_route_and_layer() {
        let selected = select_outgoing(
            &["main".into(), "aux".into()],
            Some(5),
            true,
            false,
            [
                candidate(1, &["main"], 10),
                candidate(2, &["aux", "main"], 20),
            ],
        );
        assert_eq!(selected, Some((2, 1200)));
    }

    #[test]
    fn route_layer_number_children_screensavers_and_stopping_voices_are_rejected() {
        let mut wrong_layer = candidate(1, &["main"], 20);
        wrong_layer.authored_layer = Some(6);
        let mut child = candidate(2, &["main"], 21);
        child.standalone = false;
        let mut saver = candidate(3, &["main"], 22);
        saver.screensaver = true;
        let mut stopping = candidate(4, &["main"], 23);
        stopping.stopping = true;
        let selected = select_outgoing(
            &["main".into()],
            Some(5),
            true,
            false,
            [
                candidate(0, &["other"], 24),
                wrong_layer,
                child,
                saver,
                stopping,
            ],
        );
        assert_eq!(selected, None);
        assert_eq!(
            select_outgoing::<u8>(&["main".into()], Some(5), false, false, []),
            None
        );
        assert_eq!(
            select_outgoing::<u8>(&["main".into()], Some(5), true, true, []),
            None
        );
    }

    #[test]
    fn duration_is_bounded_and_routes_ignore_order_and_duplicates() {
        let mut long = candidate(8, &["main", "aux", "main"], 10);
        long.crossfade_out_ms = Some(90_000);
        assert_eq!(
            select_outgoing(&["aux".into(), "main".into()], Some(5), true, false, [long]),
            Some((8, 60_000))
        );
    }
}
