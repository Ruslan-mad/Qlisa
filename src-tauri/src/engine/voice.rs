//! [`Voice`] — a single active audio stream in the voice pool.
//!
//! Mutable fields that are modified inside the audio callback use
//! [`std::cell::UnsafeCell`] (for fade state and loop counter, which are only
//! ever mutated from the callback), or [`std::sync::atomic`] types (for fields
//! that may also be written via ring-buffer commands processed inside the same
//! callback).

use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;

use uuid::Uuid;

use super::ring_command::{FadeCurve, VoiceId};
use crate::cue::gain_envelope::{GainEnvelopeRt, GainEnvelopeState};
use crate::cue::media_decode::{StreamPlaybackState, StreamingAudioSource};

// ---------------------------------------------------------------------------
// Voice state (atomic, shared with the audio callback)
// ---------------------------------------------------------------------------

/// Playback state, stored as u8 for atomic access.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceState {
    Idle = 0,
    Playing = 1,
    Paused = 2,
    FadingOut = 3,
    Stopped = 4,
}

impl From<u8> for VoiceState {
    fn from(v: u8) -> Self {
        match v {
            1 => VoiceState::Playing,
            2 => VoiceState::Paused,
            3 => VoiceState::FadingOut,
            4 => VoiceState::Stopped,
            _ => VoiceState::Idle,
        }
    }
}

// ---------------------------------------------------------------------------
// Fade state (used inside the audio callback — no allocations)
// ---------------------------------------------------------------------------

/// Direction of an active fade.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FadeDirection {
    In,
    Out,
}

/// Fade progress tracked entirely with primitives so the audio callback can
/// update it without locks.
pub struct FadeState {
    pub direction: FadeDirection,
    /// Total fade duration in samples.
    pub total_samples: u64,
    /// Samples elapsed so far.
    pub elapsed_samples: u64,
    /// Shape of the fade curve.
    pub curve: FadeCurve,
}

impl FadeState {
    /// Compute the current gain multiplier [0.0, 1.0] from elapsed progress
    /// using the configured curve.
    pub fn gain(&self) -> f32 {
        if self.total_samples == 0 {
            return match self.direction {
                FadeDirection::In => 1.0,
                FadeDirection::Out => 0.0,
            };
        }
        let t = (self.elapsed_samples as f64 / self.total_samples as f64).clamp(0.0, 1.0);
        let s = self.curve.apply(t);
        match self.direction {
            FadeDirection::In => s as f32,
            FadeDirection::Out => (1.0 - s) as f32,
        }
    }

    /// Advance by `n` samples.  Returns `true` when the fade is complete.
    pub fn advance(&mut self, n: u64) -> bool {
        self.elapsed_samples = (self.elapsed_samples + n).min(self.total_samples);
        self.elapsed_samples >= self.total_samples
    }
}

// ---------------------------------------------------------------------------
// Slice program (QLab-style slices — used inside the audio callback)
// ---------------------------------------------------------------------------

/// Devamp request values for [`VoiceInner::devamp_request`].
pub const DEVAMP_NONE: u8 = 0;
/// Release the current slice's loop: finish the pass, then continue.
pub const DEVAMP_CONTINUE: u8 = 1;
/// Release the loop and stop the voice at the end of the current slice.
pub const DEVAMP_STOP: u8 = 2;

/// One slice segment, resolved to frames at GO time.
#[derive(Debug, Clone, Copy)]
pub struct SliceSegment {
    pub start_frame: u64,
    pub end_frame: u64,
    /// Times to play this segment; `u32::MAX` = vamp (infinite).
    pub play_count: u32,
    /// Optional offset into a compact per-slice PCM voice. Source timeline
    /// frames above remain unchanged for cue progress and Devamp behavior.
    pub pcm_offset_frames: Option<u64>,
}

/// Playback program for a sliced voice. Built once before `play_voice()`;
/// `current`/`remaining` are mutated **only** inside the audio callback.
/// The `segments` Vec is never resized after submission (no RT allocation).
#[derive(Debug, Clone)]
pub struct SliceProgram {
    pub segments: Vec<SliceSegment>,
    /// Index of the segment being played.
    pub current: usize,
    /// Remaining *additional* passes of the current segment
    /// (`u32::MAX` = vamp).
    pub remaining: u32,
}

