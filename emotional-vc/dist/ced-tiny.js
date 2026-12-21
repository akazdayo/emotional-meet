// Optional dedicated module worker for the 16 kHz mispeech/ced-tiny ONNX export.
// The host supplies ONNX Runtime Web locally. No CDN or shared memory is needed.
async function load(modelUrl) {
    const runtime = new URL("ort.wasm.min.mjs", import.meta.url);
    const ort = await import(/* @vite-ignore */ runtime.href);
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(modelUrl, { executionProviders: ["wasm"] });
    return async (pcm) => {
        const input = new ort.Tensor("float32", pcm, [1, pcm.length]);
        const result = await session.run({ [session.inputNames[0]]: input });
        // AudioSet 527-class order, including giggle and chuckle under laughter.
        const p = result[session.outputNames[0]].data;
        if (p.length !== 527)
            throw new Error("Unexpected CED output shape");
        return { laughter: Math.max(p[16], p[18], p[21]), snicker: p[19], sigh: p[26], throatClear: p[48] };
    };
}
let classify;
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
    queue = queue.then(async () => {
        if (data.type === "init") {
            classify = await load(data.modelUrl);
        }
        else if (data.type === "pcm") {
            const { peerId, requestId, timestampMs, pcm } = data;
            self.postMessage({ peerId, requestId, timestampMs, events: await classify(pcm) });
        }
    }).catch(() => self.postMessage({ type: "error" }));
};
export {};
