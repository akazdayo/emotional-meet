import { createAtmosphereEngine, createEngineSession } from "./engine.js";
import { createWasmRuntime } from "./wasm-runtime.js";
// This function and createWasmRuntime are the complete worker program.
// Initialization is acknowledged before the host can submit any commands.
function installWorker(port, instantiate) {
    let runtime;
    port.onmessage = async ({ data }) => {
        const { id } = data;
        try {
            switch (data.op) {
                case "init":
                    runtime = await instantiate(data.bytes);
                    port.postMessage({ id });
                    break;
                case "snapshot": {
                    const state = runtime.snapshot(...data.args);
                    // Never transfer the WASM heap. Copy the fixed ABI snapshot before
                    // the next command can change any slot.
                    const copy = state.data.slice();
                    port.postMessage({ id, result: { ...state, data: copy } }, [copy.buffer]);
                    break;
                }
                case "configure":
                    runtime.configure(...data.args);
                    break;
                case "register_peer":
                    runtime.register_peer(...data.args);
                    break;
                case "unregister_peer":
                    runtime.unregister_peer(...data.args);
                    break;
                case "reset_calibration":
                    runtime.reset_calibration(...data.args);
                    break;
                case "events":
                    runtime.events(...data.args);
                    break;
                case "frame":
                    runtime.frame(...data.args);
                    break;
            }
        }
        catch (error) {
            port.postMessage({ id, error: String(error) });
        }
    };
}
function workerTransport() {
    let worker;
    let url;
    let failure;
    let sequence = 0;
    const pending = new Map();
    function releaseUrl() {
        if (url)
            URL.revokeObjectURL(url);
        url = undefined;
    }
    let notify;
    function stop(reason) {
        if (failure)
            return;
        failure = reason;
        worker?.terminate();
        worker = undefined;
        releaseUrl();
        for (const call of pending.values())
            call.reject(reason);
        pending.clear();
        notify?.(reason);
    }
    function send(message, transfer = []) {
        if (!worker)
            throw failure ?? new Error("Worker unavailable");
        try {
            worker.postMessage(message, transfer);
        }
        catch (error) {
            stop(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    }
    function request(message, transfer) {
        return new Promise((resolve, reject) => {
            const id = ++sequence;
            pending.set(id, { resolve, reject });
            try {
                send({ ...message, id }, transfer);
            }
            catch (error) {
                pending.delete(id);
                reject(error);
            }
        });
    }
    async function start(bytes, onFailure) {
        notify = onFailure;
        const program = (port) => `(${installWorker.toString()})(${port}, ${createWasmRuntime.toString()});`;
        function receive(data) {
            if (data.error !== undefined)
                return stop(new Error(data.error));
            if (data.id === undefined)
                return;
            const call = pending.get(data.id);
            pending.delete(data.id);
            call?.resolve(data.result);
        }
        failure = undefined;
        try {
            if ("threadId" in Worker.prototype && !("addEventListener" in Worker.prototype)) {
                const source = `
          import { parentPort } from "node:worker_threads";
          const port = { postMessage: (data, transfer) => parentPort.postMessage(data, transfer) };
          ${program("port")}
          parentPort.on("message", data => port.onmessage({ data }));
        `;
                const entry = new URL("data:text/javascript," + encodeURIComponent(source));
                const thread = new Worker(entry);
                worker = thread;
                thread.on("message", receive);
                thread.on("error", stop);
                thread.on("messageerror", stop);
                thread.on("exit", code => {
                    if (worker === thread)
                        stop(new Error("Atmosphere worker exited with code " + code));
                });
            }
            else {
                const source = program('typeof self === "undefined" ? globalThis : self');
                url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
                worker = new Worker(url);
                worker.onerror = event => stop(new Error(event.message || "Atmosphere worker failed"));
                worker.onmessageerror = () => stop(new Error("Invalid atmosphere worker message"));
                worker.onmessage = ({ data }) => receive(data);
            }
            // The caller may reuse bytes to initialize another engine.
            const copy = new Uint8Array(bytes);
            await request({ op: "init", bytes: copy }, [copy.buffer]);
        }
        catch (error) {
            stop(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
        finally {
            releaseUrl();
        }
        return {
            configure: (...args) => send({ op: "configure", args }),
            register_peer: (...args) => send({ op: "register_peer", args }),
            unregister_peer: (...args) => send({ op: "unregister_peer", args }),
            reset_calibration: (...args) => send({ op: "reset_calibration", args }),
            events: (...args) => send({ op: "events", args }),
            frame(slot, pcm, offset, count, time) {
                // Transfer only our own frame, even for a view into a larger user buffer.
                const copy = new Float32Array(pcm.subarray(offset, offset + count));
                send({ op: "frame", args: [slot, copy, 0, count, time] }, [copy.buffer]);
            },
            async snapshot(time) {
                const result = await request({ op: "snapshot", args: [time] });
                if (!result)
                    throw new Error("Missing worker snapshot");
                return result;
            },
        };
    }
    return { start, close() { notify = undefined; stop(new Error("Engine disposed")); } };
}
/** Capture stays on the host. In worker mode getSnapshot() returns the latest completed read. */
export function createWorkerAtmosphereEngine(config = {}, wasmBytes) {
    if (typeof globalThis.Worker === "undefined") {
        const engine = createAtmosphereEngine(config, wasmBytes);
        return Object.assign(engine, {
            executionMode: "main-thread",
            async syncSnapshot(timestampMs) { return engine.getSnapshot(timestampMs); },
        });
    }
    return Object.assign(createEngineSession(config, wasmBytes, workerTransport()), {
        executionMode: "worker",
    });
}
