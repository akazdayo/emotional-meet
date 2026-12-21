import type { AtmosphereEngine, RegisterPeerOptions } from "./contract.js";

export interface WebRTCRoomOptions {
  localStream?: MediaStream | null;
  localPeerId?: string;
  localDisplayName?: string;
  disableLocalAudioProcessing?: boolean;
  remoteStreams?: ReadonlyMap<string, MediaStream> |
    Readonly<Record<string, MediaStream | null | undefined>>;
}

export interface WebRTCRoomBinding {
  /** Replace the complete desired membership, including the local peer. */
  update(options: WebRTCRoomOptions): void;
  dispose(): void;
  readonly peerIds: readonly string[];
}

interface Binding {
  options: RegisterPeerOptions;
  stream: MediaStream;
  track: MediaStreamTrack;
}

/** Bind caller-owned tracks to an initialized engine. Never stops tracks or disposes the engine. */
export function bindWebRTCRoom(
  engine: AtmosphereEngine, options: WebRTCRoomOptions = {},
): WebRTCRoomBinding {
  const bound = new Map<string, Binding>();
  let disposed = false;

  function remove(id: string) {
    engine.detachMediaStream(id);
    engine.unregisterPeer(id);
    bound.delete(id);
  }

  function update(next: WebRTCRoomOptions) {
    if (disposed) throw new Error("WebRTC room binding disposed");
    const wanted = new Map<string, Binding>();
    function add(options: RegisterPeerOptions, stream?: MediaStream | null) {
      // Keep the previous track object even when the stream itself is mutated.
      const track = stream?.getAudioTracks()[0];
      if (!stream || !track) return;
      if (!options.peerId || wanted.has(options.peerId)) {
        throw new Error("Expected a unique, non-empty peerId");
      }
      wanted.set(options.peerId, { options, stream, track });
    }
    add({
      peerId: next.localPeerId ?? "local", role: "self",
      displayName: next.localDisplayName,
      disableBrowserAudioProcessing: next.disableLocalAudioProcessing ?? true,
    }, next.localStream);
    const remote = next.remoteStreams;
    if (remote) {
      const entries = typeof remote.entries === "function" ? remote.entries() : Object.entries(remote);
      for (const [peerId, stream] of entries) add({ peerId, role: "remote" }, stream);
    }

    for (const id of bound.keys()) if (!wanted.has(id)) remove(id);
    for (const [id, entry] of wanted) {
      const old = bound.get(id);
      if (old && old.stream === entry.stream && old.track === entry.track &&
          old.options.role === entry.options.role &&
          old.options.displayName === entry.options.displayName &&
          old.options.disableBrowserAudioProcessing === entry.options.disableBrowserAudioProcessing) continue;
      if (!old) engine.registerPeer(entry.options);
      try {
        engine.attachMediaStream(id, entry.stream, entry.options.role, entry.options);
      } catch (error) {
        if (!old) engine.unregisterPeer(id);
        throw error;
      }
      bound.set(id, entry);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of bound.keys()) remove(id);
  }

  try {
    update(options);
  } catch (error) {
    dispose();
    throw error;
  }
  return { update, dispose, get peerIds() { return [...bound.keys()]; } };
}
