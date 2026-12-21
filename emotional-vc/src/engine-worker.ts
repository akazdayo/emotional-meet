import type { AtmosphereEngine, AtmosphereEngineConfig, RoomAtmosphereSnapshot } from "./contract.js";
import { createAtmosphereEngine, createEngineSession } from "./engine.js";
import { createWasmRuntime } from "./wasm-runtime.js";
import type { LocalRuntime, Runtime, RuntimeSnapshot, WorkerTransport } from "./wasm-runtime.js";

export interface WorkerAtmosphereEngine extends AtmosphereEngine {
  readonly executionMode: "worker" | "main-thread";
  /** Wait for every previously submitted frame and command, then refresh getSnapshot(). */
  syncSnapshot(timestampMs?: number): Promise<RoomAtmosphereSnapshot>;
}

type Command = {
  [K in keyof Runtime]: { op: K; args: Parameters<Runtime[K]> }
}[keyof Runtime];
type Request = ({ op: "init"; bytes: Uint8Array } | Command) & { id?: number };
type Reply = { id?: number; result?: RuntimeSnapshot; error?: string };
interface Port {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage(message: Reply, transfer?: Transferable[]): void;
}

// This function and createWasmRuntime are the complete worker program.
// Initialization is acknowledged before the host can submit any commands.
function installWorker(port: Port, instantiate: typeof createWasmRuntime) {
  let runtime: LocalRuntime;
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
        case "configure": runtime.configure(...data.args); break;
        case "register_peer": runtime.register_peer(...data.args); break;
        case "unregister_peer": runtime.unregister_peer(...data.args); break;
        case "reset_calibration": runtime.reset_calibration(...data.args); break;
        case "events": runtime.events(...data.args); break;
        case "frame": runtime.frame(...data.args); break;
      }
    } catch (error) {
      port.postMessage({ id, error: String(error) });
    }
  };
}

// A worker_threads.Worker installed directly on globalThis uses EventEmitter
// and accepts a data URL instead of a browser Blob URL.
interface Thread extends Worker {
  on(type: "message", listener: (data: Reply) => void): void;
  on(type: "error" | "messageerror", listener: (error: Error) => void): void;
  on(type: "exit", listener: (code: number) => void): void;
}

function workerTransport(): WorkerTransport {
  let worker: Worker | undefined;
  let url: string | undefined;
  let failure: Error | undefined;
  let sequence = 0;
  const pending = new Map<number, {
    resolve(value?: RuntimeSnapshot): void;
    reject(error: Error): void;
  }>();

  function releaseUrl() {
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }

  let notify: ((error: Error) => void) | undefined;
  function stop(reason: Error) {
    if (failure) return;
    failure = reason;
    worker?.terminate();
    worker = undefined;
    releaseUrl();
    for (const call of pending.values()) call.reject(reason);
    pending.clear();
    notify?.(reason);
  }

  function send(message: Request, transfer: Transferable[] = []) {
    if (!worker) throw failure ?? new Error("Worker unavailable");
    try {
      worker.postMessage(message, transfer);
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  function request(message: Request, transfer?: Transferable[]) {
    return new Promise<RuntimeSnapshot | undefined>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        send({ ...message, id }, transfer);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }

  async function start(bytes: Uint8Array, onFailure: (error: Error) => void): Promise<Runtime> {
    notify = onFailure;
    const program = (port: string) =>
      `(${installWorker.toString()})(${port}, ${createWasmRuntime.toString()});`;
    function receive(data: Reply) {
      if (data.error !== undefined) return stop(new Error(data.error));
      if (data.id === undefined) return;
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
        const thread = new Worker(entry) as Thread;
        worker = thread;
        thread.on("message", receive);
        thread.on("error", stop);
        thread.on("messageerror", stop);
        thread.on("exit", code => {
          if (worker === thread) stop(new Error("Atmosphere worker exited with code " + code));
        });
      } else {
        const source = program('typeof self === "undefined" ? globalThis : self');
        url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        worker = new Worker(url);
        worker.onerror = event => stop(new Error(event.message || "Atmosphere worker failed"));
        worker.onmessageerror = () => stop(new Error("Invalid atmosphere worker message"));
        worker.onmessage = ({ data }: MessageEvent<Reply>) => receive(data);
      }
      // The caller may reuse bytes to initialize another engine.
      const copy = new Uint8Array(bytes);
      await request({ op: "init", bytes: copy }, [copy.buffer]);
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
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
        if (!result) throw new Error("Missing worker snapshot");
        return result;
      },
    };
  }

  return { start, close() { notify = undefined; stop(new Error("Engine disposed")); } };
}

/** Capture stays on the host. In worker mode getSnapshot() returns the latest completed read. */
export function createWorkerAtmosphereEngine(
  config: AtmosphereEngineConfig = {}, wasmBytes?: Uint8Array,
): WorkerAtmosphereEngine {
  if (typeof globalThis.Worker === "undefined") {
    const engine = createAtmosphereEngine(config, wasmBytes);
    return Object.assign(engine, {
      executionMode: "main-thread" as const,
      async syncSnapshot(timestampMs?: number) { return engine.getSnapshot(timestampMs); },
    });
  }
  return Object.assign(createEngineSession(config, wasmBytes, workerTransport()), {
    executionMode: "worker" as const,
  });
}
