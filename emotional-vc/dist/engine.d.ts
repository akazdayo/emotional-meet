import type { AtmosphereEngine, AtmosphereEngineConfig, RoomAtmosphereSnapshot } from "./contract.js";
import type { WorkerTransport } from "./wasm-runtime.js";
export { microphoneConstraints } from "./media.js";
/** Pass the release WASM bytes in Node, or omit for the bundled browser asset. */
export declare function createAtmosphereEngine(config?: AtmosphereEngineConfig, bytes?: Uint8Array): AtmosphereEngine;
/** The host handles framing, capture, subscriptions and all public snapshot fields. */
export declare function createEngineSession(config: AtmosphereEngineConfig, bytes?: Uint8Array, transport?: WorkerTransport): AtmosphereEngine & {
    syncSnapshot: (timestampMs?: number) => Promise<RoomAtmosphereSnapshot>;
};
