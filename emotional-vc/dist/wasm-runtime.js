/** Also serialized into the Blob worker. Keep all runtime dependencies inside this function. */
export async function createWasmRuntime(bytes) {
    const { instance } = await WebAssembly.instantiate(new Uint8Array(bytes));
    const wasm = instance.exports;
    let input;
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
            if (pcm.length === samples)
                input.set(pcm);
            else
                for (let i = 0; i < samples; i++)
                    input[i] = pcm[offset + i];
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
