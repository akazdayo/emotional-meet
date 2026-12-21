//! audEERING wav2small (VGG7), batch size one, 16 kHz mono.
//! Graph and parameter provenance: https://huggingface.co/audeering/wav2small
//! The working sets are shared across peers and never grow during inference.
const CHANNELS: usize = 13;
const MELS: usize = 26;
const SAMPLES: usize = 16_000;
const FRAMES: usize = (SAMPLES - 64) / 32 + 1;
const ROWS: usize = FRAMES.div_ceil(2);
const WEIGHTS: &[u8] = include_bytes!("../model/weights.bin");

struct Weights<'a>(&'a [u8]);
impl Weights<'_> {
    fn take(&mut self, n: usize) -> Vec<f32> {
        let (bytes, rest) = self.0.split_at(n * 4);
        self.0 = rest;
        bytes
            .chunks_exact(4)
            .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
            .collect()
    }
}

// ============================================================================
// Portable WASM SIMD128 fast path (Quarter-Interleaved F(6x6) + F(2x2) + RFFT)
// ============================================================================
#[cfg(target_arch = "wasm32")]
mod simd {
    use super::*;
    use core::arch::wasm32::*;
    use core::mem::MaybeUninit;

    // Quarter-interleaved time v128 layout: [C][F_PAD][STRIDE] of v128.
    // Each v128 holds four frames [t, t+Q, t+2Q, t+3Q], eliminating all
    // intra-layer transposes/shuffles across logmel, conv0..6, max_pool & attn.
    const FULL_Q: usize = 126; // 4 * 126 = 504 >= 499; 21 F(6) tiles along T
    const FULL_STRIDE: usize = 130; // 1 left halo + 126 + 1 right halo + 2 pad
    const FULL_F: usize = 30; // 1 top zero + 26 + 3 bottom pad
    const FULL_PLANE: usize = FULL_F * FULL_STRIDE;

    const HALF_Q: usize = 63; // exact stride-2 pool of FULL_Q; 4 * 63 = 252 >= 250
    const HALF_STRIDE: usize = 70; // 1 left halo + 66 (11*6) + 3 pad
    const HALF_F: usize = 16; // 1 top zero + 13 + 2 bottom pad
    const HALF_PLANE: usize = HALF_F * HALF_STRIDE;

    // Diagonally-balanced Winograd F(6, 3) filter matrix for {0, ±1, ±2, ±1/2, ∞},
    // with rows 3,4 scaled by 1/4 to match the 4-constant bt8 transform.
    const G6: [[f64; 3]; 8] = [
        [-1.0, 0.0, 0.0],
        [-2.0 / 9.0, -2.0 / 9.0, -2.0 / 9.0],
        [-2.0 / 9.0, 2.0 / 9.0, -2.0 / 9.0],
        [1.0 / 45.0, 2.0 / 45.0, 4.0 / 45.0],
        [1.0 / 45.0, -2.0 / 45.0, 4.0 / 45.0],
        [8.0 / 45.0, 4.0 / 45.0, 2.0 / 45.0],
        [8.0 / 45.0, -4.0 / 45.0, 2.0 / 45.0],
        [0.0, 0.0, 1.0],
    ];

    // Exact Winograd F(2, 3) filter matrix for {0, 1, -1, ∞}.
    const G2: [[f64; 3]; 4] = [
        [1.0, 0.0, 0.0],
        [0.5, 0.5, 0.5],
        [0.5, -0.5, 0.5],
        [0.0, 0.0, 1.0],
    ];

    struct SparseMel {
        offsets: [usize; MELS + 1],
        bins: Vec<usize>,
        coeffs: Vec<f32>,
    }
    impl SparseMel {
        fn from_dense(mel: &[f32]) -> Self {
            let mut offsets = [0usize; MELS + 1];
            let mut bins = Vec::new();
            let mut coeffs = Vec::new();
            for j in 0..MELS {
                offsets[j] = bins.len();
                for k in 0..33 {
                    let c = mel[k * MELS + j];
                    if c != 0.0 {
                        bins.push(k);
                        coeffs.push(c);
                    }
                }
            }
            offsets[MELS] = bins.len();
            Self {
                offsets,
                bins,
                coeffs,
            }
        }
    }

    enum SpectrogramFrontend {
        HannFft64 {
            win: [f32; 64],
            w32_re: [f32; 16],
            w32_im: [f32; 16],
            u64_re: [f32; 16],
            u64_im: [f32; 16],
        },
        GeneralDft {
            real: Vec<f32>,
            imag: Vec<f32>,
        },
    }

    impl SpectrogramFrontend {
        fn from_dft(dft: Vec<f32>) -> Self {
            let (real, imag) = dft.split_at(33 * 64);
            let mut is_windowed_dft = true;
            'check: for k in 0..33 {
                for n in 0..64 {
                    let ang = 2.0 * core::f64::consts::PI * (k * n) as f64 / 64.0;
                    let w = real[n] as f64;
                    let expected_re = (w * ang.cos()) as f32;
                    let expected_im = (-w * ang.sin()) as f32;
                    if (real[k * 64 + n] - expected_re).abs() > 1e-5
                        || (imag[k * 64 + n] - expected_im).abs() > 1e-5
                    {
                        is_windowed_dft = false;
                        break 'check;
                    }
                }
            }
            if is_windowed_dft {
                let mut win = [0.0f32; 64];
                win.copy_from_slice(&real[..64]);
                let mut w32_re = [0.0f32; 16];
                let mut w32_im = [0.0f32; 16];
                let mut u64_re = [0.0f32; 16];
                let mut u64_im = [0.0f32; 16];
                for k in 0..16 {
                    let a32 = -2.0 * core::f64::consts::PI * (k as f64) / 32.0;
                    w32_re[k] = a32.cos() as f32;
                    w32_im[k] = a32.sin() as f32;
                    let a64 = -2.0 * core::f64::consts::PI * (k as f64) / 64.0;
                    u64_re[k] = a64.cos() as f32;
                    u64_im[k] = a64.sin() as f32;
                }
                Self::HannFft64 {
                    win,
                    w32_re,
                    w32_im,
                    u64_re,
                    u64_im,
                }
            } else {
                Self::GeneralDft {
                    real: real.to_vec(),
                    imag: imag.to_vec(),
                }
            }
        }

