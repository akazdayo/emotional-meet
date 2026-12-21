class Microphone extends AudioWorkletProcessor {
  samples = new Float32Array(2048)
  offset = 0
  process(inputs) {
    for (const sample of inputs[0][0] ?? []) {
      this.samples[this.offset++] = sample
      if (this.offset === this.samples.length) {
        this.port.postMessage(this.samples)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('microphone', Microphone)
