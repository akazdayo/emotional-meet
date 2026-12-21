interface Core {
  memory: WebAssembly.Memory;
  configure(...values: number[]): void;
  register_peer(slot: number): void;
  unregister_peer(slot: number): void;
  reset_calibration(slot: number): void;
  pcm_ptr(): number;
  push(slot: number, samples: number, timestampMs: number): number;
  infer(slot: number): void;
  events(slot: number, laughter: number, snicker: number, sigh: number, throatClear: number, timestampMs: number): void;
  snapshot(timestampMs: number): number;
}

export interface RuntimeSnapshot {
  data: Float32Array;
  wasmFrameProcessTimeUs: number;
  wasmInferenceTimeUs: number;
}

export interface Runtime extends Pick<Core,
  "configure" | "register_peer" | "unregister_peer" | "reset_calibration" | "events"> {
  frame(slot: number, pcm: Float32Array, offset: number, samples: number, time: number): void;
  snapshot(time: number): RuntimeSnapshot | Promise<RuntimeSnapshot>;
}

export interface LocalRuntime extends Runtime {
  snapshot(time: number): RuntimeSnapshot;
}

export interface WorkerTransport {
  start(bytes: Uint8Array, onFailure: (error: Error) => void): Promise<Runtime>;
  close(): void;
}

/** Also serialized into the Blob worker. Keep all runtime dependencies inside this function. */
export async function createWasmRuntime(bytes: Uint8Array): Promise<LocalRuntime> {
  const { instance } = await WebAssembly.instantiate(new Uint8Array(bytes));
  const wasm = instance.exports as unknown as Core;
  let input: Float32Array | undefined;
  let wasmFrameProcessTimeUs = 0, wasmInferenceTimeUs = 0;
  return {
    configure: wasm.configure,
    register_peer: wasm.register_peer,
    unregister_peer: wasm.unregister_peer,
    reset_calibration: wasm.reset_calibration,
    events: wasm.events,
    frame(slot, pcm, offset, samples, time) {
      if (!input || input.buffer !== wasm.memory.buffer)
        input = new Float32Array(wasm.memory.buffer, wasm.pcm_ptr(), samples);
      if (pcm.length === samples) input.set(pcm);
      else for (let i = 0; i < samples; i++) input[i] = pcm[offset + i];
      const start = performance.now();
      const due = wasm.push(slot, samples, time);
      const end = performance.now();
      wasmFrameProcessTimeUs = (end - start) * 1000;
      if (due) {
        wasm.infer(slot);
        wasmInferenceTimeUs = (performance.now() - end) * 1000;
      }
    },
    snapshot(time) {
      const ptr = wasm.snapshot(time);
      const data = new Float32Array(wasm.memory.buffer, ptr, 14 + 16 * 32);
      return { data, wasmFrameProcessTimeUs, wasmInferenceTimeUs };
    },
  };
}
