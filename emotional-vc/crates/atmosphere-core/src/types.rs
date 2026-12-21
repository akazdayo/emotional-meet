#[derive(Clone, Copy)]
pub struct Config {
    pub provisional_ms: f32,
    pub target_ms: f32,
    pub drift_ms: f32,
    pub kappa: f32,
    pub attack_ms: f32,
    pub release_ms: f32,
    pub slew: f32,
}
impl Default for Config {
    fn default() -> Self {
        Self {
            provisional_ms: 2500.,
            target_ms: 8000.,
            drift_ms: 120000.,
            kappa: 9.,
            attack_ms: 2500.,
            release_ms: 8000.,
            slew: 0.18,
        }
    }
}
#[derive(Default, Clone, Copy)]
pub struct Peer {
    pub speaking: bool,
    pub vad: f32,
    pub progress: f32,
    pub voiced_ms: f32,
    pub baseline_pitch: f32,
    pub valence: f32,
    pub arousal: f32,
    pub dominance: f32,
    pub raw_adv: [f32; 3],
    pub pitch: f32,
    pub flatness: f32,
    pub jitter: f32,
    pub breathiness: f32,
    pub forced_laugh: f32,
    pub energy: f32,
    pub sigh: f32,
    pub snicker: f32,
    pub laughter: f32,
    pub throat_clear: f32,
}
#[derive(Default, Clone, Copy)]
pub struct Output {
    pub valence: f32,
    pub arousal: f32,
    pub tension: f32,
    pub forced_harmony: f32,
    pub awkward_silence: f32,
    pub thermal_gap: f32,
    pub dominance_imbalance: f32,
    pub miasma: f32,
    pub mood: u32,
    pub confidence: f32,
    pub instant: [f32; 4],
}
