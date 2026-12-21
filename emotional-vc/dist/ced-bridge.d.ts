import type { AtmosphereEngine, AtmosphereEngineConfig } from "./contract.js";
/** Bound outstanding work to one request per peer, even during model load. */
export declare function createCedBridge(options: AtmosphereEngineConfig["paralinguistics"], emit: AtmosphereEngine["pushParalinguisticEvents"]): {
    close: () => void;
    reset(id?: string): void;
    push(peerId: string, frame: Float32Array, time: number): void;
} | undefined;
