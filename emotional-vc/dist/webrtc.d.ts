import type { AtmosphereEngine } from "./contract.js";
export interface WebRTCRoomOptions {
    localStream?: MediaStream | null;
    localPeerId?: string;
    localDisplayName?: string;
    disableLocalAudioProcessing?: boolean;
    remoteStreams?: ReadonlyMap<string, MediaStream> | Readonly<Record<string, MediaStream | null | undefined>>;
}
export interface WebRTCRoomBinding {
    /** Replace the complete desired membership, including the local peer. */
    update(options: WebRTCRoomOptions): void;
    dispose(): void;
    readonly peerIds: readonly string[];
}
/** Bind caller-owned tracks to an initialized engine. Never stops tracks or disposes the engine. */
export declare function bindWebRTCRoom(engine: AtmosphereEngine, options?: WebRTCRoomOptions): WebRTCRoomBinding;
