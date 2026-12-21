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
    attach(id, stream, disableProcessing, push) {
        const track = stream.getAudioTracks()[0];
        if (!track)
            throw new TypeError("MediaStream has no audio track");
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
        this.streams.set(id, disconnect);
        track.addEventListener("ended", ended);
        if (disableProcessing) {
            void track.applyConstraints({ noiseSuppression: false, autoGainControl: false })
                .catch(error => console.warn("Cannot disable microphone processing", error));
        }
        this.module ??= loadCapture(this.context.audioWorklet).catch(error => {
            this.module = undefined;
            throw error;
        });
        void Promise.all([this.module, this.context.resume()]).then(() => {
            if (this.streams.get(id) !== disconnect)
                return;
            node = new AudioWorkletNode(this.context, "emotional-vc-capture", {
                channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
            });
            node.port.onmessage = ({ data }) => push(data.pcm, this.epoch + data.time);
            // The worklet writes no output. Keep the graph live without monitoring
            // the microphone or duplicating playback of an incoming remote stream.
            source.connect(node).connect(this.context.destination);
        }).catch(error => {
            if (this.streams.get(id) !== disconnect)
                return;
            this.detach(id);
            console.error("Could not start EmotionalVC capture", error);
        });
    }
    detach(id) {
        this.streams.get(id)?.();
        this.streams.delete(id);
    }
    close() {
        for (const id of this.streams.keys())
            this.detach(id);
        void this.context.close();
    }
}
