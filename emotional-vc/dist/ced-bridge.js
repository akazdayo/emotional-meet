/** Bound outstanding work to one request per peer, even during model load. */
export function createCedBridge(options, emit) {
    if (!options?.enableCedTinyWorker || typeof Worker === "undefined")
        return;
    const { cedTinyModelUrl, cedTinyWorkerUrl } = options;
    if (!cedTinyModelUrl && !cedTinyWorkerUrl)
        return;
    const windows = new Map();
    let worker;
    let sequence = 0;
    function close() {
        worker?.terminate();
        worker = undefined;
        windows.clear();
    }
    try {
        worker = cedTinyWorkerUrl
            ? new Worker(cedTinyWorkerUrl, { type: "module" })
            : new Worker(new URL("./ced-tiny.js", import.meta.url), { type: "module" });
        worker.onerror = worker.onmessageerror = close;
        worker.onmessage = ({ data }) => {
            if (data?.type === "error")
                return close();
            const state = windows.get(data?.peerId);
            if (!state || state.pending === undefined || state.pending !== data.requestId)
                return;
            state.pending = undefined;
            const scores = data.events;
            if (data.timestampMs !== state.time || !scores ||
                ![scores.laughter, scores.snicker, scores.sigh, scores.throatClear]
                    .every(x => Number.isFinite(x) && x >= 0 && x <= 1))
                return;
            emit(data.peerId, scores, data.timestampMs);
        };
        const modelUrl = cedTinyModelUrl
            ? new URL(cedTinyModelUrl, globalThis.location?.href ?? import.meta.url).href : undefined;
        worker.postMessage({ type: "init", modelUrl });
    }
    catch {
        close();
        return;
    }
    return {
        close,
        reset(id) {
            if (id === undefined)
                windows.clear();
            else
                windows.delete(id);
        },
        push(peerId, frame, time) {
            if (!worker)
                return;
            let state = windows.get(peerId);
            if (!state) {
                state = { pcm: new Float32Array(16000), used: 0 };
                windows.set(peerId, state);
            }
            for (let offset = 0; offset < frame.length;) {
                const count = Math.min(frame.length - offset, 16000 - state.used);
                state.pcm.set(frame.subarray(offset, offset + count), state.used);
                offset += count;
                state.used += count;
                if (state.used !== 16000)
                    continue;
                state.used = 0;
                if (state.pending !== undefined)
                    continue;
                const timestampMs = time - (frame.length - offset) / 16;
                state.time = timestampMs;
                state.pending = ++sequence;
                // Structured clone copies our scratch window, never transfers WASM memory.
                try {
                    worker.postMessage({ type: "pcm", peerId, timestampMs, requestId: sequence, pcm: state.pcm });
                }
                catch {
                    close();
                    return;
                }
            }
        },
    };
}
