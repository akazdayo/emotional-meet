//! One independent audio clock and peer table per WebAssembly instance.
mod model;
mod room;
mod types;
mod voice;

use model::Model;
use room::Room;
use std::cell::RefCell;
use types::*;
use voice::Voice;

const SLOTS: usize = 32;
const WINDOW: usize = 16000;
const FRAME_STEP: usize = 320;

#[cfg(target_arch = "wasm32")]
#[inline]
fn sum_squares(pcm: &[f32]) -> f32 {
    use core::arch::wasm32::*;
    let n = pcm.len();
    let ptr = pcm.as_ptr();
    let mut e0 = f32x4_splat(0.0);
    let mut e1 = f32x4_splat(0.0);
    let mut i = 0;
    unsafe {
        while i + 8 <= n {
            let v0 = v128_load(ptr.add(i) as *const v128);
            let v1 = v128_load(ptr.add(i + 4) as *const v128);
            e0 = f32x4_add(e0, f32x4_mul(v0, v0));
            e1 = f32x4_add(e1, f32x4_mul(v1, v1));
            i += 8;
        }
        while i + 4 <= n {
            let v = v128_load(ptr.add(i) as *const v128);
            e0 = f32x4_add(e0, f32x4_mul(v, v));
            i += 4;
        }
    }
    let e = f32x4_add(e0, e1);
    let mut total = f32x4_extract_lane::<0>(e)
        + f32x4_extract_lane::<1>(e)
        + f32x4_extract_lane::<2>(e)
        + f32x4_extract_lane::<3>(e);
    for &x in &pcm[i..] {
        total += x * x;
    }
    total
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn sum_squares(pcm: &[f32]) -> f32 {
    pcm.iter().map(|x| x * x).sum()
}

/// Sanitize `src` (non-finite -> 0, clamp [-1, 1]) directly into `dst`, returning (sum, energy).
#[cfg(target_arch = "wasm32")]
#[inline]
fn sanitize_copy_and_stats(src: &[f32], dst: &mut [f32]) -> (f32, f32) {
    use core::arch::wasm32::*;
    debug_assert_eq!(src.len(), dst.len());
    let n = src.len();
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    let neg_one = f32x4_splat(-1.0);
    let one = f32x4_splat(1.0);
    let inf = f32x4_splat(f32::INFINITY);
    let mut sum0 = f32x4_splat(0.0);
    let mut sum1 = f32x4_splat(0.0);
    let mut ene0 = f32x4_splat(0.0);
    let mut ene1 = f32x4_splat(0.0);
    let mut i = 0;
    unsafe {
        while i + 8 <= n {
            let v0 = v128_load(sp.add(i) as *const v128);
            let v1 = v128_load(sp.add(i + 4) as *const v128);
            let m0 = f32x4_lt(f32x4_abs(v0), inf);
            let m1 = f32x4_lt(f32x4_abs(v1), inf);
            let c0 = v128_and(f32x4_pmin(f32x4_pmax(v0, neg_one), one), m0);
            let c1 = v128_and(f32x4_pmin(f32x4_pmax(v1, neg_one), one), m1);
            v128_store(dp.add(i) as *mut v128, c0);
            v128_store(dp.add(i + 4) as *mut v128, c1);
            sum0 = f32x4_add(sum0, c0);
            sum1 = f32x4_add(sum1, c1);
            ene0 = f32x4_add(ene0, f32x4_mul(c0, c0));
            ene1 = f32x4_add(ene1, f32x4_mul(c1, c1));
            i += 8;
        }
        while i + 4 <= n {
            let v = v128_load(sp.add(i) as *const v128);
            let m = f32x4_lt(f32x4_abs(v), inf);
            let c = v128_and(f32x4_pmin(f32x4_pmax(v, neg_one), one), m);
            v128_store(dp.add(i) as *mut v128, c);
            sum0 = f32x4_add(sum0, c);
            ene0 = f32x4_add(ene0, f32x4_mul(c, c));
            i += 4;
        }
    }
    let sv = f32x4_add(sum0, sum1);
    let ev = f32x4_add(ene0, ene1);
    let mut sum = f32x4_extract_lane::<0>(sv)
        + f32x4_extract_lane::<1>(sv)
        + f32x4_extract_lane::<2>(sv)
        + f32x4_extract_lane::<3>(sv);
    let mut ene = f32x4_extract_lane::<0>(ev)
        + f32x4_extract_lane::<1>(ev)
        + f32x4_extract_lane::<2>(ev)
        + f32x4_extract_lane::<3>(ev);
    for (d, &x) in dst[i..].iter_mut().zip(&src[i..]) {
        let c = if x.is_finite() { x.clamp(-1., 1.) } else { 0. };
        *d = c;
        sum += c;
        ene += c * c;
    }
    (sum, ene)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn sanitize_copy_and_stats(src: &[f32], dst: &mut [f32]) -> (f32, f32) {
    let (mut sum, mut ene) = (0.0f32, 0.0f32);
    for (d, &x) in dst.iter_mut().zip(src) {
        let c = if x.is_finite() { x.clamp(-1., 1.) } else { 0. };
        *d = c;
        sum += c;
        ene += c * c;
    }
    (sum, ene)
}

/// Sanitize `pcm` in-place, returning (sum, energy).
#[cfg(target_arch = "wasm32")]
#[inline]
fn sanitize_in_place_and_stats(pcm: &mut [f32]) -> (f32, f32) {
    use core::arch::wasm32::*;
    let n = pcm.len();
    let ptr = pcm.as_mut_ptr();
    let neg_one = f32x4_splat(-1.0);
    let one = f32x4_splat(1.0);
    let inf = f32x4_splat(f32::INFINITY);
    let mut sum0 = f32x4_splat(0.0);
    let mut sum1 = f32x4_splat(0.0);
    let mut ene0 = f32x4_splat(0.0);
    let mut ene1 = f32x4_splat(0.0);
    let mut i = 0;
    unsafe {
        while i + 8 <= n {
            let v0 = v128_load(ptr.add(i) as *const v128);
            let v1 = v128_load(ptr.add(i + 4) as *const v128);
            let m0 = f32x4_lt(f32x4_abs(v0), inf);
            let m1 = f32x4_lt(f32x4_abs(v1), inf);
            let c0 = v128_and(f32x4_pmin(f32x4_pmax(v0, neg_one), one), m0);
            let c1 = v128_and(f32x4_pmin(f32x4_pmax(v1, neg_one), one), m1);
            v128_store(ptr.add(i) as *mut v128, c0);
            v128_store(ptr.add(i + 4) as *mut v128, c1);
            sum0 = f32x4_add(sum0, c0);
            sum1 = f32x4_add(sum1, c1);
            ene0 = f32x4_add(ene0, f32x4_mul(c0, c0));
            ene1 = f32x4_add(ene1, f32x4_mul(c1, c1));
            i += 8;
        }
        while i + 4 <= n {
            let v = v128_load(ptr.add(i) as *const v128);
            let m = f32x4_lt(f32x4_abs(v), inf);
            let c = v128_and(f32x4_pmin(f32x4_pmax(v, neg_one), one), m);
            v128_store(ptr.add(i) as *mut v128, c);
            sum0 = f32x4_add(sum0, c);
            ene0 = f32x4_add(ene0, f32x4_mul(c, c));
            i += 4;
        }
    }
    let sv = f32x4_add(sum0, sum1);
    let ev = f32x4_add(ene0, ene1);
    let mut sum = f32x4_extract_lane::<0>(sv)
        + f32x4_extract_lane::<1>(sv)
        + f32x4_extract_lane::<2>(sv)
        + f32x4_extract_lane::<3>(sv);
    let mut ene = f32x4_extract_lane::<0>(ev)
        + f32x4_extract_lane::<1>(ev)
        + f32x4_extract_lane::<2>(ev)
        + f32x4_extract_lane::<3>(ev);
    for x in &mut pcm[i..] {
        let c = if x.is_finite() { x.clamp(-1., 1.) } else { 0. };
        *x = c;
        sum += c;
        ene += c * c;
    }
    (sum, ene)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn sanitize_in_place_and_stats(pcm: &mut [f32]) -> (f32, f32) {
    let (mut sum, mut ene) = (0.0f32, 0.0f32);
    for x in pcm.iter_mut() {
        let c = if x.is_finite() { x.clamp(-1., 1.) } else { 0. };
        *x = c;
        sum += c;
        ene += c * c;
    }
    (sum, ene)
}

#[derive(Default)]
struct Evidence {
    voiced: usize,
    speech_energy: f32,
    other_energy: f32,
}

impl Evidence {
    #[inline]
    fn add_energy(&mut self, len: usize, energy: f32, speaking: bool) {
        if speaking {
            self.voiced += len;
            self.speech_energy += energy;
        } else {
            self.other_energy += energy;
        }
    }

    fn add(&mut self, pcm: &[f32], speaking: bool) {
        if pcm.is_empty() {
            return;
        }
        self.add_energy(pcm.len(), sum_squares(pcm), speaking);
    }
}

struct Stream {
    evidence: Evidence,
    overflow: Evidence,
    voice: Voice,
    audio: Vec<f32>,
    total_samples: u64,
    samples_until_infer: usize,
    tail: usize,
    adv: Option<[f32; 3]>,
    events: [f32; 4],
    event_time: f64,
    last: f64,
}
impl Stream {
    fn new(slot: usize) -> Self {
        Self {
            evidence: Evidence::default(),
            overflow: Evidence::default(),
            voice: Voice::default(),
            // The second half stages the tail of a boundary-crossing
            // push (ABI permits up to WINDOW samples per call).
            audio: vec![0.; 2 * WINDOW],
            total_samples: 0,
            samples_until_infer: Self::first_deadline(slot),
            tail: 0,
            adv: None,
            events: [0.; 4],
            event_time: f64::NEG_INFINITY,
            last: f64::NEG_INFINITY,
        }
    }

    /// 320-sample frame-aligned coprime stagger across all 32 slots (0..50 unique phases).
    /// Slots 0..10 land at `(slot * 3 % 10) * 1600` (>= 100 ms apart); slot 0 is exact `WINDOW`.
    fn first_deadline(slot: usize) -> usize {
        let phase = (slot * 3 % 10) * 5 + (slot / 10);
        WINDOW + phase * FRAME_STEP
    }

    fn restart(&mut self, slot: usize) {
        self.total_samples = 0;
        self.samples_until_infer = Self::first_deadline(slot);
        self.tail = 0;
        self.evidence = Evidence::default();
        self.overflow = Evidence::default();
        self.adv = None;
    }

    fn append_with_energy(&mut self, pcm: &[f32], frame_energy: f32, speaking: bool) -> bool {
        // Phase the ring so the write cursor wraps at every scheduled
        // deadline. The first partial revolution ages out before inference.
        let remaining = self.samples_until_infer;
        if remaining == 0 {
            return true; // Waiting for the required infer call.
        }
        self.total_samples += pcm.len() as u64;
        let pre_roll = remaining.saturating_sub(WINDOW);
        let skip = pre_roll.min(pcm.len());
        let end = remaining.min(pcm.len());
        if end > skip {
            let start = WINDOW.saturating_sub(remaining);
            let window = &pcm[skip..end];
            self.audio[start..start + window.len()].copy_from_slice(window);
            if skip == 0 && end == pcm.len() {
                self.evidence.add_energy(window.len(), frame_energy, speaking);
            } else {
                self.evidence.add(window, speaking);
            }
        }
        self.samples_until_infer -= end;
        if self.samples_until_infer != 0 {
            return false;
        }

        debug_assert!(self.total_samples >= WINDOW as u64);
        let tail = &pcm[end..];
        self.tail = tail.len();
        if self.tail > 0 {
            self.audio[WINDOW..WINDOW + self.tail].copy_from_slice(tail);
            self.overflow.add(tail, speaking);
        }
        true
    }

    #[cfg(test)]
    fn append(&mut self, pcm: &[f32], speaking: bool) -> bool {
        self.append_with_energy(pcm, sum_squares(pcm), speaking)
    }

    fn advance_window(&mut self) -> Evidence {
        if self.tail > 0 {
            self.audio.copy_within(WINDOW..WINDOW + self.tail, 0);
        }
        self.samples_until_infer = WINDOW - self.tail;
        self.tail = 0;
        std::mem::replace(&mut self.evidence, std::mem::take(&mut self.overflow))
    }
}

struct Engine {
    config: Config,
    model: Model,
    streams: [Option<Stream>; SLOTS],
    peers: [Option<Peer>; SLOTS],
    slot_bound: usize,
    room: Room,
    output: Output,
    clock: Option<f64>,
    pending: Option<f64>,
    pcm: Vec<f32>,
    data: Vec<f32>,
}

impl Default for Engine {
    fn default() -> Self {
        Self {
            config: Config::default(),
            model: Model::default(),
            streams: Default::default(),
            peers: Default::default(),
            slot_bound: 0,
            room: Room::default(),
            output: Output::default(),
            clock: None,
            pending: None,
            pcm: vec![0.; WINDOW],
            data: vec![0.; 14 + 16 * SLOTS],
        }
    }
}

impl Engine {
    fn recompute_slot_bound(&mut self) {
        self.slot_bound = self
            .streams
            .iter()
            .rposition(Option::is_some)
            .map_or(0, |idx| idx + 1);
    }

    fn reset(&mut self, i: usize) {
        self.streams[i] = Some(Stream::new(i));
        self.peers[i] = Some(Peer {
            raw_adv: [0.5; 3],
            ..Default::default()
        });
        self.slot_bound = self.slot_bound.max(i + 1);
        self.room.clear_slot(i);
    }
    // Group simultaneous frames. A read commits a pending group only once.
    fn advance(&mut self, end: f64) {
        let Some(mut t) = self.clock else { return };
        let bound = self.slot_bound;
        while t < end {
            // Integrate missing audio in small steps through the post-turn window.
            let next = if end - t > 60_000. {
                end - 5000.
            } else {
                (t + 20.).min(end)
            };
            for (p, s) in self.peers[..bound].iter_mut().zip(&self.streams[..bound]) {
                if let (Some(p), Some(s)) = (p, s) {
                    if next - s.last > 100. {
                        *p = Peer {
                            progress: p.progress,
                            voiced_ms: p.voiced_ms,
                            baseline_pitch: p.baseline_pitch,
                            raw_adv: p.raw_adv,
                            ..Default::default()
                        };
                    }
                }
            }
            self.output = self
                .room
                .update(&self.peers[..bound], (next - t) as f32, &self.config);
            t = next;
        }
        self.clock = Some(t);
    }
    fn flush(&mut self) {
        if let Some(t) = self.pending.take() {
            self.advance(t);
        }
    }
    fn push(&mut self, i: usize, n: usize, t: f64) -> bool {
        if i >= SLOTS || self.streams[i].is_none() || !(1..=WINDOW).contains(&n) || !valid(t) {
            return false;
        }
        let dt = n as f64 * (1.0 / 16.0);
        if self.pending.is_some_and(|p| p < t) {
            self.flush();
        }
        self.clock.get_or_insert(t - dt);
        self.advance(t - dt);
        self.pending = Some(self.pending.unwrap_or(t).max(t));
        let s = self.streams[i].as_mut().unwrap();
        if t - s.last > dt + 100. {
            s.restart(i);
        }
        s.last = t;
        let events = if (0.0..=200.).contains(&(t - s.event_time)) {
            s.events
        } else {
            [0.; 4]
        };
        let remaining = s.samples_until_infer;
        // Fast path: sanitize directly from input buffer into the sliding window (zero extra copy).
        if remaining > 0 && remaining <= WINDOW && n <= remaining {
            let start = WINDOW - remaining;
            let dst = &mut s.audio[start..start + n];
            let (sum, energy) = sanitize_copy_and_stats(&self.pcm[..n], dst);
            let peer = s
                .voice
                .process_with_mean(dst, sum / n as f32, s.adv, events, &self.config);
            self.peers[i] = Some(peer);
            s.evidence.add_energy(n, energy, peer.speaking);
            s.total_samples += n as u64;
            s.samples_until_infer = remaining - n;
            return s.samples_until_infer == 0;
        }

        let frame = &mut self.pcm[..n];
        let (sum, energy) = sanitize_in_place_and_stats(frame);
        let peer = s
            .voice
            .process_with_mean(frame, sum / n as f32, s.adv, events, &self.config);
        self.peers[i] = Some(peer);
        s.append_with_energy(frame, energy, peer.speaking)
    }
    fn infer(&mut self, i: usize) {
        let Some(Some(s)) = self.streams.get_mut(i) else {
            return;
        };
        if s.samples_until_infer != 0 {
            return;
        }
        let adv = self
            .model
            .infer(&s.audio[..WINDOW])
            .map(|x| x.clamp(0., 1.));
        // Prevent a noise-dominated window from being interpreted as a
        // full second of emotional speech when the next turn begins.
        let evidence = s.advance_window();
        s.adv = (evidence.voiced >= WINDOW / 5 && evidence.speech_energy > evidence.other_energy)
            .then_some(adv);
        if let Some(p) = &mut self.peers[i] {
            p.raw_adv = adv;
        }
    }
    fn snapshot(&mut self, t: f64) -> *const f32 {
        self.flush();
        if valid(t) {
            self.advance(t);
        }
        let o = self.output;
        self.data[..10].copy_from_slice(&[
            o.valence,
            o.arousal,
            o.tension,
            o.forced_harmony,
            o.awkward_silence,
            o.thermal_gap,
            o.dominance_imbalance,
            o.miasma,
            o.mood as f32,
            o.confidence,
        ]);
        self.data[10..14].copy_from_slice(&o.instant);
        let bound = self.slot_bound;
        for (row, p) in self.data[14..14 + 16 * bound]
            .chunks_exact_mut(16)
            .zip(&self.peers[..bound])
        {
            let p = p.unwrap_or_default();
            row.copy_from_slice(&[
                p.speaking as u8 as f32,
                p.vad,
                p.progress,
                p.voiced_ms,
                p.baseline_pitch,
                p.valence,
                p.arousal,
                p.dominance,
                p.raw_adv[0],
                p.raw_adv[1],
                p.raw_adv[2],
                p.pitch,
                p.flatness,
                p.jitter,
                p.breathiness,
                p.forced_laugh,
            ]);
        }
        self.data.as_ptr()
    }
}

fn valid(t: f64) -> bool {
    t.abs() < 1e15
}
thread_local! { static ENGINE: RefCell<Engine> = RefCell::new(Engine::default()); }

#[no_mangle]
pub extern "C" fn configure(
    provisional_ms: f32,
    target_ms: f32,
    drift_ms: f32,
    kappa: f32,
    attack_ms: f32,
    release_ms: f32,
    slew: f32,
) {
    ENGINE.with_borrow_mut(|e| {
        let changed = provisional_ms != e.config.provisional_ms || target_ms != e.config.target_ms;
        if changed {
            e.flush();
        }
        e.config = Config {
            provisional_ms,
            target_ms,
            drift_ms,
            kappa,
            attack_ms,
            release_ms,
            slew,
        };
        if changed {
            for (stream, peer) in e.streams.iter_mut().zip(&mut e.peers) {
                if let (Some(s), Some(p)) = (stream, peer) {
                    let live = e.clock.is_some_and(|t| t - s.last <= 100.);
                    s.voice.recalibrate(p, &e.config, live);
                }
            }
            // Refresh confidence and mood without advancing the smoothing clock.
            e.output = e.room.update(&e.peers[..e.slot_bound], 0., &e.config);
        }
    });
}
#[no_mangle]
pub extern "C" fn register_peer(i: usize) {
    if i < SLOTS {
        ENGINE.with_borrow_mut(|e| e.reset(i));
    }
}
#[no_mangle]
pub extern "C" fn unregister_peer(i: usize) {
    if i >= SLOTS {
        return;
    }
    ENGINE.with_borrow_mut(|e| {
        e.flush();
        e.streams[i] = None;
        e.peers[i] = None;
        e.data[14 + 16 * i..14 + 16 * (i + 1)].fill(0.);
        e.recompute_slot_bound();
        e.room.clear_slot(i);
        if e.slot_bound == 0 {
            e.room = Room::default();
            e.output = Output::default();
            e.clock = None;
        }
    });
}
#[no_mangle]
pub extern "C" fn reset_calibration(slot: usize) {
    ENGINE.with_borrow_mut(|e| {
        e.flush();
        for i in 0..SLOTS {
            if (slot == SLOTS || slot == i) && e.streams[i].is_some() {
                e.reset(i);
            }
        }
        if slot == SLOTS || e.peers.iter().flatten().all(|p| p.progress == 0.) {
            e.room = Room::default();
            e.output = Output::default();
            e.clock = None;
        }
    });
}
#[no_mangle]
pub extern "C" fn events(i: usize, l: f32, s: f32, b: f32, c: f32, t: f64) {
    ENGINE.with_borrow_mut(|e| {
        if let Some(Some(stream)) = e.streams.get_mut(i) {
            if valid(t) && t >= stream.event_time {
                stream.events = [l, s, b, c].map(|v| v.clamp(0., 1.));
                stream.event_time = t;
            }
        }
    });
}
#[no_mangle]
pub extern "C" fn pcm_ptr() -> *mut f32 {
    ENGINE.with_borrow_mut(|e| e.pcm.as_mut_ptr())
}
#[no_mangle]
pub extern "C" fn push(i: usize, n: usize, t: f64) -> u32 {
    ENGINE.with_borrow_mut(|e| e.push(i, n, t) as u32)
}
#[no_mangle]
pub extern "C" fn infer(i: usize) {
    ENGINE.with_borrow_mut(|e| e.infer(i));
}
#[no_mangle]
pub extern "C" fn snapshot(t: f64) -> *const f32 {
    ENGINE.with_borrow_mut(|e| e.snapshot(t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staggered_windows_end_at_exact_sample_even_across_frames() {
        let pcm: Vec<f32> = (0..4 * WINDOW).map(|i| i as f32).collect();
        for size in [320, 557, WINDOW] {
            for slot in 0..SLOTS {
                let mut s = Stream::new(slot);
                let mut deadline = Stream::first_deadline(slot);
                for frame in pcm.chunks(size) {
                    let due = s.append(frame, true);
                    assert_eq!(due, s.total_samples >= deadline as u64);
                    if due {
                        assert_eq!(&s.audio[..WINDOW], &pcm[deadline - WINDOW..deadline]);
                        assert_eq!(s.advance_window().voiced, WINDOW);
                        deadline += WINDOW;
                    }
                }
                assert!(deadline > pcm.len());
            }
        }
    }

    #[test]
    fn all_32_slots_have_unique_frame_aligned_deadlines() {
        let mut seen = [false; WINDOW / FRAME_STEP];
        assert_eq!(Stream::first_deadline(0), WINDOW);
        for slot in 0..SLOTS {
            let d = Stream::first_deadline(slot);
            assert!(d >= WINDOW && d < 2 * WINDOW);
            let offset = d - WINDOW;
            assert_eq!(offset % FRAME_STEP, 0);
            let phase = offset / FRAME_STEP;
            assert!(!seen[phase], "duplicate phase {phase} for slot {slot}");
            seen[phase] = true;
        }
    }

    #[test]
    fn evidence_excludes_pre_roll_and_splits_noise_at_deadline() {
        let mut s = Stream::new(1);
        let pre_roll = Stream::first_deadline(1) - WINDOW;
        assert!(!s.append(&vec![1.; pre_roll], false));
        assert!(!s.append(&[0.125; 15920], true));
        assert!(s.append(&[1.; 3200], false));
        let first = s.advance_window();
        assert_eq!(first.voiced, 15920);
        assert_eq!(first.other_energy, 80.);
        assert!(first.speech_energy > first.other_energy);
        assert!(s.append(&[0.125; 12880], true));
        let second = s.advance_window();
        assert_eq!(second.voiced, 12880);
        assert_eq!(second.other_energy, 3120.);
        assert!(second.speech_energy < second.other_energy);
    }

    #[test]
    fn discontinuity_restores_slot_phase_and_clears_partial_audio() {
        let mut s = Stream::new(7);
        let pre_roll = Stream::first_deadline(7) - WINDOW;
        assert!(!s.append(&[1.; WINDOW], true));
        s.restart(7);
        assert!(!s.append(&[0.; WINDOW], false));
        assert!(!s.append(&vec![0.; pre_roll - 1], false));
        assert!(s.append(&[0.], false));
        assert!(s.audio[..WINDOW].iter().all(|&x| x == 0.));
        assert_eq!(s.advance_window().voiced, 0);
    }
}