impl SliceProgram {
    /// Build a program from `(start_frame, end_frame, play_count)` triples.
    /// Returns `None` for an empty list (plain linear playback).
    pub fn new(segments: Vec<SliceSegment>) -> Option<Self> {
        let first = segments.first()?;
        let remaining = first.play_count.saturating_sub(1);
        let remaining = if first.play_count == u32::MAX {
            u32::MAX
        } else {
            remaining
        };
        Some(Self {
            segments,
            current: 0,
            remaining,
        })
    }
}

// ---------------------------------------------------------------------------
// Level matrix
// ---------------------------------------------------------------------------

/// Input channels a level matrix can address.  The mixer collapses every
/// source to stereo before routing (a mono file feeds both), so two is not a
/// limitation — it is what the engine actually carries.
pub const MATRIX_INPUTS: usize = 2;

/// Output channels a level matrix can address.  Fixed so the matrix is a
/// plain array the RT callback can read without allocating or bounds-guessing;
/// matches the per-patch VU slot count.
pub const MATRIX_OUTPUTS: usize = 16;

/// QLab-style crosspoint levels: how much of each input channel goes to each
/// output channel.
///
/// When a voice carries one, it **replaces** pan and the `out_l`/`out_r` pair —
/// those are the stereo special case of exactly this. Voice gain, patch gain
/// and fades still apply on top, so a Fade Cue keeps working unchanged.
#[derive(Debug, Clone)]
pub struct LevelMatrix {
    /// Linear gain per `[input][output]`.
    pub gains: [[f32; MATRIX_OUTPUTS]; MATRIX_INPUTS],
    /// One past the highest output index that carries anything, so the
    /// callback iterates over the used width instead of all 16.
    pub width: usize,
}

impl LevelMatrix {
    /// All crosspoints silent.  Used when a live edit creates the matrix on a
    /// voice that had none — it is a plain array, so building one inside the
    /// audio callback allocates nothing.
    pub fn silent() -> Self {
        Self {
            gains: [[0.0; MATRIX_OUTPUTS]; MATRIX_INPUTS],
            width: 0,
        }
    }

    /// Build from `[input][output]` linear gains, ignoring anything past the
    /// fixed capacity.
    ///
    /// Returns `None` only for an **empty** spec (no rows, or no columns).  A
    /// matrix whose crosspoints are all silent is kept: the operator asked for
    /// silence, and turning that back into pan routing would make the cue
    /// audible against their instruction.
    pub fn new(gains: &[Vec<f32>]) -> Option<Self> {
        if gains.iter().all(|row| row.is_empty()) {
            return None;
        }
        let mut m = Self::silent();
        for (i, row) in gains.iter().take(MATRIX_INPUTS).enumerate() {
            for (o, &g) in row.iter().take(MATRIX_OUTPUTS).enumerate() {
                m.gains[i][o] = g;
            }
        }
        m.recompute_width();
        Some(m)
    }

    /// Refresh the used width after a crosspoint changed.  Called from the RT
    /// callback, so it stays a bounded scan over the fixed array.
    pub fn recompute_width(&mut self) {
        self.width = 0;
        for row in &self.gains {
            for (o, &g) in row.iter().enumerate() {
                if g != 0.0 {
                    self.width = self.width.max(o + 1);
                }
            }
        }
    }
}

/// Per-voice normalization multiplier transition. The audio callback owns it
/// after submission, so changes do not touch manual gain or fade state.
#[derive(Debug, Clone, Copy)]
pub struct NormalizationGainTransition {
    current: f32,
    start: f32,
    target: f32,
    elapsed_samples: u32,
    total_samples: u32,
}

impl Default for NormalizationGainTransition {
    fn default() -> Self {
        Self { current: 1.0, start: 1.0, target: 1.0, elapsed_samples: 0, total_samples: 0 }
    }
}

impl NormalizationGainTransition {
    pub fn set_initial(&mut self, gain: f32) {
        let gain = if gain.is_finite() { gain.clamp(0.0, 1000.0) } else { 1.0 };
        *self = Self { current: gain, start: gain, target: gain, elapsed_samples: 0, total_samples: 0 };
    }

