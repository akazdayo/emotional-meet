// A small source/filter synth. Each vowel shapes the harmonics of a glottal
// source with three formant peaks (Hz). No audio assets or speech recordings.
const vowels = [
  [730, 1090, 2440], // ah
  [390, 1990, 2550], // ih
  [440, 870, 2250], // oh
  [530, 1840, 2480], // eh
  [290, 1250, 2100], // nasal hum
];
const phrase = [0, 3, 1, 2, 3, 0, 1, 3, 2, 0];
const tau = Math.PI * 2;
const peak = (distance, width) => 1 / (1 + (distance / width) ** 2);

export function createVoices() {
  const voices = [110, 168, 230].map((pitch) => ({
    pitch, phase: 0, hz: pitch, air: 0, noise: 0,
    levels: new Float32Array(24),
    slopes: new Float32Array(24),
  }));
  let seed = 12345;
  return (i, mode, frame, pcm) => {
    const v = voices[i];
    const proposal = mode === "proposal";
    const laugh = mode === "laugh";
    const strain = mode === "strain";
    const turn = frame % 90;
    const active = mode === "baseline" ||
      (mode === "steady" && Math.floor(frame / 90) % 3 === i && turn < 85) ||
      (proposal && i === 0 && frame < 125) ||
      (laugh && i === 1) || (strain && i === 2);
    if (!active) {
      pcm.fill(0);
      v.levels.fill(0);
      v.air = 0;
      v.hz = v.pitch;
      return { laughter: 0, snicker: 0, sigh: 0, throatClear: 0 };
    }

    const t = frame / 50;
    const syllable = t * (proposal ? 4 : 3.4) + i * 2 + 0.12 * Math.sin(7 * t);
    const stress = Math.sin(Math.PI * (syllable % 1)) ** 2;
    let vowel = phrase[Math.floor(syllable) % phrase.length];
    let hz = v.pitch * (1 + 0.06 * Math.sin(5 * t + i) + 0.028 * stress);
    let gain = [0.1, 0.12, 0.14][i] * (0.65 + 0.35 * stress);
    let air = 0.006;
    const chuckle = laugh && frame % 85 >= 55;
    const exhale = strain && frame % 115 >= 65;

    if (proposal) {
      hz *= 1.22 + 0.35 * t / 2.5 + 0.22 * stress;
      gain *= 2.25;
    } else if (laugh) {
      hz = v.pitch;
      gain = 0.078 + 0.012 * stress;
      if (chuckle) {
        const pulse = ((frame % 85 - 55) % 10) / 10;
        vowel = 4;
        hz *= 1.48 - 0.5 * pulse;
        gain = 0.013 + 0.23 * Math.sin(Math.PI * pulse) ** 2;
        air = 0.045;
      }
    } else if (strain) {
      hz = v.pitch * (1.28 + 0.105 * Math.sin(2 * frame));
      gain *= 1.75;
      if (exhale) {
        const decay = 1 - (frame % 115 - 65) / 50;
        vowel = 0;
        hz = v.pitch * (0.78 + 0.46 * decay);
        gain = 0.12 * decay ** 3;
        air = 0.17 * Math.sin(Math.PI * decay);
      }
    }

    // Fade the final frame before a scheduled gap to avoid a playback click.
    const fade = (proposal && frame === 124) || (mode === "steady" && turn === 84);
    const [f1, f2, f3] = vowels[vowel];
    for (let k = 0; k < v.levels.length; k++) {
      const f = hz * (k + 1);
      const amplitude = f > 7500 || fade ? 0 : gain * (
        0.85 / (k + 1) + 0.78 * peak(f - f1, 105) +
        0.38 * peak(f - f2, 125) + 0.18 * peak(f - f3, 150)
      );
      v.slopes[k] = (amplitude - v.levels[k]) / pcm.length;
    }
    const dh = (hz - v.hz) / pcm.length;
    const da = ((fade ? 0 : air) - v.air) / pcm.length;
    for (let j = 0; j < pcm.length; j++) {
      v.hz += dh;
      v.air += da;
      v.phase = (v.phase + v.hz / 16000) % 1;
      // sin((n+1)x) = 2 cos(x) sin(nx) - sin((n-1)x).
      const twiceCos = 2 * Math.cos(tau * v.phase);
      let prev = 0, harmonic = Math.sin(tau * v.phase), sample = 0;
      for (let k = 0; k < v.levels.length; k++) {
        v.levels[k] += v.slopes[k];
        sample += v.levels[k] * harmonic;
        const next = twiceCos * harmonic - prev;
        prev = harmonic;
        harmonic = next;
      }
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      v.noise = 0.48 * v.noise + 0.52 * (seed / 2 ** 31 - 1);
      pcm[j] = Math.tanh(sample + v.air * v.noise);
    }
    return {
      laughter: chuckle ? 0.97 : 0, snicker: chuckle ? 0.94 : 0,
      sigh: exhale ? 0.98 : 0, throatClear: 0,
    };
  };
}

export class Preview {
  async start() {
    const context = new AudioContext();
    this.context = context;
    this.output = context.createGain();
    this.output.gain.value = 0.38;
    this.output.connect(context.destination);
    this.next = 0;
    try {
      await context.resume();
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  stop() {
    this.context?.close();
    this.context = null;
    this.output = null;
  }

  play(pcm) {
    const context = this.context;
    if (context?.state !== "running") return;
    // Schedule contiguous frames with a short jitter buffer. Reset after a
    // stalled tab and avoid queuing stale sound during simulation catch-up.
    if (this.next > context.currentTime + 0.12) return;
    if (this.next <= context.currentTime) this.next = context.currentTime + 0.06;
    const buffer = context.createBuffer(1, pcm.length, 16000);
    buffer.copyToChannel(pcm, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.output);
    source.start(this.next);
    this.next += buffer.duration;
  }
}
