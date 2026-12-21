//! Per-speaker features. Time constants are in milliseconds, frequency in Hz.
use crate::types::*;

fn alpha(dt: f32, tau: f32) -> f32 {
    -(-dt / tau).exp_m1()
}

#[derive(Default, Clone, Copy)]
struct Baseline {
    count: u32,
    mean: f32,
    m2: f32,
}

impl Baseline {
    fn observe(&mut self, x: f32, drift: Option<f32>) {
        let delta = x - self.mean;
        if let Some(a) = drift.filter(|_| self.count > 0) {
            // Retain the Welford denominator when switching to exponential variance.
            let denom = self.count.saturating_sub(1).max(1) as f32;
            self.mean += a * delta;
            self.m2 = (1. - a) * (self.m2 + denom * a * delta * delta);
        } else {
            self.count += 1;
            self.mean += delta / self.count as f32;
            self.m2 += delta * (x - self.mean);
        }
    }

    fn z(&self, x: f32, floor: f32) -> f32 {
        if self.count == 0 {
            return 0.;
        }
        let variance = self.m2 / self.count.saturating_sub(1).max(1) as f32;
        (x - self.mean) / variance.sqrt().max(floor)
    }
}

#[cfg(all(test, target_arch = "wasm32"))]
#[inline]
fn sum_slice(pcm: &[f32]) -> f32 {
    use core::arch::wasm32::*;
    let n = pcm.len();
    let ptr = pcm.as_ptr();
    let mut s0 = f32x4_splat(0.0);
    let mut s1 = f32x4_splat(0.0);
    let mut i = 0;
    unsafe {
        while i + 8 <= n {
            s0 = f32x4_add(s0, v128_load(ptr.add(i) as *const v128));
            s1 = f32x4_add(s1, v128_load(ptr.add(i + 4) as *const v128));
            i += 8;
        }
        while i + 4 <= n {
            s0 = f32x4_add(s0, v128_load(ptr.add(i) as *const v128));
            i += 4;
        }
    }
    let s = f32x4_add(s0, s1);
    let mut total = f32x4_extract_lane::<0>(s)
        + f32x4_extract_lane::<1>(s)
        + f32x4_extract_lane::<2>(s)
        + f32x4_extract_lane::<3>(s);
    for &x in &pcm[i..] {
        total += x;
    }
    total
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[inline]
fn sum_slice(pcm: &[f32]) -> f32 {
    pcm.iter().sum()
}

#[cfg(target_arch = "wasm32")]
#[inline]
fn frame_power_and_high(pcm: &[f32], mean: f32) -> (f32, f32) {
    use core::arch::wasm32::*;
    let n = pcm.len();
    if n == 0 {
        return (0.0, 0.0);
    }
    let ptr = pcm.as_ptr();
    let mean_v = f32x4_splat(mean);
    let mut pow0 = f32x4_splat(0.0);
    let mut pow1 = f32x4_splat(0.0);
    let mut high0 = f32x4_splat(0.0);
    let mut high1 = f32x4_splat(0.0);
    let mut prev_v = f32x4_splat(pcm[0]);
    let mut i = 0;
    unsafe {
        while i + 8 <= n {
            let v0 = v128_load(ptr.add(i) as *const v128);
            let v1 = v128_load(ptr.add(i + 4) as *const v128);
            let d0 = f32x4_sub(v0, mean_v);
            let d1 = f32x4_sub(v1, mean_v);
            pow0 = f32x4_add(pow0, f32x4_mul(d0, d0));
            pow1 = f32x4_add(pow1, f32x4_mul(d1, d1));

            let p0 = i32x4_shuffle::<3, 4, 5, 6>(prev_v, v0);
            let p1 = i32x4_shuffle::<3, 4, 5, 6>(v0, v1);
            let h0 = f32x4_sub(v0, p0);
            let h1 = f32x4_sub(v1, p1);
            high0 = f32x4_add(high0, f32x4_mul(h0, h0));
            high1 = f32x4_add(high1, f32x4_mul(h1, h1));
            prev_v = v1;
            i += 8;
        }
        while i + 4 <= n {
            let v = v128_load(ptr.add(i) as *const v128);
            let d = f32x4_sub(v, mean_v);
            pow0 = f32x4_add(pow0, f32x4_mul(d, d));
            let p = i32x4_shuffle::<3, 4, 5, 6>(prev_v, v);
            let h = f32x4_sub(v, p);
            high0 = f32x4_add(high0, f32x4_mul(h, h));
            prev_v = v;
            i += 4;
        }
    }
    let pow_v = f32x4_add(pow0, pow1);
    let high_v = f32x4_add(high0, high1);
    let mut power = f32x4_extract_lane::<0>(pow_v)
        + f32x4_extract_lane::<1>(pow_v)
        + f32x4_extract_lane::<2>(pow_v)
        + f32x4_extract_lane::<3>(pow_v);
    let mut high = f32x4_extract_lane::<0>(high_v)
        + f32x4_extract_lane::<1>(high_v)
        + f32x4_extract_lane::<2>(high_v)
        + f32x4_extract_lane::<3>(high_v);
    let mut prev = if i > 0 { pcm[i - 1] } else { pcm[0] };
    for &x in &pcm[i..] {
        let d = x - mean;
        power += d * d;
        let h = x - prev;
        high += h * h;
        prev = x;
    }
    (power, high)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn frame_power_and_high(pcm: &[f32], mean: f32) -> (f32, f32) {
    let mut power = 0.;
    let mut high = 0.;
    let mut prev = pcm.first().copied().unwrap_or_default();
    for &x in pcm {
        let d = x - mean;
        power += d * d;
        let h = x - prev;
        high += h * h;
        prev = x;
    }
    (power, high)
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
unsafe fn hsum4(a0: core::arch::wasm32::v128, a1: core::arch::wasm32::v128, a2: core::arch::wasm32::v128, a3: core::arch::wasm32::v128) -> core::arch::wasm32::v128 {
    use core::arch::wasm32::*;
    let t0 = f32x4_add(
        i32x4_shuffle::<0, 2, 4, 6>(a0, a1),
        i32x4_shuffle::<1, 3, 5, 7>(a0, a1),
    );
    let t1 = f32x4_add(
        i32x4_shuffle::<0, 2, 4, 6>(a2, a3),
        i32x4_shuffle::<1, 3, 5, 7>(a2, a3),
    );
    f32x4_add(
        i32x4_shuffle::<0, 2, 4, 6>(t0, t1),
        i32x4_shuffle::<1, 3, 5, 7>(t0, t1),
    )
}

#[cfg(target_arch = "wasm32")]
#[inline]
fn decimate4_aligned(src: &[f32], dst: &mut [f32]) {
    use core::arch::wasm32::*;
    let quarter = f32x4_splat(0.25);
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    let blocks = dst.len() / 4;
    unsafe {
        for b in 0..blocks {
            let si = b * 16;
            let v0 = v128_load(sp.add(si) as *const v128);
            let v1 = v128_load(sp.add(si + 4) as *const v128);
            let v2 = v128_load(sp.add(si + 8) as *const v128);
            let v3 = v128_load(sp.add(si + 12) as *const v128);
            let avgs = f32x4_mul(hsum4(v0, v1, v2, v3), quarter);
            v128_store(dp.add(b * 4) as *mut v128, avgs);
        }
    }
    let done = blocks * 4;
    for (o, chunk) in dst[done..].iter_mut().zip(src[done * 4..].chunks_exact(4)) {
        *o = (chunk[0] + chunk[1] + chunk[2] + chunk[3]) * 0.25;
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn decimate4_aligned(src: &[f32], dst: &mut [f32]) {
    for (o, chunk) in dst.iter_mut().zip(src.chunks_exact(4)) {
        *o = (chunk[0] + chunk[1] + chunk[2] + chunk[3]) * 0.25;
    }
}

#[cfg(target_arch = "wasm32")]
fn compute_nsdf(history: &[f32; 160]) -> [f32; 68] {
    use core::arch::wasm32::*;
    let h_ptr = history.as_ptr();

    let mean = unsafe {
        let mut s0 = f32x4_splat(0.0);
        let mut s1 = f32x4_splat(0.0);
        let mut i = 0;
        while i < 160 {
            s0 = f32x4_add(s0, v128_load(h_ptr.add(i) as *const v128));
            s1 = f32x4_add(s1, v128_load(h_ptr.add(i + 4) as *const v128));
            i += 8;
        }
        let s = f32x4_add(s0, s1);
        (f32x4_extract_lane::<0>(s)
            + f32x4_extract_lane::<1>(s)
            + f32x4_extract_lane::<2>(s)
            + f32x4_extract_lane::<3>(s))
            * (1.0 / 160.0)
    };

    // Zero-padded signal[160..176] lets SIMD dot products run in full 4-lane steps without tail branches.
    let mut signal = [0.0f32; 176];
    let mut sq = [0.0f32; 160];
    let s_ptr = signal.as_mut_ptr();
    let q_ptr = sq.as_mut_ptr();
    unsafe {
        let mean_v = f32x4_splat(mean);
        let mut i = 0;
        while i < 160 {
            let v0 = f32x4_sub(v128_load(h_ptr.add(i) as *const v128), mean_v);
            let v1 = f32x4_sub(v128_load(h_ptr.add(i + 4) as *const v128), mean_v);
            v128_store(s_ptr.add(i) as *mut v128, v0);
            v128_store(s_ptr.add(i + 4) as *mut v128, v1);
            v128_store(q_ptr.add(i) as *mut v128, f32x4_mul(v0, v0));
            v128_store(q_ptr.add(i + 4) as *mut v128, f32x4_mul(v1, v1));
            i += 8;
        }
    }

    // Additive prefix/suffix energy power[lag] = sum(sq[0..160-lag]) + sum(sq[lag..160]) with zero subtraction.
    let mut power = [1e-12f32; 68];
    let (mut left, mut right) = unsafe {
        let mut l0 = f32x4_splat(0.0);
        let mut i = 0;
        while i < 92 {
            l0 = f32x4_add(l0, v128_load(q_ptr.add(i) as *const v128));
            i += 4;
        }
        let left = f32x4_extract_lane::<0>(l0)
            + f32x4_extract_lane::<1>(l0)
            + f32x4_extract_lane::<2>(l0)
            + f32x4_extract_lane::<3>(l0)
            + sq[92]
            + sq[93]
            + sq[94];

        let mut r0 = f32x4_splat(0.0);
        let mut j = 68;
        while j < 160 {
            r0 = f32x4_add(r0, v128_load(q_ptr.add(j) as *const v128));
            j += 4;
        }
        let right = sq[65]
            + sq[66]
            + sq[67]
            + f32x4_extract_lane::<0>(r0)
            + f32x4_extract_lane::<1>(r0)
            + f32x4_extract_lane::<2>(r0)
            + f32x4_extract_lane::<3>(r0);
        (left, right)
    };
    power[65] = (left + right).max(1e-12);
    let mut lag = 65usize;
    while lag > 7 {
        lag -= 1;
        left += sq[159 - lag];
        right += sq[lag];
        power[lag] = (left + right).max(1e-12);
    }

    // 8-lag SIMD register-blocked dot products for lags 7..=62, then 4-lag for 63..=66.
    let mut nsdf = [0.0f32; 68];
    let s_read = signal.as_ptr();
    let p_ptr = power.as_ptr();
    let n_ptr = nsdf.as_mut_ptr();
    let two = f32x4_splat(2.0);
    unsafe {
        let mut base = 7usize;
        while base <= 55 {
            let mut a0 = f32x4_splat(0.0);
            let mut a1 = f32x4_splat(0.0);
            let mut a2 = f32x4_splat(0.0);
            let mut a3 = f32x4_splat(0.0);
            let mut a4 = f32x4_splat(0.0);
            let mut a5 = f32x4_splat(0.0);
            let mut a6 = f32x4_splat(0.0);
            let mut a7 = f32x4_splat(0.0);

            let mut y0 = v128_load(s_read.add(base) as *const v128);
            let mut y4 = v128_load(s_read.add(base + 4) as *const v128);
            let limit = (160 - base + 3) & !3;
            let mut j = 0;
            while j < limit {
                let x = v128_load(s_read.add(j) as *const v128);
                let y8 = v128_load(s_read.add(j + base + 8) as *const v128);

                a0 = f32x4_add(a0, f32x4_mul(x, y0));
                a1 = f32x4_add(a1, f32x4_mul(x, i32x4_shuffle::<1, 2, 3, 4>(y0, y4)));
                a2 = f32x4_add(a2, f32x4_mul(x, i32x4_shuffle::<2, 3, 4, 5>(y0, y4)));
                a3 = f32x4_add(a3, f32x4_mul(x, i32x4_shuffle::<3, 4, 5, 6>(y0, y4)));

                a4 = f32x4_add(a4, f32x4_mul(x, y4));
                a5 = f32x4_add(a5, f32x4_mul(x, i32x4_shuffle::<1, 2, 3, 4>(y4, y8)));
                a6 = f32x4_add(a6, f32x4_mul(x, i32x4_shuffle::<2, 3, 4, 5>(y4, y8)));
                a7 = f32x4_add(a7, f32x4_mul(x, i32x4_shuffle::<3, 4, 5, 6>(y4, y8)));

                y0 = y4;
                y4 = y8;
                j += 4;
            }
            let sum_lo = hsum4(a0, a1, a2, a3);
            let sum_hi = hsum4(a4, a5, a6, a7);
            let pow_lo = v128_load(p_ptr.add(base) as *const v128);
            let pow_hi = v128_load(p_ptr.add(base + 4) as *const v128);
            v128_store(
                n_ptr.add(base) as *mut v128,
                f32x4_div(f32x4_mul(two, sum_lo), pow_lo),
            );
            v128_store(
                n_ptr.add(base + 4) as *mut v128,
                f32x4_div(f32x4_mul(two, sum_hi), pow_hi),
            );
            base += 8;
        }

        let base = 63usize;
        let mut a0 = f32x4_splat(0.0);
        let mut a1 = f32x4_splat(0.0);
        let mut a2 = f32x4_splat(0.0);
        let mut a3 = f32x4_splat(0.0);
        let mut y0 = v128_load(s_read.add(base) as *const v128);
        let limit = (160 - base + 3) & !3;
        let mut j = 0;
        while j < limit {
            let x = v128_load(s_read.add(j) as *const v128);
            let y4 = v128_load(s_read.add(j + base + 4) as *const v128);
            a0 = f32x4_add(a0, f32x4_mul(x, y0));
            a1 = f32x4_add(a1, f32x4_mul(x, i32x4_shuffle::<1, 2, 3, 4>(y0, y4)));
            a2 = f32x4_add(a2, f32x4_mul(x, i32x4_shuffle::<2, 3, 4, 5>(y0, y4)));
            a3 = f32x4_add(a3, f32x4_mul(x, i32x4_shuffle::<3, 4, 5, 6>(y0, y4)));
            y0 = y4;
            j += 4;
        }
        let sum_lo = hsum4(a0, a1, a2, a3);
        let pow_lo = v128_load(p_ptr.add(base) as *const v128);
        v128_store(
            n_ptr.add(base) as *mut v128,
            f32x4_div(f32x4_mul(two, sum_lo), pow_lo),
        );
    }
    nsdf
}

#[cfg(not(target_arch = "wasm32"))]
fn compute_nsdf(history: &[f32; 160]) -> [f32; 68] {
    let mean = history.iter().sum::<f32>() * (1.0 / 160.0);
    let signal = history.map(|x| x - mean);
    let sq = signal.map(|x| x * x);
    let mut power = [1e-12f32; 68];
    let mut left: f32 = sq[..95].iter().sum();
    let mut right: f32 = sq[65..].iter().sum();
    power[65] = (left + right).max(1e-12);
    for lag in (7..65).rev() {
        left += sq[159 - lag];
        right += sq[lag];
        power[lag] = (left + right).max(1e-12);
    }
    let mut nsdf = [0.0f32; 68];
    for lag in 7..=65 {
        let mut xy = 0.0f32;
        for (&x, &y) in signal.iter().zip(&signal[lag..]) {
            xy += x * y;
        }
        nsdf[lag] = 2.0 * xy / power[lag];
    }
    nsdf
}

// Keep 40 ms at 4 kHz for pitch. A 20 ms frame alone contains barely
// one period at low F0. Box averaging attenuates highs before decimation.
struct Pitch {
    history: [f32; 160],
    partial: f32,
    phase: u8,
}

impl Default for Pitch {
    fn default() -> Self {
        Self {
            history: [0.; 160],
            partial: 0.,
            phase: 0,
        }
    }
}

impl Pitch {
    fn extract(&mut self, pcm: &[f32], audible: bool) -> (f32, f32) {
        let keep = pcm.len().min(640);
        let src = &pcm[pcm.len() - keep..];
        let frames = (keep + self.phase as usize) / 4;
        if frames < 160 {
            self.history.copy_within(frames.., 0);
        }
        let mut write = 160 - frames;
        if self.phase == 0 {
            let aligned_frames = keep / 4;
            decimate4_aligned(
                &src[..aligned_frames * 4],
                &mut self.history[write..write + aligned_frames],
            );
            for &x in &src[aligned_frames * 4..] {
                self.partial += x;
                self.phase += 1;
            }
        } else {
            for &x in src {
                self.partial += x;
                self.phase += 1;
                if self.phase == 4 {
                    self.history[write] = self.partial * 0.25;
                    write += 1;
                    self.partial = 0.;
                    self.phase = 0;
                }
            }
        }
        // Silence still advances history, but needs no lag search.
        if !audible {
            return (0., 0.);
        }
        // Normalized square difference function (McLeod), 62.5..500 Hz.
        let nsdf = compute_nsdf(&self.history);
        let mut best = 0.0f32;
        for i in 8..=64 {
            let v = nsdf[i];
            if v > nsdf[i - 1] && v >= nsdf[i + 1] && v > best {
                best = v;
            }
        }
        let threshold = (0.90 * best).max(0.48);
        for i in 8..=64 {
            let b = nsdf[i];
            let a = nsdf[i - 1];
            let c = nsdf[i + 1];
            if b > a && b >= c && b >= threshold {
                let offset = (a - c) * 0.5 / (a - 2. * b + c);
                return (4000. / (i as f32 + offset), b);
            }
        }
        (0., best)
    }
}

#[derive(Default)]
pub struct Voice {
    pitch: Pitch,
    voiced_ms: f32,
    f0: Baseline,
    db: Baseline,
    roughness: Baseline,
    air: Baseline,
    emotion: [Baseline; 3],
    last_pitch: f32,
    last_log_pitch: f32,
    last_rms: f32,
    last_valence: f32,
    unweighted: Peer,
    pitch_center: f32,
    pitch_variance: f32,
    rough: f32,
    laugh_tail: f32,
    cached_dt: f32,
    cached_drift_ms: f32,
    a_100: f32,
    a_400: f32,
    decay_280: f32,
    a_drift: f32,
}

fn unit(x: f32) -> f32 {
    x.clamp(0., 1.)
}

impl Voice {
    #[cfg(test)]
    pub fn process(
        &mut self,
        pcm: &[f32],
        adv: Option<[f32; 3]>,
        events: [f32; 4],
        config: &Config,
    ) -> Peer {
        let n = pcm.len().max(1) as f32;
        let mean = sum_slice(pcm) / n;
        self.process_with_mean(pcm, mean, adv, events, config)
    }

    pub(crate) fn process_with_mean(
        &mut self,
        pcm: &[f32],
        mean: f32,
        adv: Option<[f32; 3]>,
        events: [f32; 4],
        config: &Config,
    ) -> Peer {
        let dt = pcm.len() as f32 * (1.0 / 16.0);
        if dt != self.cached_dt || config.drift_ms != self.cached_drift_ms {
            self.cached_dt = dt;
            self.cached_drift_ms = config.drift_ms;
            self.a_100 = alpha(dt, 100.);
            self.a_400 = alpha(dt, 400.);
            self.decay_280 = (-dt / 280.).exp();
            self.a_drift = alpha(dt, config.drift_ms);
        }
        let n = pcm.len().max(1) as f32;
        let (power, high) = frame_power_and_high(pcm, mean);
        let rms = (power / n).sqrt();
        let db = 20. * rms.max(1e-6).log10();
        let level = unit((db + 58.) * (1.0 / 15.0));
        let (hz, clarity) = self.pitch.extract(pcm, level > 0.);
        // Require periodic structure as well as energy to calibrate.
        let vad = level * (0.25 + 0.75 * unit(clarity));
        let speaking = vad >= 0.55 && hz > 0.;
        let drift = (self.voiced_ms >= config.target_ms).then_some(self.a_drift);
        let raw_adv = adv.unwrap_or([0.5; 3]).map(unit);

        // First-difference energy relative to AC power measures spectral tilt.
        let tilt = (high / power.max(1e-10)).sqrt();
        let air = level * unit(tilt * 0.85) * (1. - unit(clarity));
        let mut drop = 0.;
        if speaking {
            self.voiced_ms += dt;
            let log_pitch = hz.ln();
            if self.last_pitch > 0. {
                // Frame-level proxies for period jitter and amplitude shimmer.
                let jump = self.last_log_pitch - log_pitch;
                let shimmer = (self.last_rms - rms) / self.last_rms.max(rms);
                let rough = 0.8 * unit((jump.abs() - 0.008) * 10.)
                    + 0.2 * unit((shimmer.abs() - 0.08) * 3.);
                self.rough += self.a_100 * (rough - self.rough);
                drop = unit((jump - 0.06) * 6.) * unit((shimmer - 0.25) * 2.);
            } else {
                self.pitch_center = log_pitch;
                self.pitch_variance = 0.;
                self.rough = 0.;
            }
            self.last_log_pitch = log_pitch;
            let a = self.a_400;
            let diff = log_pitch - self.pitch_center;
            self.pitch_center += a * diff;
            self.pitch_variance = (1. - a) * (self.pitch_variance + a * diff * diff);
            self.f0.observe(hz, drift);
            self.db.observe(db, drift);
            self.roughness.observe(self.rough, drift);
            self.air.observe(air, drift);
            if adv.is_some() {
                for (base, x) in self.emotion.iter_mut().zip(raw_adv) {
                    base.observe(x, drift);
                }
            }
        }
        self.last_pitch = if speaking { hz } else { 0. };
        self.last_rms = rms;
        let (_, _, weight) = self.calibration(config);
        let [laughter, snicker, sigh, throat_clear] = events.map(unit);
        let [arousal, dominance, valence] = std::array::from_fn(|i| {
            if adv.is_some() && speaking {
                (self.emotion[i].z(raw_adv[i], 0.075) * (1.0 / 3.0)).clamp(-1., 1.)
            } else {
                0.
            }
        });
        let falling = unit((self.last_valence - weight * valence) * 2.);
        self.last_valence = weight * valence;
        let cold = unit(-self.last_valence)
            .max(unit((0.5 - raw_adv[2]) * 3.))
            .max(falling);
        let laugh = snicker
            .max(laughter * (0.25 + 0.75 * cold))
            .max(drop * (0.4 + 0.6 * cold));
        self.laugh_tail = laugh.max(self.laugh_tail * self.decay_280);
        let breath = unit(self.air.z(air, 0.18) * (1.0 / 3.0)).max(sigh);
        self.unweighted = Peer {
            speaking,
            vad: if speaking { vad } else { vad.min(0.54) },
            progress: 0.,
            voiced_ms: self.voiced_ms,
            baseline_pitch: 0.,
            valence,
            arousal,
            dominance,
            raw_adv,
            pitch: self.last_pitch,
            flatness: if speaking {
                let relative_sd = self.f0.m2 / self.f0.count.saturating_sub(1).max(1) as f32;
                let normal = (relative_sd.sqrt() / self.f0.mean).clamp(0.04, 0.2);
                unit(1. - self.pitch_variance.sqrt() / normal)
            } else {
                0.
            },
            jitter: if speaking {
                unit(self.roughness.z(self.rough, 0.10) * (1.0 / 3.0))
            } else {
                0.
            },
            breathiness: breath,
            forced_laugh: self.laugh_tail,
            energy: if speaking {
                (self.db.z(db, 5.) * (1.0 / 6.0)).clamp(-0.5, 0.5)
            } else {
                0.
            },
            sigh,
            snicker,
            laughter,
            throat_clear,
        };
        let mut peer = self.unweighted;
        self.recalibrate(&mut peer, config, true);
        peer
    }

    fn calibration(&self, config: &Config) -> (f32, bool, f32) {
        let progress = unit(self.voiced_ms / config.target_ms);
        let provisional = self.voiced_ms >= config.provisional_ms.min(config.target_ms);
        let weight = if provisional {
            progress * progress * (3. - 2. * progress)
        } else {
            0.
        };
        (progress, provisional, weight)
    }

    // Reweight cached evidence without counting another frame or reviving expired speech.
    pub fn recalibrate(&mut self, p: &mut Peer, config: &Config, live: bool) {
        let (progress, provisional, weight) = self.calibration(config);
        p.progress = progress;
        p.baseline_pitch = if provisional { self.f0.mean } else { 0. };
        let raw = &self.unweighted;
        self.last_valence = raw.valence * weight;
        if live {
            p.valence = self.last_valence;
            p.arousal = raw.arousal * weight;
            p.dominance = raw.dominance * weight;
            p.jitter = raw.jitter * weight;
            p.breathiness = raw.breathiness * weight;
            p.forced_laugh = raw.forced_laugh * weight;
            p.energy = if p.speaking { 0.5 + raw.energy * weight } else { 0. };
            p.sigh = raw.sigh * weight;
            p.snicker = raw.snicker * weight;
            p.laughter = raw.laughter * weight;
            p.throat_clear = raw.throat_clear * weight;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(i: usize, hz: f32, gain: f32) -> [f32; 320] {
        std::array::from_fn(|j| {
            gain * ((320 * i + j) as f32 * std::f32::consts::TAU * hz / 16000.).sin()
        })
    }

    #[test]
    fn silence_and_constant_offset_do_not_advance_calibration() {
        let mut voice = Voice::default();
        for dc in [0., 0.1, 0.9] {
            let p = voice.process(&[dc; 320], None, [0.; 4], &Config::default());
            assert!(!p.speaking);
            assert_eq!(p.voiced_ms, 0.);
        }
    }

    #[test]
    fn neutral_speech_and_event_gating() {
        for (hz, gain) in [(110., 0.03), (230., 0.65)] {
            let mut voice = Voice::default();
            let cfg = Config::default();
            let mut p = Peer::default();
            for i in 0..410 {
                let events = if i < 50 { [1.; 4] } else { [0.; 4] };
                p = voice.process(&tone(i, hz, gain), Some([0.6, 0.2, 0.7]), events, &cfg);
                if i < 50 {
                    assert_eq!(p.forced_laugh, 0.);
                    assert_eq!(p.baseline_pitch, 0.);
                }
            }
            assert_eq!(p.progress, 1.);
            assert!((p.baseline_pitch - hz).abs() < 0.05);
            assert!(p.valence.abs() < 0.01 && p.jitter < 0.02 && p.flatness > 0.9);
            assert!((p.energy - 0.5).abs() < 0.04);
            let p = voice.process(
                &tone(410, hz, gain),
                Some([0.9, 0.5, 0.3]),
                [1., 0., 0.8, 0.],
                &cfg,
            );
            assert!(p.forced_laugh > 0.9 && p.valence < -0.9 && p.breathiness >= 0.8);
        }
    }

    #[test]
    fn aperiodic_breath_does_not_train_pitch() {
        let cfg = Config {
            target_ms: 200.,
            ..Config::default()
        };
        let mut voice = Voice::default();
        for i in 0..12 {
            voice.process(&tone(i, 160., 0.1), None, [0.; 4], &cfg);
        }
        let mut seed = 705u32;
        for _ in 0..20 {
            let noise: [f32; 320] = std::array::from_fn(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                seed as i32 as f32 / i32::MAX as f32 * 0.35
            });
            let p = voice.process(&noise, None, [0.; 4], &cfg);
            assert!(p.vad < 0.55 && p.breathiness > 0.75);
            assert_eq!(p.voiced_ms, 240.);
        }
    }

    #[test]
    fn welford_then_drift() {
        let mut b = Baseline::default();
        for v in [1., 2., 3.] {
            b.observe(v, None);
        }
        assert_eq!(b.mean, 2.);
        assert_eq!(b.z(3., 0.01), 1.);
        b.observe(4., Some(0.25));
        assert_eq!(b.mean, 2.5);
        assert!((b.m2 - 3.).abs() < 1e-6);
    }

    #[test]
    fn nsdf_matches_naive_reference() {
        let history: [f32; 160] = std::array::from_fn(|i| {
            let theta = i as f32 * std::f32::consts::TAU * 137.5 / 4000.0;
            0.7 * theta.sin() + 0.2 * (2.0 * theta).sin() + 0.05
        });
        let fast = compute_nsdf(&history);
        let mean = history.iter().sum::<f32>() / 160.0;
        let signal = history.map(|x| x - mean);
        for lag in 7..=65 {
            let (mut xy, mut power) = (0.0f32, 0.0f32);
            for (&x, &y) in signal.iter().zip(&signal[lag..]) {
                xy += x * y;
                power += x * x + y * y;
            }
            let expected = 2.0 * xy / power.max(1e-12);
            assert!((fast[lag] - expected).abs() < 1e-5, "lag {lag}");
        }
    }
}