    pub fn retarget(&mut self, gain: f32, transition_samples: u32) {
        self.start = self.current;
        self.target = if gain.is_finite() { gain.clamp(0.0, 1000.0) } else { 1.0 };
        self.elapsed_samples = 0;
        self.total_samples = transition_samples;
        if transition_samples == 0 {
            self.current = self.target;
            self.start = self.target;
        }
    }

    /// Advance once per output frame with no allocation or locking.
    pub fn next_gain(&mut self) -> f32 {
        if self.elapsed_samples >= self.total_samples {
            self.current = self.target;
            return self.current;
        }
        self.elapsed_samples += 1;
        let t = self.elapsed_samples as f32 / self.total_samples as f32;
        self.current = self.start + (self.target - self.start) * t;
        self.current
    }
}

// ---------------------------------------------------------------------------
// VoiceInner — wraps all RT-mutable fields in UnsafeCell / atomics
// ---------------------------------------------------------------------------

/// All fields of a `Voice` that may be mutated from the audio callback.
///
/// # Safety contract
/// `VoiceInner` is shared between the non-RT thread (via `Arc`) and the RT
/// audio callback.  The contract is:
/// - `gain` and `pan` are `AtomicU32` (f32-bits) — safe for concurrent
///   read/write from both the RT and non-RT sides.
/// - `loops_remaining` is `AtomicU32` — only *decremented* inside the callback,
///   but can be *read* by the non-RT side.
/// - `fade` and `end_frame` are `UnsafeCell` — **only ever written from the
///   audio callback after the voice has been submitted to the pool**.  The
///   non-RT side writes these fields once, *before* calling `play_voice()`, so
///   there is no data race.
pub struct VoiceInner {
    /// Linear gain (f32 bits in an AtomicU32).  Written by `SetGain` commands
    /// processed inside the callback, and by the non-RT `play_voice` path.
    pub gain_bits: AtomicU32,
    /// Independent exact mute flag. Gain automation continues while muted.
    pub muted: AtomicBool,
    /// Stereo pan (f32 bits).
    pub pan_bits: AtomicU32,
    /// Remaining loop repetitions.  `0` = play once.  `u32::MAX` = infinite.
    pub loops_remaining: AtomicU32,
    /// Playback rate multiplier (f32 bits).  1.0 = normal speed.
    /// Written once before play_voice(); read by the RT callback.
    pub rate_bits: AtomicU32,
    /// Linear gain multiplier of the voice's Output Patch (f32 bits).  1.0
    /// when the voice has no patch.  Written by `SetPatchGain` commands
    /// (mixer fader) and at submission; multiplied into the mix on top of
    /// the voice's own gain.
    pub patch_gain_bits: AtomicU32,
    /// Active fade, if any.  Mutated exclusively from inside the callback.
    /// SAFETY: only ever accessed from the single RT callback thread.
    pub fade: UnsafeCell<Option<FadeState>>,
    /// Source-file gain automation. Initialized before submission and then
    /// replaced only by commands consumed on the audio callback thread.
    pub gain_envelope: UnsafeCell<GainEnvelopeState>,
    /// Independent static normalization factor. Its transition is callback-owned.
    pub normalization_gain: UnsafeCell<NormalizationGainTransition>,
    /// Optional end-frame marker.  Written once before voice is submitted.
    pub end_frame: UnsafeCell<Option<u64>>,
    /// Optional slice program (QLab slices).  Written once before the voice is
    /// submitted; `current`/`remaining` mutated only inside the callback.
    /// When present, `loops_remaining` and `end_frame` are ignored — the
    /// program owns the playback boundaries.
    pub slices: UnsafeCell<Option<SliceProgram>>,
    /// Pending devamp request ([`DEVAMP_NONE`] / [`DEVAMP_CONTINUE`] /
    /// [`DEVAMP_STOP`]).  Written from the non-RT side, consumed by the
    /// callback at the next slice boundary.
    pub devamp_request: AtomicU8,
    /// Optional crosspoint routing ([`LevelMatrix`]).  Written once before the
    /// voice is submitted, read-only in the callback.  `None` — the default —
    /// leaves the voice on the original pan + `out_l`/`out_r` mix path.
    pub level_matrix: UnsafeCell<Option<LevelMatrix>>,
    /// Streaming interpolation cursor. Callback-only; reset by Seek command.
    pub stream_cursor: UnsafeCell<StreamCursor>,
}