        #[inline(never)]
        fn logmel(&self, pcm: &[f32], signal: &mut [f32], mel: &SparseMel, dst: &mut [v128]) {
            // SAFETY: pcm has SAMPLES elements, signal has SAMPLES + 256 elements (tail zeros),
            // dst has >= FULL_PLANE elements.
            unsafe {
                let sp = pcm.as_ptr();
                let sigp = signal.as_mut_ptr();
                let mut s0 = f32x4_splat(0.0);
                let mut s1 = s0;
                let mut s2 = s0;
                let mut s3 = s0;
                for i in (0..SAMPLES).step_by(16) {
                    s0 = f32x4_add(s0, v128_load(sp.add(i).cast()));
                    s1 = f32x4_add(s1, v128_load(sp.add(i + 4).cast()));
                    s2 = f32x4_add(s2, v128_load(sp.add(i + 8).cast()));
                    s3 = f32x4_add(s3, v128_load(sp.add(i + 12).cast()));
                }
                let sum_v = f32x4_add(f32x4_add(s0, s1), f32x4_add(s2, s3));
                let mean = ((f32x4_extract_lane::<0>(sum_v) + f32x4_extract_lane::<1>(sum_v))
                    + (f32x4_extract_lane::<2>(sum_v) + f32x4_extract_lane::<3>(sum_v)))
                    / SAMPLES as f32;
                let mean_v = f32x4_splat(mean);

                let mut sq0 = f32x4_splat(0.0);
                let mut sq1 = sq0;
                let mut sq2 = sq0;
                let mut sq3 = sq0;
                for i in (0..SAMPLES).step_by(16) {
                    let d0 = f32x4_sub(v128_load(sp.add(i).cast()), mean_v);
                    let d1 = f32x4_sub(v128_load(sp.add(i + 4).cast()), mean_v);
                    let d2 = f32x4_sub(v128_load(sp.add(i + 8).cast()), mean_v);
                    let d3 = f32x4_sub(v128_load(sp.add(i + 12).cast()), mean_v);
                    v128_store(sigp.add(i).cast(), d0);
                    v128_store(sigp.add(i + 4).cast(), d1);
                    v128_store(sigp.add(i + 8).cast(), d2);
                    v128_store(sigp.add(i + 12).cast(), d3);
                    sq0 = f32x4_add(sq0, f32x4_mul(d0, d0));
                    sq1 = f32x4_add(sq1, f32x4_mul(d1, d1));
                    sq2 = f32x4_add(sq2, f32x4_mul(d2, d2));
                    sq3 = f32x4_add(sq3, f32x4_mul(d3, d3));
                }
                let sq_v = f32x4_add(f32x4_add(sq0, sq1), f32x4_add(sq2, sq3));
                let sq = (f32x4_extract_lane::<0>(sq_v) + f32x4_extract_lane::<1>(sq_v))
                    + (f32x4_extract_lane::<2>(sq_v) + f32x4_extract_lane::<3>(sq_v));
                let inv_norm = 1.0 / (sq / SAMPLES as f32 + 1e-7).sqrt();

                let dp = dst.as_mut_ptr();
                let zero = f32x4_splat(0.0);

                match self {
                    Self::HannFft64 {
                        win,
                        w32_re,
                        w32_im,
                        u64_re,
                        u64_im,
                    } => {
                        let mut swin = [0.0f32; 64];
                        for i in 0..64 {
                            swin[i] = win[i] * inv_norm;
                        }
                        const BITREV32: [usize; 32] = [
                            0, 16, 8, 24, 4, 20, 12, 28, 2, 18, 10, 26, 6, 22, 14, 30, 1, 17, 9,
                            25, 5, 21, 13, 29, 3, 19, 11, 27, 7, 23, 15, 31,
                        ];
                        let half = f32x4_splat(0.5);
                        let sqh = f32x4_splat(core::f32::consts::FRAC_1_SQRT_2);

                        for t in 0..FULL_Q {
                            let mut re = [zero; 32];
                            let mut im = [zero; 32];
                            let b0 = sigp.add(t * 32);
                            let b1 = sigp.add((t + FULL_Q) * 32);
                            let b2 = sigp.add((t + 2 * FULL_Q) * 32);
                            let b3 = sigp.add((t + 3 * FULL_Q) * 32);
                            for k in 0..16 {
                                let off = k * 4;
                                let (x0, x1, x2, x3) = transpose4x4(
                                    v128_load(b0.add(off).cast()),
                                    v128_load(b1.add(off).cast()),
                                    v128_load(b2.add(off).cast()),
                                    v128_load(b3.add(off).cast()),
                                );
                                let idx0 = BITREV32[k * 2];
                                let idx1 = BITREV32[k * 2 + 1];
                                re[idx0] = f32x4_mul(x0, f32x4_splat(swin[off]));
                                im[idx0] = f32x4_mul(x1, f32x4_splat(swin[off + 1]));
                                re[idx1] = f32x4_mul(x2, f32x4_splat(swin[off + 2]));
                                im[idx1] = f32x4_mul(x3, f32x4_splat(swin[off + 3]));
                            }
                            // 32-point radix-2 complex FFT (4 frames in parallel)
                            for i in (0..32).step_by(2) {
                                let (ar, ai, br, bi) = (re[i], im[i], re[i + 1], im[i + 1]);
                                re[i] = f32x4_add(ar, br);
                                im[i] = f32x4_add(ai, bi);
                                re[i + 1] = f32x4_sub(ar, br);
                                im[i + 1] = f32x4_sub(ai, bi);
                            }
                            for i in (0..32).step_by(4) {
                                let (ar, ai, br, bi) = (re[i], im[i], re[i + 2], im[i + 2]);
                                re[i] = f32x4_add(ar, br);
                                im[i] = f32x4_add(ai, bi);
                                re[i + 2] = f32x4_sub(ar, br);
                                im[i + 2] = f32x4_sub(ai, bi);
                                let (ar, ai, br, bi) = (re[i + 1], im[i + 1], re[i + 3], im[i + 3]);
                                re[i + 1] = f32x4_add(ar, bi);
                                im[i + 1] = f32x4_sub(ai, br);
                                re[i + 3] = f32x4_sub(ar, bi);
                                im[i + 3] = f32x4_add(ai, br);
                            }
                            for i in (0..32).step_by(8) {
                                let (ar, ai, br, bi) = (re[i], im[i], re[i + 4], im[i + 4]);
                                re[i] = f32x4_add(ar, br);
                                im[i] = f32x4_add(ai, bi);
                                re[i + 4] = f32x4_sub(ar, br);
                                im[i + 4] = f32x4_sub(ai, bi);
                                let (ar, ai, br, bi) = (re[i + 1], im[i + 1], re[i + 5], im[i + 5]);
                                let tr = f32x4_mul(f32x4_add(br, bi), sqh);
                                let ti = f32x4_mul(f32x4_sub(bi, br), sqh);
                                re[i + 1] = f32x4_add(ar, tr);
                                im[i + 1] = f32x4_add(ai, ti);
                                re[i + 5] = f32x4_sub(ar, tr);
                                im[i + 5] = f32x4_sub(ai, ti);
                                let (ar, ai, br, bi) = (re[i + 2], im[i + 2], re[i + 6], im[i + 6]);
                                re[i + 2] = f32x4_add(ar, bi);
                                im[i + 2] = f32x4_sub(ai, br);
                                re[i + 6] = f32x4_sub(ar, bi);
                                im[i + 6] = f32x4_add(ai, br);
                                let (ar, ai, br, bi) = (re[i + 3], im[i + 3], re[i + 7], im[i + 7]);
                                let tr = f32x4_mul(f32x4_sub(bi, br), sqh);
                                let ti = f32x4_neg(f32x4_mul(f32x4_add(br, bi), sqh));
                                re[i + 3] = f32x4_add(ar, tr);
                                im[i + 3] = f32x4_add(ai, ti);
                                re[i + 7] = f32x4_sub(ar, tr);
                                im[i + 7] = f32x4_sub(ai, ti);
                            }
                            for i in (0..32).step_by(16) {
                                for k in 0..8 {
                                    let wr = f32x4_splat(w32_re[k * 2]);
                                    let wi = f32x4_splat(w32_im[k * 2]);
                                    let (br, bi) = (re[i + k + 8], im[i + k + 8]);
                                    let tr = f32x4_sub(f32x4_mul(br, wr), f32x4_mul(bi, wi));
                                    let ti = f32x4_add(f32x4_mul(br, wi), f32x4_mul(bi, wr));
                                    let (ar, ai) = (re[i + k], im[i + k]);
                                    re[i + k] = f32x4_add(ar, tr);
                                    im[i + k] = f32x4_add(ai, ti);
                                    re[i + k + 8] = f32x4_sub(ar, tr);
                                    im[i + k + 8] = f32x4_sub(ai, ti);
                                }
                            }
                            for k in 0..16 {
                                let wr = f32x4_splat(w32_re[k]);
                                let wi = f32x4_splat(w32_im[k]);
                                let (br, bi) = (re[k + 16], im[k + 16]);
                                let tr = f32x4_sub(f32x4_mul(br, wr), f32x4_mul(bi, wi));
                                let ti = f32x4_add(f32x4_mul(br, wi), f32x4_mul(bi, wr));
                                let (ar, ai) = (re[k], im[k]);
                                re[k] = f32x4_add(ar, tr);
                                im[k] = f32x4_add(ai, ti);
                                re[k + 16] = f32x4_sub(ar, tr);
                                im[k + 16] = f32x4_sub(ai, ti);
                            }
                            // Unpack 32-pt complex spectrum -> 64-pt real power[0..33]
                            let mut power = [zero; 33];
                            let z0r = f32x4_add(re[0], im[0]);
                            let z32r = f32x4_sub(re[0], im[0]);
                            power[0] = f32x4_mul(z0r, z0r);
                            power[32] = f32x4_mul(z32r, z32r);
                            power[16] =
                                f32x4_add(f32x4_mul(re[16], re[16]), f32x4_mul(im[16], im[16]));
                            for k in 1..16 {
                                let nk = 32 - k;
                                let er = f32x4_mul(half, f32x4_add(re[k], re[nk]));
                                let ei = f32x4_mul(half, f32x4_sub(im[k], im[nk]));
                                let or_ = f32x4_mul(half, f32x4_add(im[k], im[nk]));
                                let oi = f32x4_mul(half, f32x4_sub(re[nk], re[k]));
                                let ur = f32x4_splat(u64_re[k]);
                                let ui = f32x4_splat(u64_im[k]);
                                let tr = f32x4_sub(f32x4_mul(or_, ur), f32x4_mul(oi, ui));
                                let ti = f32x4_add(f32x4_mul(or_, ui), f32x4_mul(oi, ur));
                                let (xr1, xi1) = (f32x4_add(er, tr), f32x4_add(ei, ti));
                                power[k] = f32x4_add(f32x4_mul(xr1, xr1), f32x4_mul(xi1, xi1));
                                let (xr2, xi2) = (f32x4_sub(er, tr), f32x4_sub(ei, ti));
                                power[nk] = f32x4_add(f32x4_mul(xr2, xr2), f32x4_mul(xi2, xi2));
                            }
                            for j in 0..MELS {
                                let s = mel.offsets[j];
                                let e = mel.offsets[j + 1];
                                let val = if s == e {
                                    f32x4_splat(-100.0)
                                } else {
                                    let mut acc = zero;
                                    for idx in s..e {
                                        acc = f32x4_add(
                                            acc,
                                            f32x4_mul(
                                                power[*mel.bins.get_unchecked(idx)],
                                                f32x4_splat(*mel.coeffs.get_unchecked(idx)),
                                            ),
                                        );
                                    }
                                    log10_10_f32x4(acc)
                                };
                                *dp.add((j + 1) * FULL_STRIDE + 1 + t) = val;
                            }
                        }
                    }
                    Self::GeneralDft { real, imag } => {
                        let inv_v = f32x4_splat(inv_norm);
                        for i in (0..SAMPLES).step_by(4) {
                            let p = sigp.add(i).cast();
                            v128_store(p, f32x4_mul(v128_load(p), inv_v));
                        }
                        for t in 0..FULL_Q {
                            let b0 = sigp.add(t * 32);
                            let b1 = sigp.add((t + FULL_Q) * 32);
                            let b2 = sigp.add((t + 2 * FULL_Q) * 32);
                            let b3 = sigp.add((t + 3 * FULL_Q) * 32);
                            let mut frames = [zero; 64];
                            for k in 0..16 {
                                let off = k * 4;
                                let (x0, x1, x2, x3) = transpose4x4(
                                    v128_load(b0.add(off).cast()),
                                    v128_load(b1.add(off).cast()),
                                    v128_load(b2.add(off).cast()),
                                    v128_load(b3.add(off).cast()),
                                );
                                frames[off] = x0;
                                frames[off + 1] = x1;
                                frames[off + 2] = x2;
                                frames[off + 3] = x3;
                            }
                            let mut power = [zero; 33];
                            for k in 0..33 {
                                let rp = real.as_ptr().add(k * 64);
                                let ip = imag.as_ptr().add(k * 64);
                                let (mut ar, mut ai) = (zero, zero);
                                for n in 0..64 {
                                    ar = f32x4_add(
                                        ar,
                                        f32x4_mul(frames[n], v128_load32_splat(rp.add(n).cast())),
                                    );
                                    ai = f32x4_add(
                                        ai,
                                        f32x4_mul(frames[n], v128_load32_splat(ip.add(n).cast())),
                                    );
                                }
                                power[k] = f32x4_add(f32x4_mul(ar, ar), f32x4_mul(ai, ai));
                            }
                            for j in 0..MELS {
                                let s = mel.offsets[j];
                                let e = mel.offsets[j + 1];
                                let val = if s == e {
                                    f32x4_splat(-100.0)
                                } else {
                                    let mut acc = zero;
                                    for idx in s..e {
                                        acc = f32x4_add(
                                            acc,
                                            f32x4_mul(
                                                power[*mel.bins.get_unchecked(idx)],
                                                f32x4_splat(*mel.coeffs.get_unchecked(idx)),
                                            ),
                                        );
                                    }
                                    log10_10_f32x4(acc)
                                };
                                *dp.add((j + 1) * FULL_STRIDE + 1 + t) = val;
                            }
                        }
                    }
                }
                fix_halos::<FULL_Q, FULL_STRIDE, FULL_PLANE>(dst, 1, MELS, FRAMES);
            }
        }
    }

    #[inline(always)]
    unsafe fn transpose4x4(a: v128, b: v128, c: v128, d: v128) -> (v128, v128, v128, v128) {
        let t0 = i32x4_shuffle::<0, 4, 1, 5>(a, b);
        let t1 = i32x4_shuffle::<2, 6, 3, 7>(a, b);
        let t2 = i32x4_shuffle::<0, 4, 1, 5>(c, d);
        let t3 = i32x4_shuffle::<2, 6, 3, 7>(c, d);
        (
            i32x4_shuffle::<0, 1, 4, 5>(t0, t2),
            i32x4_shuffle::<2, 3, 6, 7>(t0, t2),
            i32x4_shuffle::<0, 1, 4, 5>(t1, t3),
            i32x4_shuffle::<2, 3, 6, 7>(t1, t3),
        )
    }

    // Vectorized 10 * log10(max(x, 1e-10)) with < 1 ULP accuracy in IEEE-754 f32.
    #[inline(always)]
    unsafe fn log10_10_f32x4(x: v128) -> v128 {
        let x = f32x4_pmax(x, f32x4_splat(1e-10));
        let e_bits = i32x4_sub(
            i32x4_add(x, i32x4_splat(0x004afb0d)),
            i32x4_splat(0x3f800000),
        );
        let e = f32x4_convert_i32x4(i32x4_shr(e_bits, 23));
        let m = i32x4_sub(x, v128_and(e_bits, i32x4_splat(0xff800000u32 as i32)));
        let one = f32x4_splat(1.0);
        let z = f32x4_div(f32x4_sub(m, one), f32x4_add(m, one));
        let z2 = f32x4_mul(z, z);
        let p = f32x4_add(
            f32x4_splat(8.685889638065037 / 5.0),
            f32x4_mul(z2, f32x4_splat(8.685889638065037 / 7.0)),
        );
        let p = f32x4_add(f32x4_splat(8.685889638065037 / 3.0), f32x4_mul(z2, p));
        let p = f32x4_add(f32x4_splat(8.685889638065037), f32x4_mul(z2, p));
        f32x4_add(f32x4_mul(e, f32x4_splat(3.010299956639812)), f32x4_mul(z, p))
    }

    // Vectorized exp(x) for x <= 0 via 2^(x * log2(e)) with degree-5 Estrin polynomial (< 5e-7 rel err).
    #[inline(always)]
    unsafe fn exp_neg_fast(x: v128) -> v128 {
        let xc = f32x4_pmax(x, f32x4_splat(-87.33654));
        let t = f32x4_mul(xc, f32x4_splat(core::f32::consts::LOG2_E));
        let fx = f32x4_nearest(t);
        let r = f32x4_sub(t, fx);
        let r2 = f32x4_mul(r, r);
        let p01 = f32x4_add(f32x4_splat(1.0), f32x4_mul(r, f32x4_splat(0.69314718)));
        let p23 = f32x4_add(f32x4_splat(0.24022651), f32x4_mul(r, f32x4_splat(0.05550411)));
        let p45 = f32x4_add(f32x4_splat(0.00961813), f32x4_mul(r, f32x4_splat(0.00133336)));
        let p = f32x4_add(p01, f32x4_mul(r2, f32x4_add(p23, f32x4_mul(r2, p45))));
        let n = i32x4_trunc_sat_f32x4(fx);
        let pow2 = i32x4_shl(i32x4_add(n, i32x4_splat(127)), 23);
        f32x4_mul(p, pow2)
    }

    // Maintain 1-pixel halos across the 4 quarter boundaries and zero out-of-range tail in Q3.
    #[inline(always)]
    unsafe fn fix_halos<const Q: usize, const STRIDE: usize, const PLANE: usize>(
        buf: &mut [v128],
        channels: usize,
        w_f: usize,
        h_t: usize,
    ) {
        let bp = buf.as_mut_ptr();
        let zero = f32x4_splat(0.0);
        let q3_valid = h_t - 3 * Q;
        let mask012 = i32x4(-1, -1, -1, 0);
        for c in 0..channels {
            let cb = bp.add(c * PLANE);
            for f in 1..=w_f {
                let row = cb.add(f * STRIDE);
                for t in (1 + q3_valid)..=Q {
                    *row.add(t) = v128_and(*row.add(t), mask012);
                }
                let last = *row.add(Q);
                *row = i32x4_shuffle::<4, 0, 1, 2>(last, zero);
                let first = *row.add(1);
                *row.add(Q + 1) = i32x4_shuffle::<1, 2, 3, 4>(first, zero);
            }
        }
    }

    // First conv layer (1 -> 13, 3x3): exact Winograd F(2x2, 3x3) in registers.
    struct Wino2Conv0 {
        uv: [[v128; 4]; CHANNELS],
        bias: [v128; CHANNELS],
    }
    impl Wino2Conv0 {
        fn load(w: &mut Weights) -> Self {
            let raw = w.take(CHANNELS * 9);
            let sc = w.take(CHANNELS);
            let bi = w.take(CHANNELS);
            let zero = f32x4_splat(0.0);
            let mut uv = [[zero; 4]; CHANNELS];
            let mut bias = [zero; CHANNELS];
            for co in 0..CHANNELS {
                bias[co] = f32x4_splat(bi[co]);
                let s = sc[co] as f64;
                let mut g = [[0.0f64; 3]; 3];
                for kw in 0..3 {
                    for kh in 0..3 {
                        g[kw][kh] = raw[co * 9 + kh * 3 + kw] as f64 * s;
                    }
                }
                let mut tmp = [[0.0f64; 3]; 4];
                for i in 0..4 {
                    for j in 0..3 {
                        tmp[i][j] = G2[i][0] * g[0][j] + G2[i][1] * g[1][j] + G2[i][2] * g[2][j];
                    }
                }
                let mut u = [0.0f32; 16];
                for i in 0..4 {
                    for j in 0..4 {
                        u[i * 4 + j] =
                            (tmp[i][0] * G2[j][0] + tmp[i][1] * G2[j][1] + tmp[i][2] * G2[j][2])
                                as f32;
                    }
                }
                uv[co] = [
                    f32x4(u[0], u[1], u[2], u[3]),
                    f32x4(u[4], u[5], u[6], u[7]),
                    f32x4(u[8], u[9], u[10], u[11]),
                    f32x4(u[12], u[13], u[14], u[15]),
                ];
            }
            Self { uv, bias }
        }

        #[inline(never)]
        fn apply(&self, src: &[v128], dst: &mut [v128]) {
            // SAFETY: src and dst have CHANNELS * FULL_PLANE v128 elements with zero borders.
            unsafe {
                let sp = src.as_ptr();
                let dp = dst.as_mut_ptr();
                let zero = f32x4_splat(0.0);

                for bf in 0..13 {
                    let f0 = bf * 2;
                    let r0 = sp.add(f0 * FULL_STRIDE);
                    let r1 = sp.add((f0 + 1) * FULL_STRIDE);
                    let r2 = sp.add((f0 + 2) * FULL_STRIDE);
                    let r3 = sp.add((f0 + 3) * FULL_STRIDE);
                    let f_out = (f0 + 1) * FULL_STRIDE + 1;

                    let mut d00 = *r0;
                    let mut d01 = *r0.add(1);
                    let mut d10 = *r1;
                    let mut d11 = *r1.add(1);
                    let mut d20 = *r2;
                    let mut d21 = *r2.add(1);
                    let mut d30 = *r3;
                    let mut d31 = *r3.add(1);

                    for bt in 0..63 {
                        let t = bt * 2;
                        let d02 = *r0.add(t + 2);
                        let d03 = *r0.add(t + 3);
                        let d12 = *r1.add(t + 2);
                        let d13 = *r1.add(t + 3);
                        let d22 = *r2.add(t + 2);
                        let d23 = *r2.add(t + 3);
                        let d32 = *r3.add(t + 2);
                        let d33 = *r3.add(t + 3);

                        let t00 = f32x4_sub(d00, d20);
                        let t01 = f32x4_sub(d01, d21);
                        let t02 = f32x4_sub(d02, d22);
                        let t03 = f32x4_sub(d03, d23);
                        let t10 = f32x4_add(d10, d20);
                        let t11 = f32x4_add(d11, d21);
                        let t12 = f32x4_add(d12, d22);
                        let t13 = f32x4_add(d13, d23);
                        let t20 = f32x4_sub(d20, d10);
                        let t21 = f32x4_sub(d21, d11);
                        let t22 = f32x4_sub(d22, d12);
                        let t23 = f32x4_sub(d23, d13);
                        let t30 = f32x4_sub(d10, d30);
                        let t31 = f32x4_sub(d11, d31);
                        let t32 = f32x4_sub(d12, d32);
                        let t33 = f32x4_sub(d13, d33);

                        let v00 = f32x4_sub(t00, t02);
                        let v01 = f32x4_add(t01, t02);
                        let v02 = f32x4_sub(t02, t01);
                        let v03 = f32x4_sub(t01, t03);
                        let v10 = f32x4_sub(t10, t12);
                        let v11 = f32x4_add(t11, t12);
                        let v12 = f32x4_sub(t12, t11);
                        let v13 = f32x4_sub(t11, t13);
                        let v20 = f32x4_sub(t20, t22);
                        let v21 = f32x4_add(t21, t22);
                        let v22 = f32x4_sub(t22, t21);
                        let v23 = f32x4_sub(t21, t23);
                        let v30 = f32x4_sub(t30, t32);
                        let v31 = f32x4_add(t31, t32);
                        let v32 = f32x4_sub(t32, t31);
                        let v33 = f32x4_sub(t31, t33);

                        d00 = d02;
                        d01 = d03;
                        d10 = d12;
                        d11 = d13;
                        d20 = d22;
                        d21 = d23;
                        d30 = d32;
                        d31 = d33;

                        for co in 0..CHANNELS {
                            let w = self.uv.get_unchecked(co);
                            let (w0, w1, w2, w3) = (w[0], w[1], w[2], w[3]);
                            let m00 = f32x4_mul(v00, i32x4_shuffle::<0, 0, 0, 0>(w0, w0));
                            let m01 = f32x4_mul(v01, i32x4_shuffle::<1, 1, 1, 1>(w0, w0));
                            let m02 = f32x4_mul(v02, i32x4_shuffle::<2, 2, 2, 2>(w0, w0));
                            let m03 = f32x4_mul(v03, i32x4_shuffle::<3, 3, 3, 3>(w0, w0));
                            let m10 = f32x4_mul(v10, i32x4_shuffle::<0, 0, 0, 0>(w1, w1));
                            let m11 = f32x4_mul(v11, i32x4_shuffle::<1, 1, 1, 1>(w1, w1));
                            let m12 = f32x4_mul(v12, i32x4_shuffle::<2, 2, 2, 2>(w1, w1));
                            let m13 = f32x4_mul(v13, i32x4_shuffle::<3, 3, 3, 3>(w1, w1));
                            let m20 = f32x4_mul(v20, i32x4_shuffle::<0, 0, 0, 0>(w2, w2));
                            let m21 = f32x4_mul(v21, i32x4_shuffle::<1, 1, 1, 1>(w2, w2));
                            let m22 = f32x4_mul(v22, i32x4_shuffle::<2, 2, 2, 2>(w2, w2));
                            let m23 = f32x4_mul(v23, i32x4_shuffle::<3, 3, 3, 3>(w2, w2));
                            let m30 = f32x4_mul(v30, i32x4_shuffle::<0, 0, 0, 0>(w3, w3));
                            let m31 = f32x4_mul(v31, i32x4_shuffle::<1, 1, 1, 1>(w3, w3));
                            let m32 = f32x4_mul(v32, i32x4_shuffle::<2, 2, 2, 2>(w3, w3));
                            let m33 = f32x4_mul(v33, i32x4_shuffle::<3, 3, 3, 3>(w3, w3));

                            let a00 = f32x4_add(m00, f32x4_add(m10, m20));
                            let a01 = f32x4_add(m01, f32x4_add(m11, m21));
                            let a02 = f32x4_add(m02, f32x4_add(m12, m22));
                            let a03 = f32x4_add(m03, f32x4_add(m13, m23));
                            let a10 = f32x4_sub(f32x4_sub(m10, m20), m30);
                            let a11 = f32x4_sub(f32x4_sub(m11, m21), m31);
                            let a12 = f32x4_sub(f32x4_sub(m12, m22), m32);
                            let a13 = f32x4_sub(f32x4_sub(m13, m23), m33);

                            let bi = *self.bias.get_unchecked(co);
                            let o0 = dp.add(co * FULL_PLANE + f_out + t);
                            *o0 = f32x4_pmax(zero, f32x4_add(bi, f32x4_add(a00, f32x4_add(a01, a02))));
                            *o0.add(1) =
                                f32x4_pmax(zero, f32x4_add(bi, f32x4_sub(f32x4_sub(a01, a02), a03)));
                            *o0.add(FULL_STRIDE) =
                                f32x4_pmax(zero, f32x4_add(bi, f32x4_add(a10, f32x4_add(a11, a12))));
                            *o0.add(FULL_STRIDE + 1) =
                                f32x4_pmax(zero, f32x4_add(bi, f32x4_sub(f32x4_sub(a11, a12), a13)));
                        }
                    }
                }
                fix_halos::<FULL_Q, FULL_STRIDE, FULL_PLANE>(dst, CHANNELS, MELS, FRAMES);
            }
        }
    }

    struct PackedU {
        cg0: Vec<v128>,
        cg1: Vec<v128>,
        cg2: Vec<v128>,
        c12: Vec<v128>,
    }
    impl PackedU {
        fn from_dense(u: &[f32], np: usize) -> Self {
            let mut cg0 = Vec::with_capacity(np * CHANNELS);
            let mut cg1 = Vec::with_capacity(np * CHANNELS);
            let mut cg2 = Vec::with_capacity(np * CHANNELS);
            let mut c12 = Vec::with_capacity(np * 4);
            for p in 0..np {
                let base = p * CHANNELS * CHANNELS;
                for ci in 0..CHANNELS {
                    let row = base + ci * CHANNELS;
                    cg0.push(f32x4(u[row], u[row + 1], u[row + 2], u[row + 3]));
                    cg1.push(f32x4(u[row + 4], u[row + 5], u[row + 6], u[row + 7]));
                    cg2.push(f32x4(u[row + 8], u[row + 9], u[row + 10], u[row + 11]));
                }
                for chunk in 0..4 {
                    let mut v = [0.0f32; 4];
                    for lane in 0..4 {
                        let ci = chunk * 4 + lane;
                        if ci < CHANNELS {
                            v[lane] = u[base + ci * CHANNELS + 12];
                        }
                    }
                    c12.push(f32x4(v[0], v[1], v[2], v[3]));
                }
            }
            Self { cg0, cg1, cg2, c12 }
        }
    }

    struct Wino6Conv {
        u66: PackedU,
        u_tail: PackedU,
        bias: [v128; CHANNELS],
    }
    impl Wino6Conv {
        fn load(w: &mut Weights, is_full: bool) -> Self {
            let raw = w.take(CHANNELS * CHANNELS * 9);
            let sc = w.take(CHANNELS);
            let bi = w.take(CHANNELS);
            let mut bias = [f32x4_splat(0.0); CHANNELS];
            for i in 0..CHANNELS {
                bias[i] = f32x4_splat(bi[i]);
            }

            let mut u66_raw = vec![0.0f32; 64 * CHANNELS * CHANNELS];
            let tail_np = if is_full { 32 } else { 16 };
            let mut u_tail_raw = vec![0.0f32; tail_np * CHANNELS * CHANNELS];

            for co in 0..CHANNELS {
                let s = sc[co] as f64;
                for ci in 0..CHANNELS {
                    let wi = (co * CHANNELS + ci) * 9;
                    let mut g = [[0.0f64; 3]; 3];
                    for kw in 0..3 {
                        for kh in 0..3 {
                            g[kw][kh] = raw[wi + kh * 3 + kw] as f64 * s;
                        }
                    }
                    let mut gt = [[0.0f64; 8]; 3];
                    for kw in 0..3 {
                        for j in 0..8 {
                            gt[kw][j] = G6[j][0] * g[kw][0]
                                + G6[j][1] * g[kw][1]
                                + G6[j][2] * g[kw][2];
                        }
                    }
                    // Transposed point index p = j * NI + i for contiguous transform reads.
                    for j in 0..8 {
                        for i in 0..8 {
                            let val =
                                G6[i][0] * gt[0][j] + G6[i][1] * gt[1][j] + G6[i][2] * gt[2][j];
                            u66_raw[(j * 8 + i) * CHANNELS * CHANNELS + ci * CHANNELS + co] =
                                val as f32;
                        }
                    }
                    if is_full {
                        for j in 0..8 {
                            for i in 0..4 {
                                let val = G2[i][0] * gt[0][j]
                                    + G2[i][1] * gt[1][j]
                                    + G2[i][2] * gt[2][j];
                                u_tail_raw[(j * 4 + i) * CHANNELS * CHANNELS + ci * CHANNELS + co] =
                                    val as f32;
                            }
                        }
                    } else {
                        for j in 0..8 {
                            for kw in 0..2 {
                                u_tail_raw
                                    [(j * 2 + kw) * CHANNELS * CHANNELS + ci * CHANNELS + co] =
                                    gt[kw][j] as f32;
                            }
                        }
                    }
                }
            }
            Self {
                u66: PackedU::from_dense(&u66_raw, 64),
                u_tail: PackedU::from_dense(&u_tail_raw, tail_np),
                bias,
            }
        }
    }

    // 4-constant factorized B^T for F(6, 3) (rows 3,4 scaled x4 to match G6).
    #[inline(always)]
    unsafe fn bt8(x: [v128; 8]) -> [v128; 8] {
        let c525 = f32x4_splat(5.25);
        let c425 = f32x4_splat(4.25);
        let c4 = f32x4_splat(4.0);
        let c05 = f32x4_splat(0.5);

        let d42 = f32x4_sub(x[4], x[2]);
        let d64 = f32x4_sub(x[6], x[4]);
        let d53 = f32x4_sub(x[5], x[3]);
        let d31 = f32x4_sub(x[3], x[1]);

        let t0 = f32x4_sub(f32x4_sub(x[6], x[0]), f32x4_mul(c525, d42));
        let t7 = f32x4_sub(f32x4_sub(x[7], x[1]), f32x4_mul(c525, d53));

        let e1 = f32x4_sub(f32x4_add(x[6], x[2]), f32x4_mul(c425, x[4]));
        let o1 = f32x4_sub(f32x4_add(x[5], x[1]), f32x4_mul(c425, x[3]));

        let e2 = f32x4_sub(f32x4_mul(c4, d64), d42);
        let q2 = f32x4_sub(f32x4_mul(c4, d53), d31);
        let o2 = f32x4_add(q2, q2);

        let e3 = f32x4_sub(d64, f32x4_mul(c4, d42));
        let o3 = f32x4_mul(c05, f32x4_sub(d53, f32x4_mul(c4, d31)));

        [
            t0,
            f32x4_add(e1, o1),
            f32x4_sub(e1, o1),
            f32x4_add(e2, o2),
            f32x4_sub(e2, o2),
            f32x4_add(e3, o3),
            f32x4_sub(e3, o3),
            t7,
        ]
    }

    // 3-constant power-of-2 factorized A^T for F(6, 3).
    #[inline(always)]
    unsafe fn at8(m: [v128; 8]) -> [v128; 6] {
        let c025 = f32x4_splat(0.25);
        let c05 = f32x4_splat(0.5);
        let c4 = f32x4_splat(4.0);

        let s1 = f32x4_add(m[1], m[2]);
        let d1 = f32x4_sub(m[1], m[2]);
        let s2 = f32x4_add(m[3], m[4]);
        let d2 = f32x4_sub(m[3], m[4]);
        let s3 = f32x4_add(m[5], m[6]);
        let d3 = f32x4_sub(m[5], m[6]);

        let s2_h = f32x4_mul(c05, s2);
        let s2_2 = f32x4_add(s2, s2);
        let d3_h = f32x4_mul(c05, d3);
        let d3_2 = f32x4_add(d3, d3);

        [
            f32x4_add(
                f32x4_add(m[0], s1),
                f32x4_add(f32x4_mul(c025, s2_h), f32x4_mul(c4, s3)),
            ),
            f32x4_add(d1, f32x4_add(f32x4_mul(c025, d2), d3_2)),
            f32x4_add(f32x4_add(s1, s3), s2_h),
            f32x4_add(f32x4_add(d1, d2), d3_h),
            f32x4_add(s1, f32x4_add(s2_2, f32x4_mul(c025, s3))),
            f32x4_add(
                f32x4_add(m[7], d1),
                f32x4_add(f32x4_mul(c4, d2), f32x4_mul(c025, d3_h)),
            ),
        ]
    }

    #[inline(never)]
    unsafe fn gemm4_b4(np: usize, v_ptr: *const v128, m_ptr: *mut v128, u_cg: *const v128) {
        let m0 = m_ptr;
        let m1 = m_ptr.add(4 * np);
        let m2 = m_ptr.add(8 * np);
        let m3 = m_ptr.add(12 * np);
        for p in 0..np {
            let vb = v_ptr.add(p * CHANNELS * 4);
            let ub = u_cg.add(p * CHANNELS);
            let w = *ub;
            let (x0, x1, x2, x3) = (*vb, *vb.add(1), *vb.add(2), *vb.add(3));
            let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
            let (mut c00, mut c01, mut c02, mut c03) = (
                f32x4_mul(x0, w0),
                f32x4_mul(x1, w0),
                f32x4_mul(x2, w0),
                f32x4_mul(x3, w0),
            );
            let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
            let (mut c10, mut c11, mut c12, mut c13) = (
                f32x4_mul(x0, w1),
                f32x4_mul(x1, w1),
                f32x4_mul(x2, w1),
                f32x4_mul(x3, w1),
            );
            let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
            let (mut c20, mut c21, mut c22, mut c23) = (
                f32x4_mul(x0, w2),
                f32x4_mul(x1, w2),
                f32x4_mul(x2, w2),
                f32x4_mul(x3, w2),
            );
            let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
            let (mut c30, mut c31, mut c32, mut c33) = (
                f32x4_mul(x0, w3),
                f32x4_mul(x1, w3),
                f32x4_mul(x2, w3),
                f32x4_mul(x3, w3),
            );
            for ci in 1..CHANNELS {
                let vx = vb.add(ci * 4);
                let (x0, x1, x2, x3) = (*vx, *vx.add(1), *vx.add(2), *vx.add(3));
                let w = *ub.add(ci);
                let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                c03 = f32x4_add(c03, f32x4_mul(x3, w0));
                let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                c13 = f32x4_add(c13, f32x4_mul(x3, w1));
                let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                c23 = f32x4_add(c23, f32x4_mul(x3, w2));
                let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                c32 = f32x4_add(c32, f32x4_mul(x2, w3));
                c33 = f32x4_add(c33, f32x4_mul(x3, w3));
            }
            *m0.add(p) = c00;
            *m0.add(np + p) = c01;
            *m0.add(2 * np + p) = c02;
            *m0.add(3 * np + p) = c03;
            *m1.add(p) = c10;
            *m1.add(np + p) = c11;
            *m1.add(2 * np + p) = c12;
            *m1.add(3 * np + p) = c13;
            *m2.add(p) = c20;
            *m2.add(np + p) = c21;
            *m2.add(2 * np + p) = c22;
            *m2.add(3 * np + p) = c23;
            *m3.add(p) = c30;
            *m3.add(np + p) = c31;
            *m3.add(2 * np + p) = c32;
            *m3.add(3 * np + p) = c33;
        }
    }

    #[inline(never)]
    unsafe fn gemm5_b4(
        np: usize,
        v_ptr: *const v128,
        m_ptr: *mut v128,
        u_cg2: *const v128,
        u_c12: *const v128,
    ) {
        let m0 = m_ptr;
        let m1 = m_ptr.add(4 * np);
        let m2 = m_ptr.add(8 * np);
        let m3 = m_ptr.add(12 * np);
        let m4 = m_ptr.add(16 * np);
        for p in 0..np {
            let vb = v_ptr.add(p * CHANNELS * 4);
            let ub = u_cg2.add(p * CHANNELS);
            let u12 = u_c12.add(p * 4);
            let w = *ub;
            let mut wc12 = *u12;
            let (x0, x1, x2, x3) = (*vb, *vb.add(1), *vb.add(2), *vb.add(3));
            let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
            let (mut c00, mut c01, mut c02, mut c03) = (
                f32x4_mul(x0, w0),
                f32x4_mul(x1, w0),
                f32x4_mul(x2, w0),
                f32x4_mul(x3, w0),
            );
            let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
            let (mut c10, mut c11, mut c12, mut c13) = (
                f32x4_mul(x0, w1),
                f32x4_mul(x1, w1),
                f32x4_mul(x2, w1),
                f32x4_mul(x3, w1),
            );
            let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
            let (mut c20, mut c21, mut c22, mut c23) = (
                f32x4_mul(x0, w2),
                f32x4_mul(x1, w2),
                f32x4_mul(x2, w2),
                f32x4_mul(x3, w2),
            );
            let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
            let (mut c30, mut c31, mut c32, mut c33) = (
                f32x4_mul(x0, w3),
                f32x4_mul(x1, w3),
                f32x4_mul(x2, w3),
                f32x4_mul(x3, w3),
            );
            let w4 = i32x4_shuffle::<0, 0, 0, 0>(wc12, wc12);
            let (mut c40, mut c41, mut c42, mut c43) = (
                f32x4_mul(x0, w4),
                f32x4_mul(x1, w4),
                f32x4_mul(x2, w4),
                f32x4_mul(x3, w4),
            );

            macro_rules! s5_4 {
                ($ci:expr, $lane:expr) => {{
                    let vx = vb.add($ci * 4);
                    let (x0, x1, x2, x3) = (*vx, *vx.add(1), *vx.add(2), *vx.add(3));
                    let w = *ub.add($ci);
                    let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                    c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                    c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                    c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                    c03 = f32x4_add(c03, f32x4_mul(x3, w0));
                    let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                    c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                    c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                    c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                    c13 = f32x4_add(c13, f32x4_mul(x3, w1));
                    let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                    c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                    c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                    c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                    c23 = f32x4_add(c23, f32x4_mul(x3, w2));
                    let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                    c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                    c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                    c32 = f32x4_add(c32, f32x4_mul(x2, w3));
                    c33 = f32x4_add(c33, f32x4_mul(x3, w3));
                    let w4 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(wc12, wc12);
                    c40 = f32x4_add(c40, f32x4_mul(x0, w4));
                    c41 = f32x4_add(c41, f32x4_mul(x1, w4));
                    c42 = f32x4_add(c42, f32x4_mul(x2, w4));
                    c43 = f32x4_add(c43, f32x4_mul(x3, w4));
                }};
            }
            s5_4!(1, 1);
            s5_4!(2, 2);
            s5_4!(3, 3);
            wc12 = *u12.add(1);
            s5_4!(4, 0);
            s5_4!(5, 1);
            s5_4!(6, 2);
            s5_4!(7, 3);
            wc12 = *u12.add(2);
            s5_4!(8, 0);
            s5_4!(9, 1);
            s5_4!(10, 2);
            s5_4!(11, 3);
            wc12 = *u12.add(3);
            s5_4!(12, 0);

            *m0.add(p) = c00;
            *m0.add(np + p) = c01;
            *m0.add(2 * np + p) = c02;
            *m0.add(3 * np + p) = c03;
            *m1.add(p) = c10;
            *m1.add(np + p) = c11;
            *m1.add(2 * np + p) = c12;
            *m1.add(3 * np + p) = c13;
            *m2.add(p) = c20;
            *m2.add(np + p) = c21;
            *m2.add(2 * np + p) = c22;
            *m2.add(3 * np + p) = c23;
            *m3.add(p) = c30;
            *m3.add(np + p) = c31;
            *m3.add(2 * np + p) = c32;
            *m3.add(3 * np + p) = c33;
            *m4.add(p) = c40;
            *m4.add(np + p) = c41;
            *m4.add(2 * np + p) = c42;
            *m4.add(3 * np + p) = c43;
        }
    }

    #[inline(never)]
    unsafe fn gemm4_b3(np: usize, v_ptr: *const v128, m_ptr: *mut v128, u_cg: *const v128) {
        let m0 = m_ptr;
        let m1 = m_ptr.add(3 * np);
        let m2 = m_ptr.add(6 * np);
        let m3 = m_ptr.add(9 * np);
        for p in 0..np {
            let vb = v_ptr.add(p * CHANNELS * 3);
            let ub = u_cg.add(p * CHANNELS);
            let w = *ub;
            let (x0, x1, x2) = (*vb, *vb.add(1), *vb.add(2));
            let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
            let (mut c00, mut c01, mut c02) =
                (f32x4_mul(x0, w0), f32x4_mul(x1, w0), f32x4_mul(x2, w0));
            let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
            let (mut c10, mut c11, mut c12) =
                (f32x4_mul(x0, w1), f32x4_mul(x1, w1), f32x4_mul(x2, w1));
            let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
            let (mut c20, mut c21, mut c22) =
                (f32x4_mul(x0, w2), f32x4_mul(x1, w2), f32x4_mul(x2, w2));
            let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
            let (mut c30, mut c31, mut c32) =
                (f32x4_mul(x0, w3), f32x4_mul(x1, w3), f32x4_mul(x2, w3));
            for ci in 1..CHANNELS {
                let vx = vb.add(ci * 3);
                let (x0, x1, x2) = (*vx, *vx.add(1), *vx.add(2));
                let w = *ub.add(ci);
                let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                c32 = f32x4_add(c32, f32x4_mul(x2, w3));
            }
            *m0.add(p) = c00;
            *m0.add(np + p) = c01;
            *m0.add(2 * np + p) = c02;
            *m1.add(p) = c10;
            *m1.add(np + p) = c11;
            *m1.add(2 * np + p) = c12;
            *m2.add(p) = c20;
            *m2.add(np + p) = c21;
            *m2.add(2 * np + p) = c22;
            *m3.add(p) = c30;
            *m3.add(np + p) = c31;
            *m3.add(2 * np + p) = c32;
        }
    }

    #[inline(never)]
    unsafe fn gemm5_b3(
        np: usize,
        v_ptr: *const v128,
        m_ptr: *mut v128,
        u_cg2: *const v128,
        u_c12: *const v128,
    ) {
        let m0 = m_ptr;
        let m1 = m_ptr.add(3 * np);
        let m2 = m_ptr.add(6 * np);
        let m3 = m_ptr.add(9 * np);
        let m4 = m_ptr.add(12 * np);
        for p in 0..np {
            let vb = v_ptr.add(p * CHANNELS * 3);
            let ub = u_cg2.add(p * CHANNELS);
            let u12 = u_c12.add(p * 4);
            let w = *ub;
            let mut wc12 = *u12;
            let (x0, x1, x2) = (*vb, *vb.add(1), *vb.add(2));
            let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
            let (mut c00, mut c01, mut c02) =
                (f32x4_mul(x0, w0), f32x4_mul(x1, w0), f32x4_mul(x2, w0));
            let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
            let (mut c10, mut c11, mut c12) =
                (f32x4_mul(x0, w1), f32x4_mul(x1, w1), f32x4_mul(x2, w1));
            let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
            let (mut c20, mut c21, mut c22) =
                (f32x4_mul(x0, w2), f32x4_mul(x1, w2), f32x4_mul(x2, w2));
            let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
            let (mut c30, mut c31, mut c32) =
                (f32x4_mul(x0, w3), f32x4_mul(x1, w3), f32x4_mul(x2, w3));
            let w4 = i32x4_shuffle::<0, 0, 0, 0>(wc12, wc12);
            let (mut c40, mut c41, mut c42) =
                (f32x4_mul(x0, w4), f32x4_mul(x1, w4), f32x4_mul(x2, w4));

            macro_rules! s5_3 {
                ($ci:expr, $lane:expr) => {{
                    let vx = vb.add($ci * 3);
                    let (x0, x1, x2) = (*vx, *vx.add(1), *vx.add(2));
                    let w = *ub.add($ci);
                    let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                    c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                    c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                    c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                    let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                    c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                    c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                    c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                    let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                    c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                    c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                    c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                    let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                    c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                    c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                    c32 = f32x4_add(c32, f32x4_mul(x2, w3));
                    let w4 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(wc12, wc12);
                    c40 = f32x4_add(c40, f32x4_mul(x0, w4));
                    c41 = f32x4_add(c41, f32x4_mul(x1, w4));
                    c42 = f32x4_add(c42, f32x4_mul(x2, w4));
                }};
            }
            s5_3!(1, 1);
            s5_3!(2, 2);
            s5_3!(3, 3);
            wc12 = *u12.add(1);
            s5_3!(4, 0);
            s5_3!(5, 1);
            s5_3!(6, 2);
            s5_3!(7, 3);
            wc12 = *u12.add(2);
            s5_3!(8, 0);
            s5_3!(9, 1);
            s5_3!(10, 2);
            s5_3!(11, 3);
            wc12 = *u12.add(3);
            s5_3!(12, 0);

            *m0.add(p) = c00;
            *m0.add(np + p) = c01;
            *m0.add(2 * np + p) = c02;
            *m1.add(p) = c10;
            *m1.add(np + p) = c11;
            *m1.add(2 * np + p) = c12;
            *m2.add(p) = c20;
            *m2.add(np + p) = c21;
            *m2.add(2 * np + p) = c22;
            *m3.add(p) = c30;
            *m3.add(np + p) = c31;
            *m3.add(2 * np + p) = c32;
            *m4.add(p) = c40;
            *m4.add(np + p) = c41;
            *m4.add(2 * np + p) = c42;
        }
    }

    #[inline(never)]
    unsafe fn out_xform_6x6<const STRIDE: usize, const PLANE: usize>(
        b: usize,
        m_ptr: *const v128,
        dp: *mut v128,
        bias: &[v128; CHANNELS],
        co0: usize,
        n_co: usize,
        f0: usize,
        t0: usize,
    ) {
        let zero = f32x4_splat(0.0);
        let mut tmp_u = MaybeUninit::<[[v128; 8]; 6]>::uninit();
        let tmp = tmp_u.as_mut_ptr() as *mut [v128; 8];
        for c_rel in 0..n_co {
            let co = co0 + c_rel;
            let bias_v = *bias.get_unchecked(co);
            let mc_base = m_ptr.add(c_rel * b * 64);
            let dc = dp.add(co * PLANE + (f0 + 1) * STRIDE + 1 + t0);
            for g in 0..b {
                let mc = mc_base.add(g * 64);
                for j in (0..8).step_by(2) {
                    let m0 = mc.add(j * 8);
                    let m1 = mc.add((j + 1) * 8);
                    let y0 = at8([
                        *m0,
                        *m0.add(1),
                        *m0.add(2),
                        *m0.add(3),
                        *m0.add(4),
                        *m0.add(5),
                        *m0.add(6),
                        *m0.add(7),
                    ]);
                    let y1 = at8([
                        *m1,
                        *m1.add(1),
                        *m1.add(2),
                        *m1.add(3),
                        *m1.add(4),
                        *m1.add(5),
                        *m1.add(6),
                        *m1.add(7),
                    ]);
                    for r in 0..6 {
                        (*tmp.add(r))[j] = y0[r];
                        (*tmp.add(r))[j + 1] = y1[r];
                    }
                }
                let off = g * 6;
                for r in (0..6).step_by(2) {
                    let y0 = at8(*tmp.add(r));
                    let y1 = at8(*tmp.add(r + 1));
                    let o0 = dc.add(r * STRIDE + off);
                    let o1 = dc.add((r + 1) * STRIDE + off);
                    for c in 0..6 {
                        *o0.add(c) = f32x4_pmax(zero, f32x4_add(y0[c], bias_v));
                        *o1.add(c) = f32x4_pmax(zero, f32x4_add(y1[c], bias_v));
                    }
                }
            }
        }
    }

    #[inline(never)]
    unsafe fn out_xform_2x6(
        b: usize,
        m_ptr: *const v128,
        dp: *mut v128,
        bias: &[v128; CHANNELS],
        co0: usize,
        n_co: usize,
        t0: usize,
    ) {
        let zero = f32x4_splat(0.0);
        let mut t0r_u = MaybeUninit::<[v128; 8]>::uninit();
        let mut t1r_u = MaybeUninit::<[v128; 8]>::uninit();
        let t0r = t0r_u.as_mut_ptr() as *mut v128;
        let t1r = t1r_u.as_mut_ptr() as *mut v128;
        for c_rel in 0..n_co {
            let co = co0 + c_rel;
            let bias_v = *bias.get_unchecked(co);
            let mc_base = m_ptr.add(c_rel * b * 32);
            let dc = dp.add(co * FULL_PLANE + 25 * FULL_STRIDE + 1 + t0);
            for g in 0..b {
                let mc = mc_base.add(g * 32);
                for j in 0..8 {
                    let mj = mc.add(j * 4);
                    let (m0, m1, m2, m3) = (*mj, *mj.add(1), *mj.add(2), *mj.add(3));
                    *t0r.add(j) = f32x4_add(m0, f32x4_add(m1, m2));
                    *t1r.add(j) = f32x4_sub(f32x4_sub(m1, m2), m3);
                }
                let off = g * 6;
                let y0 = at8(*(t0r as *const [v128; 8]));
                let y1 = at8(*(t1r as *const [v128; 8]));
                let o0 = dc.add(off);
                let o1 = dc.add(FULL_STRIDE + off);
                for c in 0..6 {
                    *o0.add(c) = f32x4_pmax(zero, f32x4_add(y0[c], bias_v));
                    *o1.add(c) = f32x4_pmax(zero, f32x4_add(y1[c], bias_v));
                }
            }
        }
    }

    #[inline(never)]
    unsafe fn out_xform_1x6(
        b: usize,
        m_ptr: *const v128,
        dp: *mut v128,
        bias: &[v128; CHANNELS],
        co0: usize,
        n_co: usize,
        t0: usize,
    ) {
        let zero = f32x4_splat(0.0);
        let mut tmp_u = MaybeUninit::<[v128; 8]>::uninit();
        let tmp = tmp_u.as_mut_ptr() as *mut v128;
        for c_rel in 0..n_co {
            let co = co0 + c_rel;
            let bias_v = *bias.get_unchecked(co);
            let mc_base = m_ptr.add(c_rel * b * 16);
            let dc = dp.add(co * HALF_PLANE + 13 * HALF_STRIDE + 1 + t0);
            for g in 0..b {
                let mc = mc_base.add(g * 16);
                for j in 0..8 {
                    let mj = mc.add(j * 2);
                    *tmp.add(j) = f32x4_add(*mj, *mj.add(1));
                }
                let y = at8(*(tmp as *const [v128; 8]));
                let out = dc.add(g * 6);
                for c in 0..6 {
                    *out.add(c) = f32x4_pmax(zero, f32x4_add(y[c], bias_v));
                }
            }
        }
    }

    #[inline(never)]
    unsafe fn in_xform_6x6<const STRIDE: usize, const PLANE: usize>(
        b: usize,
        bf: usize,
        t0: usize,
        sp: *const v128,
        vp: *mut v128,
        ph_in: *const [v128; 8],
        ph_out: *mut [v128; 8],
        cr: *mut [v128; 8],
    ) {
        let zero = f32x4_splat(0.0);
        let f0 = bf * 6;
        let step = CHANNELS * b;

        for ci in 0..CHANNELS {
            let c_ptr = sp.add(ci * PLANE + t0);
            let po0 = ph_out.add(ci * 4);
            let po1 = ph_out.add((CHANNELS + ci) * 4);

            let load_row = |rp: *const v128, dst: *mut [v128; 8]| {
                let mut c0 = *rp;
                let mut c1 = *rp.add(1);
                for g in 0..b {
                    let p = rp.add(g * 6);
                    let c6 = *p.add(6);
                    let c7 = *p.add(7);
                    *dst.add(g) =
                        bt8([c0, c1, *p.add(2), *p.add(3), *p.add(4), *p.add(5), c6, c7]);
                    c0 = c6;
                    c1 = c7;
                }
            };

            load_row(c_ptr.add((f0 + 2) * STRIDE), cr);
            load_row(c_ptr.add((f0 + 3) * STRIDE), cr.add(4));
            load_row(c_ptr.add((f0 + 4) * STRIDE), cr.add(8));
            load_row(c_ptr.add((f0 + 5) * STRIDE), cr.add(12));
            load_row(c_ptr.add((f0 + 6) * STRIDE), po0);
            load_row(c_ptr.add((f0 + 7) * STRIDE), po1);

            if bf == 0 {
                let mut r1_u = MaybeUninit::<[[v128; 8]; 4]>::uninit();
                let r1_ptr = r1_u.as_mut_ptr() as *mut [v128; 8];
                load_row(c_ptr.add(STRIDE), r1_ptr);
                for g in 0..b {
                    let r1 = &*r1_ptr.add(g);
                    let r2 = &*cr.add(g);
                    let r3 = &*cr.add(4 + g);
                    let r4 = &*cr.add(8 + g);
                    let r5 = &*cr.add(12 + g);
                    let r6 = &*po0.add(g);
                    let r7 = &*po1.add(g);
                    for j in (0..8).step_by(2) {
                        let res0 = bt8([zero, r1[j], r2[j], r3[j], r4[j], r5[j], r6[j], r7[j]]);
                        let res1 = bt8([
                            zero,
                            r1[j + 1],
                            r2[j + 1],
                            r3[j + 1],
                            r4[j + 1],
                            r5[j + 1],
                            r6[j + 1],
                            r7[j + 1],
                        ]);
                        let vb0 = vp.add((j * 8 * CHANNELS + ci) * b + g);
                        let vb1 = vp.add(((j + 1) * 8 * CHANNELS + ci) * b + g);
                        for i in 0..8 {
                            *vb0.add(i * step) = res0[i];
                            *vb1.add(i * step) = res1[i];
                        }
                    }
                }
            } else {
                let pi0 = ph_in.add(ci * 4);
                let pi1 = ph_in.add((CHANNELS + ci) * 4);
                for g in 0..b {
                    let r0 = &*pi0.add(g);
                    let r1 = &*pi1.add(g);
                    let r2 = &*cr.add(g);
                    let r3 = &*cr.add(4 + g);
                    let r4 = &*cr.add(8 + g);
                    let r5 = &*cr.add(12 + g);
                    let r6 = &*po0.add(g);
                    let r7 = &*po1.add(g);
                    for j in (0..8).step_by(2) {
                        let res0 = bt8([r0[j], r1[j], r2[j], r3[j], r4[j], r5[j], r6[j], r7[j]]);
                        let res1 = bt8([
                            r0[j + 1],
                            r1[j + 1],
                            r2[j + 1],
                            r3[j + 1],
                            r4[j + 1],
                            r5[j + 1],
                            r6[j + 1],
                            r7[j + 1],
                        ]);
                        let vb0 = vp.add((j * 8 * CHANNELS + ci) * b + g);
                        let vb1 = vp.add(((j + 1) * 8 * CHANNELS + ci) * b + g);
                        for i in 0..8 {
                            *vb0.add(i * step) = res0[i];
                            *vb1.add(i * step) = res1[i];
                        }
                    }
                }
            }
        }
    }

    struct Scratch {
        v_buf: Vec<v128>,
        m_buf: Vec<v128>,
        ph_a: Vec<[v128; 8]>,
        ph_b: Vec<[v128; 8]>,
        cur_rows: Vec<[v128; 8]>,
    }
    impl Scratch {
        fn new() -> Self {
            let z = f32x4_splat(0.0);
            Self {
                v_buf: vec![z; 64 * CHANNELS * 4],
                m_buf: vec![z; 5 * 64 * 4],
                ph_a: vec![[z; 8]; 2 * CHANNELS * 4],
                ph_b: vec![[z; 8]; 2 * CHANNELS * 4],
                cur_rows: vec![[z; 8]; 4 * 4],
            }
        }
    }

    impl Wino6Conv {
        #[inline(never)]
        fn apply_full(&self, src: &[v128], dst: &mut [v128], sc: &mut Scratch) {
            // SAFETY: src/dst have CHANNELS * FULL_PLANE elements; scratch buffers sized for B <= 4.
            unsafe {
                let sp = src.as_ptr();
                let dp = dst.as_mut_ptr();
                let vp = sc.v_buf.as_mut_ptr();
                let mp = sc.m_buf.as_mut_ptr();
                let pha = sc.ph_a.as_mut_ptr();
                let phb = sc.ph_b.as_mut_ptr();
                let cr = sc.cur_rows.as_mut_ptr();

                const BLKS: [(usize, usize); 6] =
                    [(4, 0), (4, 24), (4, 48), (3, 72), (3, 90), (3, 108)];
                for &(b, t0) in &BLKS {
                    for bf in 0..4 {
                        let (pi, po) = if bf & 1 == 0 {
                            (pha as *const _, phb)
                        } else {
                            (phb as *const _, pha)
                        };
                        in_xform_6x6::<FULL_STRIDE, FULL_PLANE>(b, bf, t0, sp, vp, pi, po, cr);
                        let f0 = bf * 6;
                        if b == 4 {
                            gemm4_b4(64, vp, mp, self.u66.cg0.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                4, mp, dp, &self.bias, 0, 4, f0, t0,
                            );
                            gemm4_b4(64, vp, mp, self.u66.cg1.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                4, mp, dp, &self.bias, 4, 4, f0, t0,
                            );
                            gemm5_b4(64, vp, mp, self.u66.cg2.as_ptr(), self.u66.c12.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                4, mp, dp, &self.bias, 8, 5, f0, t0,
                            );
                        } else {
                            gemm4_b3(64, vp, mp, self.u66.cg0.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                3, mp, dp, &self.bias, 0, 4, f0, t0,
                            );
                            gemm4_b3(64, vp, mp, self.u66.cg1.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                3, mp, dp, &self.bias, 4, 4, f0, t0,
                            );
                            gemm5_b3(64, vp, mp, self.u66.cg2.as_ptr(), self.u66.c12.as_ptr());
                            out_xform_6x6::<FULL_STRIDE, FULL_PLANE>(
                                3, mp, dp, &self.bias, 8, 5, f0, t0,
                            );
                        }
                    }
                    // Tail F(2x6) for rows f = 24, 25 (input rows 24, 25 cached in pha).
                    let step = CHANNELS * b;
                    for ci in 0..CHANNELS {
                        let rp = sp.add(ci * FULL_PLANE + 26 * FULL_STRIDE + t0);
                        let ph0 = pha.add(ci * 4);
                        let ph1 = pha.add((CHANNELS + ci) * 4);
                        let mut c0 = *rp;
                        let mut c1 = *rp.add(1);
                        for g in 0..b {
                            let p = rp.add(g * 6);
                            let c6 = *p.add(6);
                            let c7 = *p.add(7);
                            let r2 = bt8([
                                c0,
                                c1,
                                *p.add(2),
                                *p.add(3),
                                *p.add(4),
                                *p.add(5),
                                c6,
                                c7,
                            ]);
                            c0 = c6;
                            c1 = c7;
                            let r0 = &*ph0.add(g);
                            let r1 = &*ph1.add(g);
                            for j in 0..8 {
                                let vb = vp.add((j * 4 * CHANNELS + ci) * b + g);
                                *vb = f32x4_sub(r0[j], r2[j]);
                                *vb.add(step) = f32x4_add(r1[j], r2[j]);
                                *vb.add(2 * step) = f32x4_sub(r2[j], r1[j]);
                                *vb.add(3 * step) = r1[j];
                            }
                        }
                    }
                    if b == 4 {
                        gemm4_b4(32, vp, mp, self.u_tail.cg0.as_ptr());
                        out_xform_2x6(4, mp, dp, &self.bias, 0, 4, t0);
                        gemm4_b4(32, vp, mp, self.u_tail.cg1.as_ptr());
                        out_xform_2x6(4, mp, dp, &self.bias, 4, 4, t0);
                        gemm5_b4(32, vp, mp, self.u_tail.cg2.as_ptr(), self.u_tail.c12.as_ptr());
                        out_xform_2x6(4, mp, dp, &self.bias, 8, 5, t0);
                    } else {
                        gemm4_b3(32, vp, mp, self.u_tail.cg0.as_ptr());
                        out_xform_2x6(3, mp, dp, &self.bias, 0, 4, t0);
                        gemm4_b3(32, vp, mp, self.u_tail.cg1.as_ptr());
                        out_xform_2x6(3, mp, dp, &self.bias, 4, 4, t0);
                        gemm5_b3(32, vp, mp, self.u_tail.cg2.as_ptr(), self.u_tail.c12.as_ptr());
                        out_xform_2x6(3, mp, dp, &self.bias, 8, 5, t0);
                    }
                }
                fix_halos::<FULL_Q, FULL_STRIDE, FULL_PLANE>(dst, CHANNELS, MELS, FRAMES);
            }
        }

        #[inline(never)]
        fn apply_half(&self, src: &[v128], dst: &mut [v128], sc: &mut Scratch) {
            let zero = f32x4_splat(0.0);
            // SAFETY: src/dst have CHANNELS * HALF_PLANE elements; scratch buffers sized for B <= 4.
            unsafe {
                let sp = src.as_ptr();
                let dp = dst.as_mut_ptr();
                let vp = sc.v_buf.as_mut_ptr();
                let mp = sc.m_buf.as_mut_ptr();
                let pha = sc.ph_a.as_mut_ptr();
                let phb = sc.ph_b.as_mut_ptr();
                let cr = sc.cur_rows.as_mut_ptr();

                const BLKS: [(usize, usize); 3] = [(4, 0), (4, 24), (3, 48)];
                for &(b, t0) in &BLKS {
                    for bf in 0..2 {
                        let (pi, po) = if bf == 0 {
                            (pha as *const _, phb)
                        } else {
                            (phb as *const _, pha)
                        };
                        in_xform_6x6::<HALF_STRIDE, HALF_PLANE>(b, bf, t0, sp, vp, pi, po, cr);
                        let f0 = bf * 6;
                        if b == 4 {
                            gemm4_b4(64, vp, mp, self.u66.cg0.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                4, mp, dp, &self.bias, 0, 4, f0, t0,
                            );
                            gemm4_b4(64, vp, mp, self.u66.cg1.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                4, mp, dp, &self.bias, 4, 4, f0, t0,
                            );
                            gemm5_b4(64, vp, mp, self.u66.cg2.as_ptr(), self.u66.c12.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                4, mp, dp, &self.bias, 8, 5, f0, t0,
                            );
                        } else {
                            gemm4_b3(64, vp, mp, self.u66.cg0.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                3, mp, dp, &self.bias, 0, 4, f0, t0,
                            );
                            gemm4_b3(64, vp, mp, self.u66.cg1.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                3, mp, dp, &self.bias, 4, 4, f0, t0,
                            );
                            gemm5_b3(64, vp, mp, self.u66.cg2.as_ptr(), self.u66.c12.as_ptr());
                            out_xform_6x6::<HALF_STRIDE, HALF_PLANE>(
                                3, mp, dp, &self.bias, 8, 5, f0, t0,
                            );
                        }
                    }
                    // Tail F(1x6) for row f = 12 (input rows 12, 13 already cached in pha).
                    let step = CHANNELS * b;
                    for ci in 0..CHANNELS {
                        let ph0 = pha.add(ci * 4);
                        let ph1 = pha.add((CHANNELS + ci) * 4);
                        for g in 0..b {
                            let r0 = &*ph0.add(g);
                            let r1 = &*ph1.add(g);
                            for j in 0..8 {
                                let vb = vp.add((j * 2 * CHANNELS + ci) * b + g);
                                *vb = r0[j];
                                *vb.add(step) = r1[j];
                            }
                        }
                    }
                    if b == 4 {
                        gemm4_b4(16, vp, mp, self.u_tail.cg0.as_ptr());
                        out_xform_1x6(4, mp, dp, &self.bias, 0, 4, t0);
                        gemm4_b4(16, vp, mp, self.u_tail.cg1.as_ptr());
                        out_xform_1x6(4, mp, dp, &self.bias, 4, 4, t0);
                        gemm5_b4(16, vp, mp, self.u_tail.cg2.as_ptr(), self.u_tail.c12.as_ptr());
                        out_xform_1x6(4, mp, dp, &self.bias, 8, 5, t0);
                    } else {
                        gemm4_b3(16, vp, mp, self.u_tail.cg0.as_ptr());
                        out_xform_1x6(3, mp, dp, &self.bias, 0, 4, t0);
                        gemm4_b3(16, vp, mp, self.u_tail.cg1.as_ptr());
                        out_xform_1x6(3, mp, dp, &self.bias, 4, 4, t0);
                        gemm5_b3(16, vp, mp, self.u_tail.cg2.as_ptr(), self.u_tail.c12.as_ptr());
                        out_xform_1x6(3, mp, dp, &self.bias, 8, 5, t0);
                    }
                }
                for c in 0..CHANNELS {
                    let cb = dp.add(c * HALF_PLANE);
                    for f in 1..=CHANNELS {
                        let row = cb.add(f * HALF_STRIDE);
                        *row.add(65) = zero;
                        *row.add(66) = zero;
                    }
                }
                fix_halos::<HALF_Q, HALF_STRIDE, HALF_PLANE>(dst, CHANNELS, CHANNELS, ROWS);
            }
        }
    }

    #[inline(never)]
    fn max_pool_qi(src: &[v128], dst: &mut [v128]) {
        // SAFETY: src has CHANNELS * FULL_PLANE, dst has CHANNELS * HALF_PLANE elements.
        unsafe {
            let sp = src.as_ptr();
            let dp = dst.as_mut_ptr();
            for c in 0..CHANNELS {
                let sc = sp.add(c * FULL_PLANE);
                let dc = dp.add(c * HALF_PLANE);
                for f in 0..CHANNELS {
                    let r0 = sc.add((2 * f) * FULL_STRIDE);
                    let r1 = sc.add((2 * f + 1) * FULL_STRIDE);
                    let r2 = sc.add((2 * f + 2) * FULL_STRIDE);
                    let out = dc.add((f + 1) * HALF_STRIDE + 1);
                    let (mut a0, mut b0, mut c0) = (*r0, *r1, *r2);
                    for t in 0..HALF_Q {
                        let t2 = 2 * t;
                        let (a1, a2) = (*r0.add(t2 + 1), *r0.add(t2 + 2));
                        let (b1, b2) = (*r1.add(t2 + 1), *r1.add(t2 + 2));
                        let (c1, c2) = (*r2.add(t2 + 1), *r2.add(t2 + 2));
                        *out.add(t) = f32x4_pmax(
                            f32x4_pmax(a0, f32x4_pmax(a1, a2)),
                            f32x4_pmax(
                                f32x4_pmax(b0, f32x4_pmax(b1, b2)),
                                f32x4_pmax(c0, f32x4_pmax(c1, c2)),
                            ),
                        );
                        a0 = a2;
                        b0 = b2;
                        c0 = c2;
                    }
                }
            }
            fix_halos::<HALF_Q, HALF_STRIDE, HALF_PLANE>(dst, CHANNELS, CHANNELS, ROWS);
        }
    }

    struct PackedAttn26 {
        lin_cg0: [v128; CHANNELS],
        lin_cg1: [v128; CHANNELS],
        lin_cg2: [v128; CHANNELS],
        lin_c12: [v128; 4],
        sof_cg0: [v128; CHANNELS],
        sof_cg1: [v128; CHANNELS],
        sof_cg2: [v128; CHANNELS],
        sof_c12: [v128; 4],
        bias_lin: [v128; CHANNELS],
        bias_sof: [v128; CHANNELS],
    }
    impl PackedAttn26 {
        fn load(w: &mut Weights) -> Self {
            let lw = w.take(CHANNELS * CHANNELS);
            let lb = w.take(CHANNELS);
            let sw = w.take(CHANNELS * CHANNELS);
            let sb = w.take(CHANNELS);
            let z = f32x4_splat(0.0);
            let pack = |raw: &[f32]| {
                let (mut g0, mut g1, mut g2, mut c12) = ([z; 13], [z; 13], [z; 13], [z; 4]);
                for ci in 0..CHANNELS {
                    g0[ci] = f32x4(
                        raw[ci],
                        raw[13 + ci],
                        raw[2 * 13 + ci],
                        raw[3 * 13 + ci],
                    );
                    g1[ci] = f32x4(
                        raw[4 * 13 + ci],
                        raw[5 * 13 + ci],
                        raw[6 * 13 + ci],
                        raw[7 * 13 + ci],
                    );
                    g2[ci] = f32x4(
                        raw[8 * 13 + ci],
                        raw[9 * 13 + ci],
                        raw[10 * 13 + ci],
                        raw[11 * 13 + ci],
                    );
                }
                for ch in 0..4 {
                    let mut v = [0.0f32; 4];
                    for l in 0..4 {
                        let ci = ch * 4 + l;
                        if ci < CHANNELS {
                            v[l] = raw[12 * 13 + ci];
                        }
                    }
                    c12[ch] = f32x4(v[0], v[1], v[2], v[3]);
                }
                (g0, g1, g2, c12)
            };
            let (lin_cg0, lin_cg1, lin_cg2, lin_c12) = pack(&lw);
            let (sof_cg0, sof_cg1, sof_cg2, sof_c12) = pack(&sw);
            let mut bias_lin = [z; CHANNELS];
            let mut bias_sof = [z; CHANNELS];
            for i in 0..CHANNELS {
                bias_lin[i] = f32x4_splat(lb[i]);
                bias_sof[i] = f32x4_splat(sb[i]);
            }
            Self {
                lin_cg0,
                lin_cg1,
                lin_cg2,
                lin_c12,
                sof_cg0,
                sof_cg1,
                sof_cg2,
                sof_c12,
                bias_lin,
                bias_sof,
            }
        }
    }

    #[inline(never)]
    unsafe fn attn_gemm4(
        x_packed: *const v128,
        u: *const v128,
        bias: &[v128; CHANNELS],
        k0: usize,
        dst: *mut v128,
        track_pk: bool,
    ) -> [v128; 4] {
        let neg_inf = f32x4_splat(f32::NEG_INFINITY);
        let mut pks = [neg_inf; 4];
        let b0 = *bias.get_unchecked(k0);
        let b1 = *bias.get_unchecked(k0 + 1);
        let b2 = *bias.get_unchecked(k0 + 2);
        let b3 = *bias.get_unchecked(k0 + 3);
        for blk in 0..16 {
            let vb = x_packed.add(blk * CHANNELS * 4);
            let (mut c00, mut c01, mut c02, mut c03) = (b0, b0, b0, b0);
            let (mut c10, mut c11, mut c12, mut c13) = (b1, b1, b1, b1);
            let (mut c20, mut c21, mut c22, mut c23) = (b2, b2, b2, b2);
            let (mut c30, mut c31, mut c32, mut c33) = (b3, b3, b3, b3);
            for ci in 0..CHANNELS {
                let vx = vb.add(ci * 4);
                let (x0, x1, x2, x3) = (*vx, *vx.add(1), *vx.add(2), *vx.add(3));
                let w = *u.add(ci);
                let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                c03 = f32x4_add(c03, f32x4_mul(x3, w0));
                let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                c13 = f32x4_add(c13, f32x4_mul(x3, w1));
                let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                c23 = f32x4_add(c23, f32x4_mul(x3, w2));
                let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                c32 = f32x4_add(c32, f32x4_mul(x2, w3));
                c33 = f32x4_add(c33, f32x4_mul(x3, w3));
            }
            let tg = blk * 4;
            let d0 = dst.add(tg);
            *d0 = c00;
            *d0.add(1) = c01;
            *d0.add(2) = c02;
            *d0.add(3) = c03;
            let d1 = dst.add(64 + tg);
            *d1 = c10;
            *d1.add(1) = c11;
            *d1.add(2) = c12;
            *d1.add(3) = c13;
            let d2 = dst.add(128 + tg);
            *d2 = c20;
            *d2.add(1) = c21;
            *d2.add(2) = c22;
            *d2.add(3) = c23;
            let d3 = dst.add(192 + tg);
            *d3 = c30;
            *d3.add(1) = c31;
            *d3.add(2) = c32;
            *d3.add(3) = c33;
            if track_pk && blk < 15 {
                pks[0] = f32x4_pmax(pks[0], f32x4_pmax(f32x4_pmax(c00, c01), f32x4_pmax(c02, c03)));
                pks[1] = f32x4_pmax(pks[1], f32x4_pmax(f32x4_pmax(c10, c11), f32x4_pmax(c12, c13)));
                pks[2] = f32x4_pmax(pks[2], f32x4_pmax(f32x4_pmax(c20, c21), f32x4_pmax(c22, c23)));
                pks[3] = f32x4_pmax(pks[3], f32x4_pmax(f32x4_pmax(c30, c31), f32x4_pmax(c32, c33)));
            }
        }
        pks
    }

    #[inline(never)]
    unsafe fn attn_gemm5(
        x_packed: *const v128,
        u2: *const v128,
        u12: *const v128,
        bias: &[v128; CHANNELS],
        dst: *mut v128,
        track_pk: bool,
    ) -> [v128; 5] {
        let neg_inf = f32x4_splat(f32::NEG_INFINITY);
        let mut pks = [neg_inf; 5];
        let b0 = *bias.get_unchecked(8);
        let b1 = *bias.get_unchecked(9);
        let b2 = *bias.get_unchecked(10);
        let b3 = *bias.get_unchecked(11);
        let b4 = *bias.get_unchecked(12);
        for blk in 0..16 {
            let vb = x_packed.add(blk * CHANNELS * 4);
            let (mut c00, mut c01, mut c02, mut c03) = (b0, b0, b0, b0);
            let (mut c10, mut c11, mut c12, mut c13) = (b1, b1, b1, b1);
            let (mut c20, mut c21, mut c22, mut c23) = (b2, b2, b2, b2);
            let (mut c30, mut c31, mut c32, mut c33) = (b3, b3, b3, b3);
            let (mut c40, mut c41, mut c42, mut c43) = (b4, b4, b4, b4);
            let mut wc12 = *u12;
            macro_rules! a5 {
                ($ci:expr, $lane:expr) => {{
                    let vx = vb.add($ci * 4);
                    let (x0, x1, x2, x3) = (*vx, *vx.add(1), *vx.add(2), *vx.add(3));
                    let w = *u2.add($ci);
                    let w0 = i32x4_shuffle::<0, 0, 0, 0>(w, w);
                    c00 = f32x4_add(c00, f32x4_mul(x0, w0));
                    c01 = f32x4_add(c01, f32x4_mul(x1, w0));
                    c02 = f32x4_add(c02, f32x4_mul(x2, w0));
                    c03 = f32x4_add(c03, f32x4_mul(x3, w0));
                    let w1 = i32x4_shuffle::<1, 1, 1, 1>(w, w);
                    c10 = f32x4_add(c10, f32x4_mul(x0, w1));
                    c11 = f32x4_add(c11, f32x4_mul(x1, w1));
                    c12 = f32x4_add(c12, f32x4_mul(x2, w1));
                    c13 = f32x4_add(c13, f32x4_mul(x3, w1));
                    let w2 = i32x4_shuffle::<2, 2, 2, 2>(w, w);
                    c20 = f32x4_add(c20, f32x4_mul(x0, w2));
                    c21 = f32x4_add(c21, f32x4_mul(x1, w2));
                    c22 = f32x4_add(c22, f32x4_mul(x2, w2));
                    c23 = f32x4_add(c23, f32x4_mul(x3, w2));
                    let w3 = i32x4_shuffle::<3, 3, 3, 3>(w, w);
                    c30 = f32x4_add(c30, f32x4_mul(x0, w3));
                    c31 = f32x4_add(c31, f32x4_mul(x1, w3));
                    c32 = f32x4_add(c32, f32x4_mul(x2, w3));
                    c33 = f32x4_add(c33, f32x4_mul(x3, w3));
                    let w4 = i32x4_shuffle::<$lane, $lane, $lane, $lane>(wc12, wc12);
                    c40 = f32x4_add(c40, f32x4_mul(x0, w4));
                    c41 = f32x4_add(c41, f32x4_mul(x1, w4));
                    c42 = f32x4_add(c42, f32x4_mul(x2, w4));
                    c43 = f32x4_add(c43, f32x4_mul(x3, w4));
                }};
            }
            a5!(0, 0);
            a5!(1, 1);
            a5!(2, 2);
            a5!(3, 3);
            wc12 = *u12.add(1);
            a5!(4, 0);
            a5!(5, 1);
            a5!(6, 2);
            a5!(7, 3);
            wc12 = *u12.add(2);
            a5!(8, 0);
            a5!(9, 1);
            a5!(10, 2);
            a5!(11, 3);
            wc12 = *u12.add(3);
            a5!(12, 0);
            let tg = blk * 4;
            let d0 = dst.add(tg);
            *d0 = c00;
            *d0.add(1) = c01;
            *d0.add(2) = c02;
            *d0.add(3) = c03;
            let d1 = dst.add(64 + tg);
            *d1 = c10;
            *d1.add(1) = c11;
            *d1.add(2) = c12;
            *d1.add(3) = c13;
            let d2 = dst.add(128 + tg);
            *d2 = c20;
            *d2.add(1) = c21;
            *d2.add(2) = c22;
            *d2.add(3) = c23;
            let d3 = dst.add(192 + tg);
            *d3 = c30;
            *d3.add(1) = c31;
            *d3.add(2) = c32;
            *d3.add(3) = c33;
            let d4 = dst.add(256 + tg);
            *d4 = c40;
            *d4.add(1) = c41;
            *d4.add(2) = c42;
            *d4.add(3) = c43;
            if track_pk && blk < 15 {
                pks[0] = f32x4_pmax(pks[0], f32x4_pmax(f32x4_pmax(c00, c01), f32x4_pmax(c02, c03)));
                pks[1] = f32x4_pmax(pks[1], f32x4_pmax(f32x4_pmax(c10, c11), f32x4_pmax(c12, c13)));
                pks[2] = f32x4_pmax(pks[2], f32x4_pmax(f32x4_pmax(c20, c21), f32x4_pmax(c22, c23)));
                pks[3] = f32x4_pmax(pks[3], f32x4_pmax(f32x4_pmax(c30, c31), f32x4_pmax(c32, c33)));
                pks[4] = f32x4_pmax(pks[4], f32x4_pmax(f32x4_pmax(c40, c41), f32x4_pmax(c42, c43)));
            }
        }
        pks
    }

    #[inline(never)]
    unsafe fn softmax_reduce_one(s_row: *const v128, v_row: *const v128, pk0: v128) -> f32 {
        let zero = f32x4_splat(0.0);
        let mask012 = i32x4(-1, -1, -1, 0);
        let pk0 = f32x4_pmax(pk0, *s_row.add(60));
        let mut pk = f32x4_extract_lane::<0>(pk0)
            .max(f32x4_extract_lane::<1>(pk0))
            .max(f32x4_extract_lane::<2>(pk0))
            .max(f32x4_extract_lane::<3>(pk0));
        for t in 61..63 {
            let s = *s_row.add(t);
            pk = pk
                .max(f32x4_extract_lane::<0>(s))
                .max(f32x4_extract_lane::<1>(s))
                .max(f32x4_extract_lane::<2>(s));
        }
        let pk_v = f32x4_splat(pk);
        let (mut den0, mut den1, mut den2, mut den3) = (zero, zero, zero, zero);
        let (mut num0, mut num1, mut num2, mut num3) = (zero, zero, zero, zero);
        for t in (0..60).step_by(4) {
            let e0 = exp_neg_fast(f32x4_sub(*s_row.add(t), pk_v));
            let e1 = exp_neg_fast(f32x4_sub(*s_row.add(t + 1), pk_v));
            let e2 = exp_neg_fast(f32x4_sub(*s_row.add(t + 2), pk_v));
            let e3 = exp_neg_fast(f32x4_sub(*s_row.add(t + 3), pk_v));
            den0 = f32x4_add(den0, e0);
            den1 = f32x4_add(den1, e1);
            den2 = f32x4_add(den2, e2);
            den3 = f32x4_add(den3, e3);
            num0 = f32x4_add(num0, f32x4_mul(e0, *v_row.add(t)));
            num1 = f32x4_add(num1, f32x4_mul(e1, *v_row.add(t + 1)));
            num2 = f32x4_add(num2, f32x4_mul(e2, *v_row.add(t + 2)));
            num3 = f32x4_add(num3, f32x4_mul(e3, *v_row.add(t + 3)));
        }
        let e60 = exp_neg_fast(f32x4_sub(*s_row.add(60), pk_v));
        let e61 = v128_and(exp_neg_fast(f32x4_sub(*s_row.add(61), pk_v)), mask012);
        let e62 = v128_and(exp_neg_fast(f32x4_sub(*s_row.add(62), pk_v)), mask012);
        den0 = f32x4_add(den0, e60);
        num0 = f32x4_add(num0, f32x4_mul(e60, *v_row.add(60)));
        den1 = f32x4_add(den1, e61);
        num1 = f32x4_add(num1, f32x4_mul(e61, *v_row.add(61)));
        den2 = f32x4_add(den2, e62);
        num2 = f32x4_add(num2, f32x4_mul(e62, *v_row.add(62)));
        let den = f32x4_add(f32x4_add(den0, den1), f32x4_add(den2, den3));
        let num = f32x4_add(f32x4_add(num0, num1), f32x4_add(num2, num3));
        let den_s = (f32x4_extract_lane::<0>(den) + f32x4_extract_lane::<1>(den))
            + (f32x4_extract_lane::<2>(den) + f32x4_extract_lane::<3>(den));
        let num_s = (f32x4_extract_lane::<0>(num) + f32x4_extract_lane::<1>(num))
            + (f32x4_extract_lane::<2>(num) + f32x4_extract_lane::<3>(num));
        num_s / den_s
    }

    #[inline(never)]
    fn attention_qi(
        ha: &[v128],
        attn: &PackedAttn26,
        adv_w: &[f32],
        adv_b: &[f32],
        sc: &mut Scratch,
    ) -> [f32; 3] {
        // SAFETY: ha has CHANNELS * HALF_PLANE; sc.v_buf >= 16*13*4; sc.m_buf >= 10*64.
        unsafe {
            let hp = ha.as_ptr();
            let xp = sc.v_buf.as_mut_ptr();
            let vp = sc.m_buf.as_mut_ptr();
            let sp = sc.m_buf.as_mut_ptr().add(5 * 64);
            let mut features = [[0.0f32; 26]; CHANNELS];

            for f in 0..CHANNELS {
                let f_off = (f + 1) * HALF_STRIDE + 1;
                for ci in 0..CHANNELS {
                    let src_c = hp.add(ci * HALF_PLANE + f_off);
                    for blk in 0..16 {
                        let dst_b = xp.add((blk * CHANNELS + ci) * 4);
                        let src_b = src_c.add(blk * 4);
                        *dst_b = *src_b;
                        *dst_b.add(1) = *src_b.add(1);
                        *dst_b.add(2) = *src_b.add(2);
                        *dst_b.add(3) = *src_b.add(3);
                    }
                }
                attn_gemm4(xp, attn.lin_cg0.as_ptr(), &attn.bias_lin, 0, vp, false);
                let pks = attn_gemm4(xp, attn.sof_cg0.as_ptr(), &attn.bias_sof, 0, sp, true);
                for r in 0..4 {
                    features[r][f] = softmax_reduce_one(sp.add(r * 64), vp.add(r * 64), pks[r]);
                }

                attn_gemm4(xp, attn.lin_cg1.as_ptr(), &attn.bias_lin, 4, vp, false);
                let pks = attn_gemm4(xp, attn.sof_cg1.as_ptr(), &attn.bias_sof, 4, sp, true);
                for r in 0..4 {
                    features[4 + r][f] = softmax_reduce_one(sp.add(r * 64), vp.add(r * 64), pks[r]);
                }

                attn_gemm5(
                    xp,
                    attn.lin_cg2.as_ptr(),
                    attn.lin_c12.as_ptr(),
                    &attn.bias_lin,
                    vp,
                    false,
                );
                let pks = attn_gemm5(
                    xp,
                    attn.sof_cg2.as_ptr(),
                    attn.sof_c12.as_ptr(),
                    &attn.bias_sof,
                    sp,
                    true,
                );
                for r in 0..5 {
                    features[8 + r][f] = softmax_reduce_one(sp.add(r * 64), vp.add(r * 64), pks[r]);
                }
            }
            for i in 0..CHANNELS {
                for j in i..CHANNELS {
                    let mut s = 0.0f32;
                    for k in 0..CHANNELS {
                        s += features[i][k] * features[j][k];
                    }
                    features[i][CHANNELS + j] = s;
                    features[j][CHANNELS + i] = s;
                }
            }
            let flat: &[f32] = core::slice::from_raw_parts(features.as_ptr().cast(), 338);
            let mut res = [0.0f32; 3];
            for o in 0..3 {
                let mut s = adv_b[o];
                for i in 0..338 {
                    s += adv_w[o * 338 + i] * flat[i];
                }
                res[o] = s.clamp(0.0, 1.0);
            }
            res
        }
    }

    pub struct Model {
        frontend: SpectrogramFrontend,
        mel: SparseMel,
        conv0: Wino2Conv0,
        conv_full: [Wino6Conv; 2],
        conv_half: [Wino6Conv; 4],
        attn: PackedAttn26,
        adv_w: Vec<f32>,
        adv_b: Vec<f32>,
        signal: Vec<f32>,
        a: Vec<v128>,
        b: Vec<v128>,
        ha: Vec<v128>,
        hb: Vec<v128>,
        sc: Scratch,
    }

    impl Default for Model {
        fn default() -> Self {
            let mut w = Weights(WEIGHTS);
            let dft = w.take(2 * 33 * 64);
            let mel_dense = w.take(33 * MELS);
            let frontend = SpectrogramFrontend::from_dft(dft);
            let mel = SparseMel::from_dense(&mel_dense);
            let conv0 = Wino2Conv0::load(&mut w);
            let conv_full = [Wino6Conv::load(&mut w, true), Wino6Conv::load(&mut w, true)];
            let conv_half = [
                Wino6Conv::load(&mut w, false),
                Wino6Conv::load(&mut w, false),
                Wino6Conv::load(&mut w, false),
                Wino6Conv::load(&mut w, false),
            ];
            let attn = PackedAttn26::load(&mut w);
            let adv_w = w.take(3 * 338);
            let adv_b = w.take(3);
            assert!(w.0.is_empty());
            let zero = f32x4_splat(0.0);
            Self {
                frontend,
                mel,
                conv0,
                conv_full,
                conv_half,
                attn,
                adv_w,
                adv_b,
                signal: vec![0.0; SAMPLES + 256],
                a: vec![zero; CHANNELS * FULL_PLANE],
                b: vec![zero; CHANNELS * FULL_PLANE],
                ha: vec![zero; CHANNELS * HALF_PLANE],
                hb: vec![zero; CHANNELS * HALF_PLANE],
                sc: Scratch::new(),
            }
        }
    }

    impl Model {
        pub fn infer(&mut self, pcm: &[f32]) -> [f32; 3] {
            assert_eq!(pcm.len(), SAMPLES);
            self.frontend
                .logmel(pcm, &mut self.signal, &self.mel, &mut self.a);
            self.conv0.apply(&self.a, &mut self.b);
            self.conv_full[0].apply_full(&self.b, &mut self.a, &mut self.sc);
            self.conv_full[1].apply_full(&self.a, &mut self.b, &mut self.sc);
            max_pool_qi(&self.b, &mut self.ha);
            self.conv_half[0].apply_half(&self.ha, &mut self.hb, &mut self.sc);
            self.conv_half[1].apply_half(&self.hb, &mut self.ha, &mut self.sc);
            self.conv_half[2].apply_half(&self.ha, &mut self.hb, &mut self.sc);
            self.conv_half[3].apply_half(&self.hb, &mut self.ha, &mut self.sc);
            attention_qi(&self.ha, &self.attn, &self.adv_w, &self.adv_b, &mut self.sc)
        }
    }
}

