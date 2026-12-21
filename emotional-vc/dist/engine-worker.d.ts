import type { AtmosphereEngine, AtmosphereEngineConfig, RoomAtmosphereSnapshot } from "./contract.js";
export interface WorkerAtmosphereEngine extends AtmosphereEngine {
    readonly executionMode: "worker" | "main-thread";
    /** Wait for every previously submitted frame and command, then refresh getSnapshot(). */
    syncSnapshot(timestampMs?: number): Promise<RoomAtmosphereSnapshot>;
}
/** Capture stays on the host. In worker mode getSnapshot() returns the latest completed read. */
export declare function createWorkerAtmosphereEngine(config?: AtmosphereEngineConfig, wasmBytes?: Uint8Array): WorkerAtmosphereEngine;
