//! One update per room clock tick, independently of the number of streams.
use crate::types::*;

#[inline]
fn compress_cached(x: f32, k: f32, log1p_k: f32) -> f32 {
    let x = x.clamp(-1., 1.);
    if k == 0. {
        return x;
    }
    ((k * x.abs()).ln_1p() / log1p_k).copysign(x)
}

#[cfg(test)]
fn compress(x: f32, k: f32) -> f32 {
    compress_cached(x, k, k.ln_1p())
}

/// Attack and release coefficients are shared by every channel in a tick.
#[derive(Default, Clone, Copy)]
struct Filter {
    attack: f32,
    release: f32,
    limit: f32,
}

impl Filter {
    fn new(ms: f32, attack_ms: f32, release_ms: f32, slew: f32) -> Self {
        Self {
            attack: -(-ms / attack_ms).exp_m1(),
            release: -(-ms / release_ms).exp_m1(),
            limit: slew * ms * 0.001,
        }
    }

    #[inline]
    fn apply(&self, last: f32, target: f32) -> f32 {
        let coeff = if target > last {
            self.attack
        } else {
            self.release
        };
        last + (coeff * (target - last)).clamp(-self.limit, self.limit)
    }
}

#[derive(Default, Clone, Copy)]
struct Turn {
    talk_ms: f32,
    heat: f32,
    dominance: f32,
}

#[derive(Default)]
pub struct Room {
    turns: [Turn; 32],
    last: Output,
    silence_ms: f32,
    turn_weight: f32,
    stress_evidence: f32,
    recent_speech: f32,
    cached_dt: f32,
    cached_kappa: f32,
    cached_attack_ms: f32,
    cached_release_ms: f32,
    cached_slew: f32,
    log1p_k: f32,
    decay: f32,
    heat_decay: f32,
    speech_decay: f32,
    evidence_alpha: f32,
    filter: Filter,
}

impl Room {
    pub fn clear_slot(&mut self, i: usize) {
        self.turns[i] = Turn::default();
    }

    #[inline]
    fn sync_coeffs(&mut self, dt_ms: f32, config: &Config) {
        if dt_ms != self.cached_dt
            || config.attack_ms != self.cached_attack_ms
            || config.release_ms != self.cached_release_ms
            || config.slew != self.cached_slew
        {
            if dt_ms != self.cached_dt {
                self.decay = (-dt_ms / 20000.).exp();
                self.heat_decay = (-dt_ms / 4000.).exp();
                self.speech_decay = (-dt_ms / 8000.).exp();
                self.evidence_alpha = -(-dt_ms / 850.).exp_m1();
            }
            self.cached_dt = dt_ms;
            self.cached_attack_ms = config.attack_ms;
            self.cached_release_ms = config.release_ms;
            self.cached_slew = config.slew;
            self.filter = Filter::new(dt_ms, config.attack_ms, config.release_ms, config.slew);
        }
        if config.kappa != self.cached_kappa || (config.kappa != 0. && self.log1p_k == 0.) {
            self.cached_kappa = config.kappa;
            self.log1p_k = config.kappa.ln_1p();
        }
    }

