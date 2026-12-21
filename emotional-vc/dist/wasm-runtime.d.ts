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
export interface Runtime extends Pick<Core, "configure" | "register_peer" | "unregister_peer" | "reset_calibration" | "events"> {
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
export declare function createWasmRuntime(bytes: Uint8Array): Promise<LocalRuntime>;
export {};