#[derive(Clone, Copy)]
pub struct StreamCursor {
    pub current: [f32; 2],
    pub next: [f32; 2],
    pub phase: f64,
    pub initialized: bool,
    /// `true` when `next` is a real frame read from the source.  A missing
    /// lookahead is held at `current` while the decoder is still able to
    /// refill; it is not treated as EOF until the source says so.
    pub next_valid: bool,
    /// The current frame is the final source frame.  It must still be emitted
    /// before the voice can complete, including when output resampling has a
    /// ratio below one.
    pub current_is_tail: bool,
}

impl Default for StreamCursor {
    fn default() -> Self {
        Self {
            current: [0.0; 2],
            next: [0.0; 2],
            phase: 0.0,
            initialized: false,
            next_valid: false,
            current_is_tail: false,
        }
    }
}

// SAFETY: `VoiceInner` is never accessed from two threads simultaneously
// except via the documented atomic fields.
unsafe impl Sync for VoiceInner {}
unsafe impl Send for VoiceInner {}

impl VoiceInner {
    pub fn gain(&self) -> f32 {
        f32::from_bits(self.gain_bits.load(Ordering::Relaxed))
    }
    pub fn set_gain(&self, g: f32) {
        self.gain_bits.store(f32::to_bits(g), Ordering::Relaxed);
    }
    pub fn is_muted(&self) -> bool {
        self.muted.load(Ordering::Relaxed)
    }
    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
    }
    pub fn mix_gain(&self) -> f32 {
        if self.is_muted() { 0.0 } else { self.gain() }
    }
    pub fn pan(&self) -> f32 {
        f32::from_bits(self.pan_bits.load(Ordering::Relaxed))
    }
    pub fn set_pan(&self, p: f32) {
        self.pan_bits.store(f32::to_bits(p), Ordering::Relaxed);
    }
    pub fn rate(&self) -> f32 {
        f32::from_bits(self.rate_bits.load(Ordering::Relaxed))
    }
    pub fn set_rate(&self, r: f32) {
        self.rate_bits.store(f32::to_bits(r), Ordering::Relaxed);
    }
    pub fn patch_gain(&self) -> f32 {
        f32::from_bits(self.patch_gain_bits.load(Ordering::Relaxed))
    }
    pub fn set_patch_gain(&self, g: f32) {
        self.patch_gain_bits
            .store(f32::to_bits(g), Ordering::Relaxed);
    }
}

// ---------------------------------------------------------------------------
// LiveSource — live audio input read state (Mic Cue)
// ---------------------------------------------------------------------------

/// Read state for a voice fed by a live audio **input** instead of a fixed
/// sample buffer.
///
/// A live voice has no `samples`; it reads from the shared input feed identified
/// by `feed_id` (owned by the [`AudioEngine`](super::audio_engine::AudioEngine)),
/// resampling the input device clock to the output clock with adaptive drift
/// compensation.  The read cursor is mutated **only inside the audio callback**.
pub struct LiveSource {
    /// The input feed this voice reads from.
    pub feed_id: Uuid,
    /// Device input channel feeding the Left output (0-based).
    pub in_l: usize,
    /// Device input channel feeding the Right output (`== in_l` for a mono source).
    pub in_r: usize,
    /// Input device sample rate (Hz) — numerator of the base resample ratio.
    pub src_rate: u32,
    /// Absolute fractional read cursor, in input frames.  Callback-only.
    read_frame: UnsafeCell<f64>,
    /// `false` until the first callback initialises the read cursor.
    started: AtomicBool,
}

// SAFETY: `read_frame` is only ever written from the single RT callback thread.
unsafe impl Sync for LiveSource {}
unsafe impl Send for LiveSource {}