// ============================================================================
// Portable scalar fallback (non-wasm32 hosts & cargo test)
// ============================================================================
#[cfg(not(target_arch = "wasm32"))]
mod scalar {
    use super::*;

    type Pixel = [f32; 16];
    type Map = Vec<Pixel>;

    struct Conv {
        kernels: Vec<Pixel>,
        bias: Pixel,
    }
    impl Conv {
        fn load(w: &mut Weights, inputs: usize) -> Self {
            let raw = w.take(CHANNELS * inputs * 9);
            let scale = w.take(CHANNELS);
            let mut bias = [0.; 16];
            bias[..CHANNELS].copy_from_slice(&w.take(CHANNELS));
            let mut kernels = vec![[0.; 16]; 9 * inputs];
            for (i, row) in kernels.iter_mut().enumerate() {
                for (out, value) in row[..CHANNELS].iter_mut().enumerate() {
                    *value = raw[(out * inputs + i % inputs) * 9 + i / inputs] * scale[out];
                }
            }
            Self { kernels, bias }
        }

        fn apply<const N: usize>(&self, src: &[Pixel], dst: &mut [Pixel], h: usize, w: usize) {
            let stride = w + 2;
            for t in 0..h {
                for f in 0..w {
                    let base = t * stride + f;
                    let mut sum = self.bias;
                    for (r, filters) in self.kernels.chunks_exact(3 * N).enumerate() {
                        let left = base + r * stride;
                        for (pixel, kernel) in
                            src[left..left + 3].iter().zip(filters.chunks_exact(N))
                        {
                            for (&x, weights) in pixel[..N].iter().zip(kernel) {
                                if N == 1 || x != 0. {
                                    for k in 0..CHANNELS {
                                        sum[k] += x * weights[k];
                                    }
                                }
                            }
                        }
                    }
                    let pixel = &mut dst[base + stride + 1];
                    for k in 0..CHANNELS {
                        pixel[k] = sum[k].max(0.);
                    }
                }
            }
        }
    }