    pub fn update(&mut self, peers: &[Option<Peer>], dt_ms: f32, config: &Config) -> Output {
        self.sync_coeffs(dt_ms, config);
        let n = peers.len().min(32);
        let mut count = 0.;
        let mut voiced_count = 0.;
        let mut active: f32 = 0.;
        let mut progress = 0.;
        let mut max_progress: f32 = 0.;
        let mut valence = 0.;
        let mut arousal = 0.;
        let mut stress: f32 = 0.;
        let mut forced: f32 = 0.;
        let mut sigh: f32 = 0.;
        let mut turn_weight: f32 = 0.;
        let mut total_talk = 0.;
        let mut longest: f32 = 0.;
        let mut max_dom: f32 = -1.;
        let mut min_dom: f32 = 1.;
        let decay = self.decay;
        let heat_decay = self.heat_decay;

        // Keep a short memory of earlier speakers so gap also works with
        // non-overlapping replies. The two hottest peers suffice to exclude self.
        let (mut hot, mut next, mut leader) = (0., 0., usize::MAX);
        for i in 0..n {
            let t = &mut self.turns[i];
            let Some(p) = peers[i] else {
                *t = Turn::default();
                continue;
            };
            count += 1.;
            if p.progress > 0. {
                voiced_count += 1.;
                progress += p.progress;
                max_progress = max_progress.max(p.progress);
            }
            let weight = p.progress * p.progress * (3. - 2. * p.progress);
            if p.progress == 0. {
                *t = Turn::default();
            }
            t.talk_ms *= decay;
            t.heat *= heat_decay;
            t.dominance *= heat_decay;
            sigh = sigh.max(p.sigh.max(p.breathiness));
            forced = forced.max(p.forced_laugh);
            if p.speaking {
                active += 1.;
                turn_weight = turn_weight.max(weight);
                t.talk_ms += dt_ms * weight;
                t.dominance = p.dominance;
                valence += p.valence;
                arousal += p.arousal;
                let drive = (p.energy * 2. - 1.).max(0.);
                let activation = p.arousal.max(0.);
                t.heat = t
                    .heat
                    .max((0.6 * drive + 0.4 * activation) * (1. - 0.5 * p.flatness));
                let cold = (-p.valence).max(0.);
                let strain = 0.34 * p.jitter
                    + 0.26 * drive
                    + 0.18 * activation
                    + 0.22 * cold
                    + 0.15 * p.breathiness;
                stress = stress.max(strain * (1. - 0.8 * p.throat_clear));
                forced = forced.max(p.snicker.max(p.laughter) * cold * (0.5 + 0.5 * p.flatness));
            }
            total_talk += t.talk_ms;
            longest = longest.max(t.talk_ms);
            if p.progress > 0. {
                max_dom = max_dom.max(t.dominance);
                min_dom = min_dom.min(t.dominance);
            }
            if t.heat > hot {
                next = hot;
                hot = t.heat;
                leader = i;
            } else {
                next = next.max(t.heat);
            }
        }
        if count == 0. {
            *self = Self::default();
            return Output::default();
        }
        progress = if voiced_count > 0. {
            progress / voiced_count
        } else {
            0.
        };
        let inv_active = 1. / active.max(1.);
        valence *= inv_active;
        arousal *= inv_active;
        let mut gap: f32 = 0.;
        if active > 0. && hot > 0. {
            for i in 0..n {
                if let Some(p) = peers[i].filter(|p| p.speaking) {
                    let other = if leader == i { next } else { hot };
                    let weight = p.progress * p.progress * (3. - 2. * p.progress);
                    gap = gap.max((other - self.turns[i].heat) * p.flatness * weight);
                }
            }
        }

        // Shrink a short first turn towards an equal share. Simultaneous
        // speech adds to each talk total, never to elapsed wall-clock time.
        let imbalance = if voiced_count > 1. {
            let excess = (longest * voiced_count - total_talk).max(0.)
                / ((voiced_count - 1.) * (total_talk + 8000.));
            0.7 * excess + 0.15 * (max_dom - min_dom).max(0.)
        } else {
            0.
        };
        if active > 0. {
            self.turn_weight = turn_weight;
            self.silence_ms = 0.;
            self.recent_speech = 1.;
        } else {
            self.silence_ms += dt_ms;
            self.recent_speech *= self.speech_decay;
        }
        let silence = self.turn_weight
            * ((self.silence_ms - 1200.) * (1. / 600.)).clamp(0., 1.)
            * ((4000. - self.silence_ms) * (1. / 1000.)).clamp(0., 1.);

        // Loudness alone cannot distinguish strain from a transient. Weight
        // current strain by corroborating recent evidence, with no held peak
        // after the cue ends. The perceptual filter below is independent.
        stress = stress.max(0.45 * sigh).min(1.);
        let evidence = (stress * 4.).min(1.);
        self.stress_evidence += (evidence - self.stress_evidence) * self.evidence_alpha;
        let tension = stress * (0.04 + 0.96 * self.stress_evidence);
        let miasma = 0.5 * tension
            + 0.16 * forced
            + 0.14 * silence
            + 0.08 * gap
            + 0.06 * imbalance
            + 0.2 * sigh * self.stress_evidence;
        let k = config.kappa;
        let log1p_k = self.log1p_k;
        let log = |x| compress_cached(x, k, log1p_k);
        let instant = [log(tension), log(forced), log(silence), log(miasma)];
        let f = self.filter;
        let s = self.last;
        let mut out = Output {
            valence: f.apply(s.valence, log(valence)),
            arousal: f.apply(s.arousal, log(arousal)),
            tension: f.apply(s.tension, instant[0]),
            forced_harmony: f.apply(s.forced_harmony, instant[1]),
            awkward_silence: f.apply(s.awkward_silence, instant[2]),
            thermal_gap: f.apply(s.thermal_gap, log(gap)),
            dominance_imbalance: f.apply(s.dominance_imbalance, log(imbalance)),
            miasma: f.apply(s.miasma, instant[3]),
            confidence: progress * (0.4 + 0.6 * self.recent_speech),
            instant,
            mood: 0,
        };
        out.mood = if max_progress < 0.5 {
            0
        } else if out.miasma > 0.58 {
            6
        } else if out.forced_harmony > 0.13 {
            5
        } else if out.awkward_silence > 0.075 && active == 0. {
            4
        } else if out.tension > 0.26 {
            3
        } else if out.valence > 0.12 && out.arousal > 0.05 {
            1
        } else {
            2
        };
        self.last = out;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn speaker() -> Peer {
        Peer {
            progress: 1.,
            speaking: true,
            energy: 0.5,
            ..Peer::default()
        }
    }

    fn run(room: &mut Room, ticks: usize, peers: &[Option<Peer>]) -> Output {
        for _ in 0..ticks {
            room.update(peers, 20., &Config::default());
        }
        room.last
    }

    #[test]
    fn compression_attack_release_and_slew() {
        assert!((compress(-1. / 9., 9.) + 2f32.log10()).abs() < 1e-6);
        assert_eq!(compress(2., 9.), 1.);
        assert_eq!(compress(-0.4, 0.), -0.4);
        let f = Filter::new(1000., 2500., 8000., 0.18);
        assert_eq!(f.apply(0., 1.), 0.18);
        assert!((f.apply(0., 0.1) - 0.1 * (1. - (-0.4f32).exp())).abs() < 1e-6);
        assert!((f.apply(1., 0.) - (-0.125f32).exp()).abs() < 1e-6);
    }

    #[test]
    fn no_silence_alert_before_turn_or_beyond_window() {
        let mut r = Room::default();
        let quiet = [Some(Peer {
            speaking: false,
            energy: 0.,
            ..speaker()
        })];
        assert_eq!(run(&mut r, 90, &quiet).instant[2], 0.);
        run(&mut r, 50, &[Some(speaker())]);
        assert_eq!(run(&mut r, 60, &quiet).instant[2], 0.);
        let pause = run(&mut r, 30, &quiet);
        assert!(pause.awkward_silence > 0.075);
        assert_eq!(pause.mood, 4);
        assert_eq!(run(&mut r, 110, &quiet).instant[2], 0.);
    }

    #[test]
    fn short_burst_and_persistent_strain() {
        let mut r = Room::default();
        let strained = [Some(Peer {
            valence: -1.,
            arousal: 1.,
            jitter: 1.,
            energy: 1.,
            ..speaker()
        })];
        let spike = run(&mut r, 10, &strained);
        assert!(spike.instant[0] > 0.45);
        assert!(spike.tension < 0.035 && spike.miasma < 0.035);
        let long = run(&mut r, 300, &strained);
        assert!(long.tension > 0.7 && long.miasma > 0.5);
        let recovery = run(&mut r, 50, &[Some(speaker())]);
        assert!(recovery.miasma < long.miasma && recovery.miasma > 0.85 * long.miasma);
    }

    #[test]
    fn equal_speakers_have_no_imbalance_and_share_one_clock() {
        let peer = Some(Peer {
            dominance: 0.8,
            arousal: 0.5,
            ..speaker()
        });
        let single = run(&mut Room::default(), 50, &[peer]);
        let group = run(&mut Room::default(), 50, &[peer; 8]);
        assert!(group.dominance_imbalance < 1e-6);
        assert_eq!(single.arousal, group.arousal);
        assert_eq!(single.tension, group.tension);
    }

    #[test]
    fn flat_reply_after_energetic_turn() {
        let mut r = Room::default();
        let quiet = Some(Peer {
            speaking: false,
            ..speaker()
        });
        let lead = Some(Peer {
            energy: 1.,
            arousal: 1.,
            ..speaker()
        });
        let reply = Some(Peer {
            flatness: 1.,
            valence: -0.8,
            snicker: 1.,
            ..speaker()
        });
        let proposal = run(&mut r, 100, &[lead, quiet]);
        assert!(proposal.dominance_imbalance > 0.);
        assert_eq!(proposal.thermal_gap, 0.);
        let response = run(&mut r, 50, &[quiet, reply]);
        assert!(response.thermal_gap > 0.1 && response.forced_harmony > 0.13);
        assert_eq!(response.mood, 5);
    }

    #[test]
    fn silent_peers_do_not_block_calibration_or_reset_mood() {
        let mut r = Room::default();
        let uncalibrated_silent = Some(Peer::default());
        assert_eq!(run(&mut r, 10, &[uncalibrated_silent; 4]).mood, 0);

        let active = Some(speaker());
        let out = run(
            &mut r,
            50,
            &[
                active,
                uncalibrated_silent,
                uncalibrated_silent,
                uncalibrated_silent,
            ],
        );
        assert_ne!(out.mood, 0);
        assert!(out.confidence > 0.9);
        assert_eq!(out.dominance_imbalance, 0.);

        // A second peer starting to calibrate later must not reset room mood to calibrating.
        let newcomer = Some(Peer {
            progress: 0.1,
            speaking: true,
            energy: 0.5,
            ..Peer::default()
        });
        let joined = run(
            &mut r,
            10,
            &[active, newcomer, uncalibrated_silent, uncalibrated_silent],
        );
        assert_ne!(joined.mood, 0);
    }
}