impl LiveSource {
    /// Create a live source bound to `feed_id`, taking input channels `in_l` /
    /// `in_r` (equal for mono) from a device running at `src_rate`.
    pub fn new(feed_id: Uuid, in_l: usize, in_r: usize, src_rate: u32) -> Self {
        Self {
            feed_id,
            in_l,
            in_r,
            src_rate,
            read_frame: UnsafeCell::new(0.0),
            started: AtomicBool::new(false),
        }
    }
    /// Current read cursor. SAFETY: only called from the audio callback.
    pub fn read_frame(&self) -> f64 {
        unsafe { *self.read_frame.get() }
    }
    /// Set the read cursor. SAFETY: only called from the audio callback.
    pub fn set_read_frame(&self, v: f64) {
        unsafe {
            *self.read_frame.get() = v;
        }
    }
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Relaxed)
    }
    pub fn mark_started(&self) {
        self.started.store(true, Ordering::Relaxed);
    }
    /// Return a burst-fed live source to its prebuffering state after an
    /// underrun or staging-generation reset. Callback-thread only.
    pub fn mark_waiting(&self) {
        self.started.store(false, Ordering::Relaxed);
    }
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

/// Shared, thread-safe audio voice.
pub struct Voice {
    pub id: VoiceId,

    /// Fully decoded PCM samples, interleaved (L, R, L, R, …).
    pub samples: Arc<Vec<f32>>,

    /// Optional owner for resources that must live as long as `samples`.
    /// Sliced PCM uses this to keep its global memory reservation alive while
    /// an active voice still holds the decoded data.
    pub pcm_keepalive: Option<Arc<dyn std::any::Any + Send + Sync>>,

    /// Bounded streaming source for file/video audio.  The callback consumes
    /// it without locks; `samples` remains populated only for the isolated
    /// legacy/test path.
    pub stream: Option<Arc<StreamingAudioSource>>,

    /// Number of channels in `samples` (1 = mono, 2 = stereo).
    pub channels: u16,

    /// Sample rate of the decoded audio (e.g., 44100, 48000).
    pub sample_rate: u32,

    /// Current read position in frames (atomic).
    pub frame_pos: AtomicU64,

    /// First source frame in the current loop window. Full-file loops use 0.
    /// Written before voice submission and read by the audio callback.
    pub loop_start_frame: AtomicU64,

    /// Number of callback blocks that encountered stream starvation in this
    /// voice's current run. Incremented only on the audio thread.
    pub underrun_events: AtomicU64,
    /// Number of diagnostic events that could not enter the bounded status ring.
    pub dropped_underrun_reports: AtomicU64,
    /// Optional lifetime counters owned by the submitting AudioEngine.
    /// These are read-only from non-RT callers and never reset by diagnostics.
    pub runtime_underrun_events: Option<Arc<AtomicU64>>,
    pub runtime_silent_frames: Option<Arc<AtomicU64>>,
    /// True after a loop boundary has occurred in this voice's current run.
    pub has_looped: AtomicBool,

    /// [`VoiceState`] encoded as u8.
    pub state: AtomicU8,
    /// Control-thread mark consumed by a selective panic-stop command.
    pub(crate) stop_epoch: AtomicU64,

    /// Interior-mutable fields modified from the RT callback.
    pub inner: Arc<VoiceInner>,

    /// Zero-based index of the output channel that receives the Left mix.
    /// Defaults to 0.  Set from the cue's Output Patch before submitting.
    pub out_l: usize,
    /// Zero-based index of the output channel that receives the Right mix.
    /// Defaults to 1.  Set from the cue's Output Patch before submitting.
    pub out_r: usize,

    /// When `Some`, this is a live (Mic Cue) voice that reads from an input feed
    /// instead of `samples`.  `None` for ordinary file/decoded voices.
    pub live: Option<Arc<LiveSource>>,