    struct Linear {
        weight: Vec<f32>,
        bias: Vec<f32>,
    }
    impl Linear {
        fn load(w: &mut Weights, inputs: usize, outputs: usize) -> Self {
            Self {
                weight: w.take(inputs * outputs),
                bias: w.take(outputs),
            }
        }
        fn apply(&self, x: &[f32], y: &mut [f32]) {
            for ((dst, w), b) in y
                .iter_mut()
                .zip(self.weight.chunks_exact(x.len()))
                .zip(&self.bias)
            {
                *dst = dot(x, w) + b;
            }
        }
    }

    fn dot(a: &[f32], b: &[f32]) -> f32 {
        a.iter().zip(b).map(|(x, y)| x * y).sum()
    }

    fn zero_border(buf: &mut [Pixel], h: usize, w: usize) {
        let stride = w + 2;
        buf[..stride].fill([0.; 16]);
        buf[(h + 1) * stride..(h + 2) * stride].fill([0.; 16]);
        for t in 1..=h {
            buf[t * stride] = [0.; 16];
            buf[t * stride + w + 1] = [0.; 16];
        }
    }

    fn logmel(pcm: &[f32], signal: &mut [f32], dft: &[f32], mel: &[f32], dst: &mut [Pixel]) {
        let mean = pcm.iter().sum::<f32>() / SAMPLES as f32;
        for (out, x) in signal.iter_mut().zip(pcm) {
            *out = x - mean;
        }
        let norm = (dot(signal, signal) / SAMPLES as f32 + 1e-7).sqrt();
        for x in signal.iter_mut() {
            *x /= norm;
        }
        let (real, imag) = dft.split_at(33 * 64);
        for (t, frame) in signal.windows(64).step_by(32).enumerate() {
            let mut energies = [0.; MELS];
            for ((re, im), band) in real
                .chunks_exact(64)
                .zip(imag.chunks_exact(64))
                .zip(mel.chunks_exact(MELS))
            {
                let r = dot(re, frame);
                let i = dot(im, frame);
                let power = r * r + i * i;
                for j in 0..MELS {
                    energies[j] += power * band[j];
                }
            }
            for (j, e) in energies.into_iter().enumerate() {
                dst[(t + 1) * (MELS + 2) + j + 1][0] = 10. * e.max(1e-10).log10();
            }
        }
    }

