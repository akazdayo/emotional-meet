import { installCapture } from "./capture.js";
export function microphoneConstraints() {
    return { audio: { channelCount: 1, noiseSuppression: false, autoGainControl: false } };
}
function createContext() {
    try {
        return new AudioContext({ sampleRate: 16000 });
    }
    catch {
        // Some browsers only accept the hardware rate.
        return new AudioContext();
    }
}
async function loadCapture(worklet) {
    try {
        await worklet.addModule(new URL("./capture.js", import.meta.url));
    }
    catch {
        // Bundlers may inline the SDK without copying the worklet asset.
        const source = `(${installCapture.toString()})();`;
        const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        try {
            await worklet.addModule(url);
        }
        finally {
            URL.revokeObjectURL(url);
        }
    }
}
// One context per engine keeps remote tracks and the microphone on the same
// sample clock. Disconnecting never stops the caller's WebRTC or mic tracks.
export class MediaInputs {
    context = createContext();
    epoch = performance.now() - this.context.currentTime * 1000;
    module;
    streams = new Map();
    attach(id, stream, disable, push) {
        const track = stream.getAudioTracks()[0];
        if (!track)
            throw new TypeError("MediaStream has no audio track");
        const previous = this.streams.get(id);
        const apply = () => {
            if (disable !== undefined) {
                void track.applyConstraints({ noiseSuppression: !disable, autoGainControl: !disable })
                    .catch(error => console.warn("Cannot update microphone processing", error));
            }
        };
        if (previous?.stream === stream && previous.track === track) {
            if (previous.disable !== disable)
                apply();
            previous.disable = disable;
            return false;
        }
        const source = this.context.createMediaStreamSource(new MediaStream([track]));
        this.detach(id);
        let node;
        const disconnect = () => {
            source.disconnect();
            if (node) {
                node.port.onmessage = null;
                node.port.close();
                node.disconnect();
            }
            track.removeEventListener("ended", ended);
        };
        const ended = () => this.detach(id);
        this.streams.set(id, { stream, track, disable, disconnect });
        track.addEventListener("ended", ended);
        apply();
        this.module ??= loadCapture(this.context.audioWorklet).catch(error => {
            this.module = undefined;
            throw error;
        });
        void Promise.all([this.module, this.context.resume()]).then(() => {
            if (this.streams.get(id)?.disconnect !== disconnect)
                return;
            node = new AudioWorkletNode(this.context, "emotional-vc-capture", {
                channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
            });
            node.port.onmessage = ({ data }) => push(data.pcm, this.epoch + data.time);
            // The worklet writes no output. Keep the graph live without monitoring
            // the microphone or duplicating playback of an incoming remote stream.
            source.connect(node).connect(this.context.destination);
        }).catch(error => {
            if (this.streams.get(id)?.disconnect !== disconnect)
                return;
            this.detach(id);
            console.error("Could not start EmotionalVC capture", error);
        });
        return true;
    }
    detach(id) {
        this.streams.get(id)?.disconnect();
        this.streams.delete(id);
    }
    close() {
        for (const id of this.streams.keys())
            this.detach(id);
        void this.context.close();
    }
}