    /// `true` when an Output Patch set `out_l`/`out_r` explicitly.  Unpatched
    /// voices are shifted to the engine's default output offset (the selected
    /// ASIO pair) at submission.  Written once before `play_voice()`.
    pub patched: bool,
    /// Output Patch this voice was routed through, for live mixer-fader
    /// updates (`SetPatchGain`).  Written once before `play_voice()`.
    pub patch_id: Option<Uuid>,
    /// Index of the patch in the workspace table at GO time — the per-patch
    /// VU accumulator slot (`PATCH_VU_SLOTS`-bounded).  `None` = unmetered.
    pub patch_slot: Option<u8>,
    /// Preview-only voice. Mixed to hardware but excluded from the canonical
    /// program bus and all program VU/tap outputs.
    pub preview_only: bool,
}

// AtomicU64 is not in std for 32-bit targets, but for our Windows x64 target it is fine.
use std::sync::atomic::AtomicU64;

impl Voice {
    /// Set the initial source-time envelope before the voice enters any pool.
    ///
    /// # Safety
    /// Call only before submitting this voice to an audio callback.
    pub unsafe fn set_initial_gain_envelope(&self, envelope: GainEnvelopeRt) {
        *self.inner.gain_envelope.get() = GainEnvelopeState::with_envelope(envelope);
    }

    /// Set normalization before this voice enters an audio callback.
    ///
    /// # Safety
    /// Call only before submitting this voice to an audio callback.
    pub unsafe fn set_initial_normalization_gain(&self, gain: f32) {
        (&mut *self.inner.normalization_gain.get()).set_initial(gain);
    }

