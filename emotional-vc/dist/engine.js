import { createCedBridge } from "./ced-bridge.js";
import { MediaInputs } from "./media.js";
import { createWasmRuntime } from "./wasm-runtime.js";
export { microphoneConstraints } from "./media.js";
const moods = [
    "calibrating", "warm_flow", "calm_neutral", "tense_focus",
    "awkward_freeze", "forced_harmony", "heavy_miasma",
];
function status(progress) {
    return progress >= 1 ? "calibrated" : progress > 0 ? "calibrating" : "uncalibrated";
}
function readPeer(data, { slot, peerId, role, displayName }) {
    const i = 14 + slot * 16;
    const progress = data[i + 2];
    return {
        peerId, role, ...(displayName !== undefined ? { displayName } : {}), isSpeaking: Boolean(data[i]), vadProbability: data[i + 1],
        calibration: {
            status: status(progress), progress,
            voicedDurationMs: data[i + 3], baselinePitchHz: data[i + 4] || null,
        },
        emotion: {
            valence: data[i + 5], arousal: data[i + 6], dominance: data[i + 7],
            rawArousal01: data[i + 8], rawDominance01: data[i + 9], rawValence01: data[i + 10],
        },
        prosody: {
            pitchHz: data[i + 11] || null, intonationFlatness: data[i + 12],
            vocalJitter: data[i + 13], sighBreathiness: data[i + 14], forcedLaughScore: data[i + 15],
        },
    };
}
function parseSettings(config) {
    const interval = config.emitIntervalMs ?? 100;
    const c = config.calibration, s = config.smoothing;
    const target = c?.targetVoicedMs ?? 8000;
    const settings = [
        Math.min(c?.provisionalVoicedMs ?? 2500, target), target, c?.driftTauMs ?? 120000,
        s?.logCompressionKappa ?? 9, s?.attackTauMs ?? 2500, s?.releaseTauMs ?? 8000, s?.maxSlewPerSec ?? 0.18,
    ];
    if (!Number.isFinite(interval) || interval < 1 ||
        settings.some((x, i) => !Number.isFinite(Math.fround(x)) || (i === 0 ? x < 0 : Math.fround(x) <= 0)))
        throw new RangeError("Invalid calibration, smoothing or emit interval");
    return { interval, settings };
}
/** Pass the release WASM bytes in Node, or omit for the bundled browser asset. */
export function createAtmosphereEngine(config = {}, bytes) {
    return createEngineSession(config, bytes);
}
/** The host handles framing, capture, subscriptions and all public snapshot fields. */
export function createEngineSession(config, bytes, transport) {
    const samples = (config.frameDurationMs ?? 20) * 16;
    let live = config;
    let { interval, settings } = parseSettings(live);
    if ((config.sampleRateHz ?? 16000) !== 16000 || !Number.isInteger(samples) || samples < 80 || samples > 1600)
        throw new RangeError("Expected 16 kHz audio with 5–100 ms frames of whole samples");
    let core, initializing, disposed = false;
    let media;
    const peers = new Map();
    const listeners = new Set();
    let timer;
    let bridge;
    let latest, lastArrival = performance.now();
    let cached;
    let refresh;
    let emitting = false;
    let failure;
    function ready() {
        if (failure)
            throw failure;
        if (!core)
            throw new Error(disposed ? "Engine disposed" : "Await engine.init() first");
        return core;
    }
    function peer(id) {
        const p = peers.get(id);
        if (!p)
            throw new Error("Unknown peer: " + id);
        return p;
    }
    async function load() {
        let source = bytes;
        if (!source) {
            const response = await fetch(new URL("./atmosphere_core.wasm", import.meta.url));
            if (!response.ok)
                throw new Error("WASM load failed: " + response.status);
            source = new Uint8Array(await response.arrayBuffer());
        }
        if (disposed)
            throw failure ?? new Error("Engine disposed");
        const wasm = await (transport ? transport.start(source, error => {
            failure = error;
            engine.dispose();
        }) : createWasmRuntime(source));
        if (disposed)
            throw failure ?? new Error("Engine disposed");
        if (transport) {
            const initial = await wasm.snapshot(0);
            if (disposed)
                throw failure ?? new Error("Engine disposed");
            cached = decode(initial, 0, []);
        }
        wasm.configure(...settings);
        core = wasm;
        bridge = createCedBridge(config.paralinguistics, engine.pushParalinguisticEvents);
    }
    function send(wasm, p, pcm, offset, time) {
        bridge?.push(p.peerId, pcm.length === samples ? pcm : pcm.subarray(offset, offset + samples), time);
        wasm.frame(p.slot, pcm, offset, samples, time);
        latest = Math.max(latest ?? time, time);
        lastArrival = performance.now();
        changed();
    }
    // Coalesce background cache reads. Never flush the room between synchronous
    // pushes for different peers on the same audio tick.
    function changed() {
        if (!transport || !core || timer !== undefined || refresh !== undefined)
            return;
        refresh = setTimeout(() => {
            refresh = undefined;
            void syncSnapshot().catch(backgroundError);
        }, interval);
    }
    function backgroundError(error) {
        if (!disposed)
            console.error("Atmosphere snapshot failed", error);
    }
    function startTimer() {
        clearTimeout(refresh);
        refresh = undefined;
        timer ??= setInterval(() => {
            if (!core)
                return;
            const idle = performance.now() - lastArrival;
            const time = latest !== undefined && idle > interval ? latest + idle : latest;
            if (!transport)
                return emit(engine.getSnapshot(time));
            // Avoid queueing periodic reads when the worker is behind on audio.
            if (emitting)
                return;
            emitting = true;
            void syncSnapshot(time).then(emit).catch(backgroundError).finally(() => { emitting = false; });
        }, interval);
    }
    function emit(state) {
        for (const callback of listeners)
            callback(state);
    }
    async function syncSnapshot(timestampMs = latest ?? 0) {
        if (!Number.isFinite(timestampMs))
            throw new RangeError("Invalid snapshot timestamp");
        if (!transport)
            return engine.getSnapshot(timestampMs);
        clearTimeout(refresh);
        refresh = undefined;
        // Capture the slot identities before awaiting the FIFO barrier.
        const members = Array.from(peers.values(), p => ({
            slot: p.slot, peerId: p.peerId, role: p.role, displayName: p.displayName, ref: p, everVoiced: p.everVoiced,
        }));
        const result = await ready().snapshot(timestampMs);
        if (disposed)
            throw failure ?? new Error("Engine disposed");
        cached = decode(result, timestampMs, members);
        return cached;
    }
    const engine = {
        configure(patch) {
            if (disposed)
                throw failure ?? new Error("Engine disposed");
            const next = {
                emitIntervalMs: patch.emitIntervalMs ?? interval,
                calibration: { ...live.calibration, ...patch.calibration },
                smoothing: { ...live.smoothing, ...patch.smoothing },
            };
            const parsed = parseSettings(next);
            if (parsed.settings.some((value, i) => value !== settings[i])) {
                core?.configure(...parsed.settings);
                settings = parsed.settings;
            }
            live = next;
            if (interval !== parsed.interval) {
                clearTimeout(refresh);
                refresh = undefined;
                interval = parsed.interval;
                clearInterval(timer);
                timer = undefined;
                if (listeners.size)
                    startTimer();
            }
            changed();
        },
        async init() {
            if (disposed)
                throw failure ?? new Error("Engine disposed");
            initializing ??= load().catch(error => { initializing = undefined; throw error; });
            await initializing;
        },
        registerPeer(options) {
            const wasm = ready();
            if (!options.peerId || peers.has(options.peerId))
                throw new Error("Expected a unique, non-empty peerId");
            const occupied = new Set(Array.from(peers.values(), p => p.slot));
            let slot = 0;
            while (occupied.has(slot))
                slot++;
            if (slot >= 32)
                throw new RangeError("Maximum 32 peers");
            wasm.register_peer(slot);
            peers.set(options.peerId, { ...options, slot, pending: new Float32Array(samples), used: 0, everVoiced: false });
            changed();
        },
        unregisterPeer(id) {
            const p = peers.get(id);
            if (!p)
                return;
            engine.detachMediaStream(id);
            ready().unregister_peer(p.slot);
            peers.delete(id);
            changed();
        },
        attachMediaStream(id, stream, role, options) {
            ready();
            if (!stream.getAudioTracks().length)
                throw new TypeError("MediaStream has no audio track");
            media ??= new MediaInputs();
            if (!peers.has(id))
                engine.registerPeer({ peerId: id, role: role ?? "remote" });
            const p = peer(id);
            const nextRole = role ?? p.role;
            const disable = options ? options.disableBrowserAudioProcessing : p.disableBrowserAudioProcessing;
            // A direct opt-out leaves caller-owned settings alone. The room explicitly
            // manages processing in both directions when the preference changes.
            const processing = nextRole === "remote" || (!options && disable === false)
                ? undefined : disable ?? true;
            const replaced = media.attach(id, stream, processing, (pcm, time) => engine.pushPcm16k(id, pcm, time));
            if (replaced || p.role !== nextRole) {
                bridge?.reset(id);
                p.used = 0;
            }
            p.role = nextRole;
            if (options) {
                p.displayName = options.displayName;
                p.disableBrowserAudioProcessing = disable;
            }
            changed();
        },
        detachMediaStream(id) {
            media?.detach(id);
            bridge?.reset(id);
            const p = peers.get(id);
            if (p)
                p.used = 0;
        },
        pushPcm16k(id, pcm, timestampMs) {
            const wasm = ready(), p = peer(id);
            if (!Number.isFinite(timestampMs))
                throw new RangeError("Invalid PCM timestamp");
            let offset = 0;
            while (offset < pcm.length) {
                const remaining = pcm.length - offset;
                if (!p.used && remaining >= samples) {
                    send(wasm, p, pcm, offset, timestampMs - (remaining - samples) / 16);
                    offset += samples;
                }
                else {
                    const count = Math.min(remaining, samples - p.used);
                    for (let i = 0; i < count; i++)
                        p.pending[p.used++] = pcm[offset++];
                    if (p.used === samples) {
                        send(wasm, p, p.pending, 0, timestampMs - (pcm.length - offset) / 16);
                        p.used = 0;
                    }
                }
            }
        },
        pushParalinguisticEvents(id, scores, time) {
            const { laughter, snicker, sigh, throatClear } = scores;
            if (![laughter, snicker, sigh, throatClear, time].every(Number.isFinite))
                throw new RangeError("Invalid event");
            ready().events(peer(id).slot, laughter, snicker, sigh, throatClear, time);
        },
        resetCalibration(id) {
            bridge?.reset(id);
            ready().reset_calibration(id === undefined ? 32 : peer(id).slot);
            for (const p of peers.values()) {
                if (id === undefined || id === p.peerId)
                    p.used = 0;
                if (id === undefined)
                    p.everVoiced = false;
            }
            changed();
        },
        getSnapshot(timestampMs = latest ?? 0) {
            if (!Number.isFinite(timestampMs))
                throw new RangeError("Invalid snapshot timestamp");
            const wasm = ready();
            if (transport)
                return cached;
            const state = wasm.snapshot(timestampMs);
            if (state instanceof Promise)
                throw new Error("Expected a synchronous WASM runtime");
            return decode(state, timestampMs, peers.values());
        },
        subscribe(listener) {
            if (disposed)
                throw failure ?? new Error("Engine disposed");
            listeners.add(listener);
            startTimer();
            return () => {
                listeners.delete(listener);
                if (!listeners.size && timer !== undefined) {
                    clearInterval(timer);
                    timer = undefined;
                    changed();
                }
            };
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            clearTimeout(refresh);
            transport?.close();
            clearInterval(timer);
            listeners.clear();
            bridge?.close();
            bridge = undefined;
            media?.close();
            media = undefined;
            peers.clear();
            core = cached = undefined;
        },
    };
    return Object.assign(engine, { syncSnapshot });
}
function decode({ data: d, wasmFrameProcessTimeUs, wasmInferenceTimeUs }, timestampMs, members) {
    const memberList = Array.from(members);
    const states = memberList.map(m => {
        const s = readPeer(d, m);
        if (s.calibration.progress > 0) {
            m.everVoiced = true;
            if (m.ref)
                m.ref.everVoiced = true;
        }
        return s;
    });
    const vocal = states.filter((s, idx) => s.calibration.progress > 0 || Boolean(memberList[idx]?.everVoiced));
    const progress = vocal.length > 0
        ? vocal.reduce((v, p) => v + p.calibration.progress, 0) / vocal.length
        : 0;
    return {
        timestampMs, peerCount: states.length, activeSpeakerCount: states.filter(p => p.isSpeaking).length,
        roomCalibration: {
            progress, status: status(progress),
            allCalibrated: vocal.length > 0 && vocal.every(p => p.calibration.status === "calibrated"),
        },
        atmosphere: {
            valence: d[0], arousal: d[1], tension: d[2], forcedHarmony: d[3], awkwardSilence: d[4],
            thermalGap: d[5], dominanceImbalance: d[6], miasma: d[7], moodLabel: moods[d[8]], confidence: d[9],
        },
        instantLogMetrics: { tension: d[10], forcedHarmony: d[11], awkwardSilence: d[12], miasma: d[13] },
        peers: states, telemetry: { wasmFrameProcessTimeUs, wasmInferenceTimeUs },
    };
}
