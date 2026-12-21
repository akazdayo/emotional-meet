/** Bind caller-owned tracks to an initialized engine. Never stops tracks or disposes the engine. */
export function bindWebRTCRoom(engine, options = {}) {
    const bound = new Map();
    let disposed = false;
    function remove(id) {
        engine.detachMediaStream(id);
        engine.unregisterPeer(id);
        bound.delete(id);
    }
    function update(next) {
        if (disposed)
            throw new Error("WebRTC room binding disposed");
        const wanted = new Map();
        function add(options, stream) {
            // Keep the previous track object even when the stream itself is mutated.
            const track = stream?.getAudioTracks()[0];
            if (!stream || !track)
                return;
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
            for (const [peerId, stream] of entries)
                add({ peerId, role: "remote" }, stream);
        }
        for (const id of bound.keys())
            if (!wanted.has(id))
                remove(id);
        for (const [id, entry] of wanted) {
            const old = bound.get(id);
            if (old && old.stream === entry.stream && old.track === entry.track &&
                old.options.role === entry.options.role &&
                old.options.displayName === entry.options.displayName &&
                old.options.disableBrowserAudioProcessing === entry.options.disableBrowserAudioProcessing)
                continue;
            if (!old)
                engine.registerPeer(entry.options);
            try {
                engine.attachMediaStream(id, entry.stream, entry.options.role, entry.options);
            }
            catch (error) {
                if (!old)
                    engine.unregisterPeer(id);
                throw error;
            }
            bound.set(id, entry);
        }
    }
    function dispose() {
        if (disposed)
            return;
        disposed = true;
        for (const id of bound.keys())
            remove(id);
    }
    try {
        update(options);
    }
    catch (error) {
        dispose();
        throw error;
    }
    return { update, dispose, get peerIds() { return [...bound.keys()]; } };
}