    /// Create a new idle voice from pre-decoded samples.
    pub fn new(
        samples: Arc<Vec<f32>>,
        channels: u16,
        sample_rate: u32,
        gain: f32,
        pan: f32,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            samples,
            pcm_keepalive: None,
            stream: None,
            channels,
            sample_rate,
            frame_pos: AtomicU64::new(0),
            loop_start_frame: AtomicU64::new(0),
            underrun_events: AtomicU64::new(0),
            dropped_underrun_reports: AtomicU64::new(0),
            runtime_underrun_events: None,
            runtime_silent_frames: None,
            has_looped: AtomicBool::new(false),
            state: AtomicU8::new(VoiceState::Idle as u8),
            stop_epoch: AtomicU64::new(0),
            inner: Arc::new(VoiceInner {
                gain_bits: AtomicU32::new(f32::to_bits(gain)),
                muted: AtomicBool::new(false),
                pan_bits: AtomicU32::new(f32::to_bits(pan)),
                loops_remaining: AtomicU32::new(0),
                rate_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                patch_gain_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                fade: UnsafeCell::new(None),
                gain_envelope: UnsafeCell::new(GainEnvelopeState::default()),
                normalization_gain: UnsafeCell::new(NormalizationGainTransition::default()),
                end_frame: UnsafeCell::new(None),
                slices: UnsafeCell::new(None),
                devamp_request: AtomicU8::new(DEVAMP_NONE),
                level_matrix: UnsafeCell::new(None),
                stream_cursor: UnsafeCell::new(StreamCursor::default()),
            }),
            out_l: 0,
            out_r: 1,
            live: None,
            patched: false,
            patch_id: None,
            patch_slot: None,
            preview_only: false,
        }
    }

    /// Create an idle voice backed by a bounded decoder ring.
    pub fn new_stream(
        stream: Arc<StreamingAudioSource>,
        gain: f32,
        pan: f32,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            samples: Arc::new(Vec::new()),
            pcm_keepalive: None,
            stream: Some(stream.clone()),
            channels: stream.channels,
            sample_rate: stream.sample_rate,
            frame_pos: AtomicU64::new(0),
            loop_start_frame: AtomicU64::new(0),
            underrun_events: AtomicU64::new(0),
            dropped_underrun_reports: AtomicU64::new(0),
            runtime_underrun_events: None,
            runtime_silent_frames: None,
            has_looped: AtomicBool::new(false),
            state: AtomicU8::new(VoiceState::Idle as u8),
            stop_epoch: AtomicU64::new(0),
            inner: Arc::new(VoiceInner {
                gain_bits: AtomicU32::new(f32::to_bits(gain)),
                muted: AtomicBool::new(false),
                pan_bits: AtomicU32::new(f32::to_bits(pan)),
                loops_remaining: AtomicU32::new(0),
                rate_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                patch_gain_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                fade: UnsafeCell::new(None),
                gain_envelope: UnsafeCell::new(GainEnvelopeState::default()),
                normalization_gain: UnsafeCell::new(NormalizationGainTransition::default()),
                end_frame: UnsafeCell::new(None),
                slices: UnsafeCell::new(None),
                devamp_request: AtomicU8::new(DEVAMP_NONE),
                level_matrix: UnsafeCell::new(None),
                stream_cursor: UnsafeCell::new(StreamCursor::default()),
            }),
            out_l: 0,
            out_r: 1,
            live: None,
            patched: false,
            patch_id: None,
            patch_slot: None,
            preview_only: false,
        }
    }

    /// Create a live (Mic Cue) voice that reads from an input feed instead of a
    /// fixed sample buffer.  `sample_rate` is the **output** rate so soft-fade
    /// durations (computed in [`crate::engine::audio_engine`]) land in
    /// wall-clock milliseconds.
    pub fn new_live(live: LiveSource, sample_rate: u32, gain: f32, pan: f32) -> Self {
        Self {
            id: Uuid::new_v4(),
            samples: Arc::new(Vec::new()),
            pcm_keepalive: None,
            stream: None,
            channels: 2,
            sample_rate,
            frame_pos: AtomicU64::new(0),
            loop_start_frame: AtomicU64::new(0),
            underrun_events: AtomicU64::new(0),
            dropped_underrun_reports: AtomicU64::new(0),
            runtime_underrun_events: None,
            runtime_silent_frames: None,
            has_looped: AtomicBool::new(false),
            state: AtomicU8::new(VoiceState::Idle as u8),
            stop_epoch: AtomicU64::new(0),
            inner: Arc::new(VoiceInner {
                gain_bits: AtomicU32::new(f32::to_bits(gain)),
                muted: AtomicBool::new(false),
                pan_bits: AtomicU32::new(f32::to_bits(pan)),
                loops_remaining: AtomicU32::new(0),
                rate_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                patch_gain_bits: AtomicU32::new(f32::to_bits(1.0_f32)),
                fade: UnsafeCell::new(None),
                gain_envelope: UnsafeCell::new(GainEnvelopeState::default()),
                normalization_gain: UnsafeCell::new(NormalizationGainTransition::default()),
                end_frame: UnsafeCell::new(None),
                slices: UnsafeCell::new(None),
                devamp_request: AtomicU8::new(DEVAMP_NONE),
                level_matrix: UnsafeCell::new(None),
                stream_cursor: UnsafeCell::new(StreamCursor::default()),
            }),
            out_l: 0,
            out_r: 1,
            live: Some(Arc::new(live)),
            patched: false,
            patch_id: None,
            patch_slot: None,
            preview_only: false,
        }
    }

    /// Return the total number of frames in the voice.
    pub fn total_frames(&self) -> u64 {
        if let Some(stream) = &self.stream {
            return stream.total_frames();
        }
        if self.channels == 0 {
            0
        } else {
            self.samples.len() as u64 / self.channels as u64
        }
    }

    /// Current frame position.
    pub fn current_frame(&self) -> u64 {
        self.frame_pos.load(Ordering::Relaxed)
    }

    fn transition_from_nonterminal(&self, target: VoiceState) -> bool {
        self.state
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                (current != VoiceState::Stopped as u8).then_some(target as u8)
            })
            .is_ok()
    }

    pub fn set_playing(&self) -> bool {
        if !self.transition_from_nonterminal(VoiceState::Playing) {
            return false;
        }
        if let Some(stream) = &self.stream {
            stream.set_playback_state(StreamPlaybackState::Playing);
        }
        true
    }
    pub fn set_paused(&self) -> bool {
        if !self.transition_from_nonterminal(VoiceState::Paused) {
            return false;
        }
        if let Some(stream) = &self.stream {
            stream.set_playback_state(StreamPlaybackState::Paused);
        }
        true
    }
    pub fn set_stopped(&self) {
        if let Some(stream) = &self.stream {
            stream.cancel();
        }
        self.state
            .store(VoiceState::Stopped as u8, Ordering::Release);
    }

    /// Atomically transition a playing stream to its terminal state.
    ///
    /// Natural EOF is detected by the audio callback.  Keeping the state
    /// transition here makes the accompanying `Completed` status idempotent:
    /// a repeated callback cannot complete the same voice twice, and a seek or
    /// stop that won the race leaves the voice untouched.
    pub fn complete_once(&self) -> bool {
        let transitioned = self
            .state
            .compare_exchange(
                VoiceState::Playing as u8,
                VoiceState::Stopped as u8,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
            || self
                .state
                .compare_exchange(
                    VoiceState::FadingOut as u8,
                    VoiceState::Stopped as u8,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                )
                .is_ok();
        if transitioned {
            if let Some(stream) = &self.stream {
                stream.cancel();
            }
        }
        transitioned
    }

    pub fn reset_stream_cursor(&self) {
        unsafe { *self.inner.stream_cursor.get() = StreamCursor::default(); }
    }

    pub fn voice_state(&self) -> VoiceState {
        VoiceState::from(self.state.load(Ordering::Acquire))
    }

    /// Compute pan gains `(left, right)`.
    pub fn pan_gains(&self) -> (f32, f32) {
        let pan = self.inner.pan();
        let gain = self.inner.mix_gain();
        let (left, right) = if self.live.is_none() && self.channels > 1 {
            // Stereo file voices use balance pan: preserve both channels at
            // center and attenuate only the channel opposite the pan direction.
            let pan = pan.clamp(-1.0, 1.0);
            (
                (1.0 - pan.max(0.0)).clamp(0.0, 1.0),
                (1.0 + pan.min(0.0)).clamp(0.0, 1.0),
            )
        } else {
            // Mono and live inputs retain the existing equal-power pan law.
            (
                ((1.0 - pan) * 0.5).clamp(0.0, 1.0).sqrt(),
                ((1.0 + pan) * 0.5).clamp(0.0, 1.0).sqrt(),
            )
        };
        (left * gain, right * gain)
    }
}

