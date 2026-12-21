// AudioWorkletGlobalScope globals. Keep the installer self-contained so that
// media.ts can also send the same processor as an inline worklet module.
declare const currentFrame: number;
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  port: MessagePort;
}
declare function registerProcessor(name: string, impl: typeof AudioWorkletProcessor): void;

export function installCapture() {
  class Capture extends AudioWorkletProcessor {
    declare private frame: Float32Array;
    declare private cursor: number;
    declare private phase: number;
    declare private sum: number;
    declare private previous: number | undefined;

    constructor() {
      super();
      this.frame = new Float32Array(320);
      this.cursor = this.phase = this.sum = 0;
    }

    private emit(value: number, endFrame: number) {
      this.frame[this.cursor++] = value;
      if (this.cursor === this.frame.length) {
        const pcm = this.frame;
        const time = endFrame * 1000 / sampleRate;
        this.port.postMessage({ pcm, time }, [pcm.buffer]);
        this.frame = new Float32Array(320);
        this.cursor = 0;
      }
    }

    process(inputs: Float32Array[][]) {
      const channel = inputs[0]?.[0];
      if (!channel) return true;
      // The node requests explicit mono mixing. Each input sample spans
      // 16000 ticks, each output spans sampleRate ticks. Integer phase
      // carries fractional boundaries across quanta without 44.1 kHz drift.
      for (let i = 0; i < channel.length; i++) {
        const x = channel[i];
        const end = currentFrame + i + 1;
        if (sampleRate === 16000) {
          this.emit(x, end);
        } else if (sampleRate > 16000) {
          // Box-filter before decimation. Split the sample straddling an
          // output boundary proportionally between the two averages.
          this.phase += 16000;
          if (this.phase < sampleRate) {
            this.sum += x * 16000;
          } else {
            this.phase -= sampleRate;
            this.sum += x * (16000 - this.phase);
            this.emit(this.sum / sampleRate, end - this.phase / 16000);
            this.sum = x * this.phase;
          }
        } else {
          // For lower-rate contexts interpolate at each output boundary.
          this.phase += 16000;
          while (this.phase >= sampleRate) {
            this.phase -= sampleRate;
            const remaining = this.phase / 16000;
            this.emit(x + ((this.previous ?? x) - x) * remaining, end - remaining);
          }
          this.previous = x;
        }
      }
      return true;
    }
  }
  registerProcessor("emotional-vc-capture", Capture);
}

if (typeof registerProcessor === "function") installCapture();