    fn max_pool(src: &[Pixel], dst: &mut [Pixel]) {
        for t in 0..ROWS {
            for f in 0..CHANNELS {
                let mut mx = [0.0f32; 16];
                for r in 0..3 {
                    let left = (2 * t + r) * (MELS + 2) + 2 * f;
                    for input in &src[left..left + 3] {
                        for i in 0..CHANNELS {
                            mx[i] = mx[i].max(input[i]);
                        }
                    }
                }
                dst[(t + 1) * (CHANNELS + 2) + f + 1] = mx;
            }
        }
    }

    pub struct Model {
        dft: Vec<f32>,
        mel: Vec<f32>,
        conv: [Conv; 7],
        lin: Linear,
        sof: Linear,
        adv: Linear,
        signal: Vec<f32>,
        a: Map,
        b: Map,
        ha: Map,
        hb: Map,
    }

    impl Default for Model {
        fn default() -> Self {
            let mut w = Weights(WEIGHTS);
            let full_pixels = (MELS + 2) * (FRAMES + 2);
            let half_pixels = (CHANNELS + 2) * (ROWS + 2);
            let model = Self {
                dft: w.take(2 * 33 * 64),
                mel: w.take(33 * MELS),
                conv: std::array::from_fn(|i| {
                    Conv::load(&mut w, if i == 0 { 1 } else { CHANNELS })
                }),
                lin: Linear::load(&mut w, CHANNELS, CHANNELS),
                sof: Linear::load(&mut w, CHANNELS, CHANNELS),
                adv: Linear::load(&mut w, 338, 3),
                signal: vec![0.; SAMPLES],
                a: vec![[0.; 16]; full_pixels],
                b: vec![[0.; 16]; full_pixels],
                ha: vec![[0.; 16]; half_pixels],
                hb: vec![[0.; 16]; half_pixels],
            };
            assert!(w.0.is_empty());
            model
        }
    }