#[cfg(test)]
mod tests {
    use super::{NormalizationGainTransition, StreamPlaybackState, Voice, VoiceState};
    use std::sync::Arc;

    #[test]
    fn normalization_live_patch_transitions_in_linear_amplitude() {
        let mut gain = NormalizationGainTransition::default();
        gain.retarget(2.0, 4);
        assert_eq!(gain.next_gain(), 1.25);
        assert_eq!(gain.next_gain(), 1.5);
        gain.retarget(1.0, 2);
        assert_eq!(gain.next_gain(), 1.25);
        assert_eq!(gain.next_gain(), 1.0);
    }

    #[test]
    fn complete_once_is_idempotent() {
        let voice = Arc::new(Voice::new(Arc::new(vec![1.0, 1.0]), 2, 48_000, 1.0, 0.0));
        voice.set_playing();

        assert!(voice.complete_once());
        assert_eq!(voice.voice_state(), VoiceState::Stopped);
        assert!(!voice.complete_once());
    }

    #[test]
    fn stopped_voice_cannot_be_resumed_or_paused_again() {
        let source = crate::cue::media_decode::streaming_tests::test_source(
            StreamPlaybackState::Paused,
            false,
            0,
        );
        let voice = Voice::new_stream(Arc::clone(&source), 1.0, 0.0);
        voice.set_paused();
        voice.set_stopped();

        assert!(!voice.set_paused(), "late Pause must not resurrect a stopped voice");
        assert!(!voice.set_playing(), "late Resume must not resurrect a stopped voice");
        assert_eq!(voice.voice_state(), VoiceState::Stopped);
        assert!(source.is_cancelled());
        assert_eq!(source.diagnostics().state, StreamPlaybackState::Paused);
    }

    #[test]
    fn paused_stream_voice_can_still_resume_normally() {
        let source = crate::cue::media_decode::streaming_tests::test_source(
            StreamPlaybackState::Paused,
            true,
            8,
        );
        let voice = Voice::new_stream(Arc::clone(&source), 1.0, 0.0);
        voice.set_paused();

        assert!(voice.set_playing());
        assert_eq!(voice.voice_state(), VoiceState::Playing);
        assert_eq!(source.diagnostics().state, StreamPlaybackState::Playing);
    }
}