    impl Model {
        pub fn infer(&mut self, pcm: &[f32]) -> [f32; 3] {
            assert_eq!(pcm.len(), SAMPLES);
            zero_border(&mut self.a, FRAMES, MELS);
            logmel(pcm, &mut self.signal, &self.dft, &self.mel, &mut self.a);
            self.conv[0].apply::<1>(&self.a, &mut self.b, FRAMES, MELS);
            self.conv[1].apply::<CHANNELS>(&self.b, &mut self.a, FRAMES, MELS);
            self.conv[2].apply::<CHANNELS>(&self.a, &mut self.b, FRAMES, MELS);
            max_pool(&self.b, &mut self.ha);
            for pair in self.conv[3..].chunks_exact(2) {
                pair[0].apply::<CHANNELS>(&self.ha, &mut self.hb, ROWS, CHANNELS);
                pair[1].apply::<CHANNELS>(&self.hb, &mut self.ha, ROWS, CHANNELS);
            }
            let mut features = [[0.; 26]; CHANNELS];
            for f in 0..CHANNELS {
                let mut scores = [[0.; CHANNELS]; ROWS];
                let mut peak = [f32::NEG_INFINITY; CHANNELS];
                let mut denom = [0.; CHANNELS];
                for (t, score) in scores.iter_mut().enumerate() {
                    let offset = (t + 1) * (CHANNELS + 2) + f + 1;
                    let x = &self.ha[offset][..CHANNELS];
                    self.lin.apply(x, &mut self.hb[offset][..CHANNELS]);
                    self.sof.apply(x, score);
                    for k in 0..CHANNELS {
                        peak[k] = peak[k].max(score[k]);
                    }
                }
                for (t, score) in scores.iter().enumerate() {
                    let values = self.hb[(t + 1) * (CHANNELS + 2) + f + 1];
                    for k in 0..CHANNELS {
                        let exp = (score[k] - peak[k]).exp();
                        denom[k] += exp;
                        features[k][f] += exp * values[k];
                    }
                }
                for k in 0..CHANNELS {
                    features[k][f] /= denom[k];
                }
            }
            for i in 0..CHANNELS {
                for j in 0..CHANNELS {
                    features[i][CHANNELS + j] =
                        dot(&features[i][..CHANNELS], &features[j][..CHANNELS]);
                }
            }
            let mut result = [0.; 3];
            self.adv.apply(features.as_flattened(), &mut result);
            result.map(|v| v.clamp(0., 1.))
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use simd::Model;
#[cfg(not(target_arch = "wasm32"))]
pub use scalar::Model;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inference_matches_reference_and_reuses_buffers() {
        let mut model = Model::default();
        let synthetic = include_str!("../model/manifest.json").contains("synthetic-prosody");
        // model/reference.py uses the original, unfolded BatchNorm parameters
        // for the released checkpoint and the packed graph for the fallback.
        let cases = if synthetic {
            [
                (32, [0.96266854, 0.29634276, 0.52510005]),
                (73, [0.80650848, 0.44289359, 0.59145039]),
                (144, [0.58303332, 0.38835713, 0.67499709]),
            ]
        } else {
            [
                (32, [0.98780835, 0.8448178, 0.70790577]),
                (73, [0.10392463, 0.25707692, 0.19607115]),
                (144, [0.12204939, 0.19610685, 0.2952667]),
            ]
        };
        let mut first = None;
        for (period, expected) in cases.into_iter().chain([cases[0]]) {
            let pcm: Vec<_> = (0..SAMPLES).map(|t| (t % period) as f32 / 256.).collect();
            let adv = model.infer(&pcm);
            if period == 32 {
                assert_eq!(*first.get_or_insert(adv), adv);
            }
            for (score, reference) in adv.into_iter().zip(expected) {
                assert!((0.0..=1.0).contains(&score));
                assert!((score - reference).abs() < 1e-5, "{score} vs {reference}");
            }
        }
    }
}
