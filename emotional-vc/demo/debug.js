import {
  createAtmosphereEngine,
  createWorkerAtmosphereEngine,
  microphoneConstraints,
} from "../dist/index.js";

const PEER_ID = "self";
const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 320; // 20 ms @ 16 kHz
const FRAME_DURATION_MS = 20;

const DEFAULT_CONFIG = Object.freeze({
  executionMode: "main",
  targetVoicedMs: 8000,
  logCompressionKappa: 9.0,
  attackTauMs: 2500,
  releaseTauMs: 8000,
  maxSlewPerSec: 0.18,
});

export function format4(value) {
  return Number.isFinite(value) ? value.toFixed(4) : "0.0000";
}

export function formatSigned4(value) {
  if (!Number.isFinite(value)) return "+0.0000";
  const fixed = value.toFixed(4);
  if (Number(fixed) === 0) return "+0.0000";
  return value > 0 ? `+${fixed}` : fixed;
}

export function asciiBar01(value, width = 12) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const filled = Math.round(clamped * width);
  return `[${"#".repeat(filled)}${".".repeat(width - filled)}]`;
}

export function asciiBarSigned(value, halfWidth = 6) {
  const clamped = Math.max(-1, Math.min(1, Number.isFinite(value) ? value : 0));
  const mag = Math.round(Math.abs(clamped) * halfWidth);
  if (clamped < 0) {
    const left = ".".repeat(halfWidth - mag) + "-".repeat(mag);
    return `[${left}|${".".repeat(halfWidth)}]`;
  }
  const right = "+".repeat(mag) + ".".repeat(halfWidth - mag);
  return `[${".".repeat(halfWidth)}|${right}]`;
}

export function computeLevelMetrics(samples) {
  if (!samples || samples.length === 0) {
    return { rms: 0, peak: 0, rmsDb: -100, peakDb: -100 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!Number.isFinite(s)) continue;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  const rmsDb = rms > 1e-5 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
  const peakDb = peak > 1e-5 ? Math.max(-100, 20 * Math.log10(peak)) : -100;
  return { rms, peak, rmsDb, peakDb };
}

export function mixAudioBufferToMono(audioBuffer) {
  const channels = audioBuffer.numberOfChannels || 1;
  const length = audioBuffer.length || 0;
  const mono = new Float32Array(length);
  if (length === 0) return mono;
  if (channels === 1) {
    mono.set(audioBuffer.getChannelData(0));
    return mono;
  }
  const inv = 1 / channels;
  for (let ch = 0; ch < channels; ch++) {
    const chData = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += chData[i] * inv;
    }
  }
  return mono;
}

/**
 * Pure-JS anti-aliased resampler to 16 kHz mono (used directly when OfflineAudioContext
 * is unavailable or as deterministic fallback).
 */
export function resampleMonoTo16k(monoSamples, sourceSampleRate) {
  if (!monoSamples || monoSamples.length === 0) return new Float32Array(0);
  if (sourceSampleRate === TARGET_SAMPLE_RATE) {
    return new Float32Array(monoSamples);
  }
  const ratio = sourceSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(monoSamples.length / ratio));
  const out = new Float32Array(outLength);

  if (ratio > 1) {
    // Area-averaging low-pass decimation prevents high-frequency aliasing into F0 band.
    const srcLen = monoSamples.length;
    for (let i = 0; i < outLength; i++) {
      const start = i * ratio;
      const end = Math.min(srcLen, (i + 1) * ratio);
      const iStart = Math.floor(start);
      const iEnd = Math.floor(end);
      if (iStart >= srcLen) break;
      if (iStart === iEnd) {
        out[i] = monoSamples[iStart];
      } else {
        let acc = monoSamples[iStart] * (1 - (start - iStart));
        for (let idx = iStart + 1; idx < iEnd && idx < srcLen; idx++) {
          acc += monoSamples[idx];
        }
        if (iEnd < srcLen && end > iEnd) {
          acc += monoSamples[iEnd] * (end - iEnd);
        }
        const span = Math.max(1e-6, end - start);
        out[i] = acc / span;
      }
    }
  } else {
    // Linear interpolation upsampling for < 16 kHz clips.
    const last = monoSamples.length - 1;
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.min(last, Math.floor(pos));
      const next = Math.min(last, idx + 1);
      const frac = pos - idx;
      out[i] = monoSamples[idx] * (1 - frac) + monoSamples[next] * frac;
    }
  }
  return out;
}

export async function resampleAudioBufferTo16kMono(audioBuffer, OfflineCtx = globalThis.OfflineAudioContext) {
  if (audioBuffer.sampleRate === TARGET_SAMPLE_RATE && audioBuffer.numberOfChannels === 1) {
    return new Float32Array(audioBuffer.getChannelData(0));
  }
  if (typeof OfflineCtx === "function" && audioBuffer.duration > 0) {
    try {
      const targetLength = Math.max(1, Math.ceil(audioBuffer.duration * TARGET_SAMPLE_RATE));
      const offline = new OfflineCtx(1, targetLength, TARGET_SAMPLE_RATE);
      const src = offline.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      return new Float32Array(rendered.getChannelData(0));
    } catch {
      // Fall back to deterministic area-averaging resampler below.
    }
  }
  return resampleMonoTo16k(mixAudioBufferToMono(audioBuffer), audioBuffer.sampleRate);
}

export async function bootDebugInspector(options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis.window ?? globalThis;
  const wasmBytes = options.wasmBytes;
  const nowFn = options.now ?? (() => performance.now());

  const byId = id => {
    const node = doc.getElementById(id);
    if (!node) throw new Error(`Missing required DOM element #${id}`);
    return node;
  };

  const els = {
    errorBanner: byId("error-banner"),
    btnStartMic: byId("btn-start-mic"),
    btnStopMic: byId("btn-stop-mic"),
    micDeviceSelect: byId("mic-device-select"),
    btnRefreshDevices: byId("btn-refresh-devices"),
    chkRawMic: byId("chk-raw-mic"),
    micTrackInfo: byId("mic-track-info"),

    meterSource: byId("meter-source"),
    meterRmsDb: byId("meter-rms-db"),
    meterRmsLin: byId("meter-rms-lin"),
    meterRmsBar: byId("meter-rms-bar"),
    meterRmsAscii: byId("meter-rms-ascii"),
    meterPeakDb: byId("meter-peak-db"),
    meterPeakLin: byId("meter-peak-lin"),
    meterPeakBar: byId("meter-peak-bar"),
    meterPeakHoldDb: byId("meter-peak-hold-db"),
    btnResetPeak: byId("btn-reset-peak"),

    fileInput: byId("file-audio-input"),
    btnPlayFile: byId("btn-play-file"),
    btnStopFile: byId("btn-stop-file"),
    chkFilePlayback: byId("chk-file-playback"),
    fileStatus: byId("file-status"),

    btnInjectLaugh: byId("btn-inject-laugh"),
    btnInjectSnicker: byId("btn-inject-snicker"),
    btnInjectSigh: byId("btn-inject-sigh"),
    btnInjectSpike: byId("btn-inject-spike"),
    btnResetCalibration: byId("btn-reset-calibration"),
    injectStatus: byId("inject-status"),

    cfgExecutionMode: byId("cfg-execution-mode"),
    cfgTargetVoicedMs: byId("cfg-target-voiced-ms"),
    cfgLogKappa: byId("cfg-log-kappa"),
    cfgAttackTauMs: byId("cfg-attack-tau-ms"),
    cfgReleaseTauMs: byId("cfg-release-tau-ms"),
    cfgMaxSlew: byId("cfg-max-slew"),
    btnApplyConfig: byId("btn-apply-config"),
    btnResetConfig: byId("btn-reset-config"),
    configStatus: byId("config-status"),

    telMode: byId("tel-mode"),
    telPeers: byId("tel-peers"),
    telFrameUs: byId("tel-frame-us"),
    telFrameMs: byId("tel-frame-ms"),
    telInferUs: byId("tel-infer-us"),
    telInferMs: byId("tel-infer-ms"),
    telTicks: byId("tel-ticks"),
    telHz: byId("tel-hz"),

    calStatus: byId("cal-status"),
    calRoom: byId("cal-room"),
    calProgress: byId("cal-progress"),
    calProgressBar: byId("cal-progress-bar"),
    calProgressAscii: byId("cal-progress-ascii"),
    calVoicedMs: byId("cal-voiced-ms"),
    calWeight: byId("cal-weight"),
    calBasePitch: byId("cal-base-pitch"),

    emoRawVal: byId("emo-raw-val"),
    emoRawValBar: byId("emo-raw-val-bar"),
    emoRawValAscii: byId("emo-raw-val-ascii"),
    emoRawAro: byId("emo-raw-aro"),
    emoRawAroBar: byId("emo-raw-aro-bar"),
    emoRawAroAscii: byId("emo-raw-aro-ascii"),
    emoRawDom: byId("emo-raw-dom"),
    emoRawDomBar: byId("emo-raw-dom-bar"),
    emoRawDomAscii: byId("emo-raw-dom-ascii"),

    emoCalVal: byId("emo-cal-val"),
    emoCalValBar: byId("emo-cal-val-bar"),
    emoCalValAscii: byId("emo-cal-val-ascii"),
    emoCalAro: byId("emo-cal-aro"),
    emoCalAroBar: byId("emo-cal-aro-bar"),
    emoCalAroAscii: byId("emo-cal-aro-ascii"),
    emoCalDom: byId("emo-cal-dom"),
    emoCalDomBar: byId("emo-cal-dom-bar"),
    emoCalDomAscii: byId("emo-cal-dom-ascii"),

    proSpeaking: byId("pro-speaking"),
    proVad: byId("pro-vad"),
    proVadBar: byId("pro-vad-bar"),
    proVadAscii: byId("pro-vad-ascii"),
    proPitch: byId("pro-pitch"),
    proFlat: byId("pro-flat"),
    proFlatBar: byId("pro-flat-bar"),
    proFlatAscii: byId("pro-flat-ascii"),
    proJitter: byId("pro-jitter"),
    proJitterBar: byId("pro-jitter-bar"),
    proJitterAscii: byId("pro-jitter-ascii"),
    proSigh: byId("pro-sigh"),
    proSighBar: byId("pro-sigh-bar"),
    proSighAscii: byId("pro-sigh-ascii"),
    proLaugh: byId("pro-laugh"),
    proLaughBar: byId("pro-laugh-bar"),
    proLaughAscii: byId("pro-laugh-ascii"),

    atmMood: byId("atm-mood"),
    atmConf: byId("atm-conf"),
    atmConfBar: byId("atm-conf-bar"),
    atmVal: byId("atm-val"),
    atmValBar: byId("atm-val-bar"),
    atmAro: byId("atm-aro"),
    atmAroBar: byId("atm-aro-bar"),
    instTension: byId("inst-tension"),
    atmTension: byId("atm-tension"),
    diffTension: byId("diff-tension"),
    atmTensionBar: byId("atm-tension-bar"),
    instHarmony: byId("inst-harmony"),
    atmHarmony: byId("atm-harmony"),
    diffHarmony: byId("diff-harmony"),
    atmHarmonyBar: byId("atm-harmony-bar"),
    instSilence: byId("inst-silence"),
    atmSilence: byId("atm-silence"),
    diffSilence: byId("diff-silence"),
    atmSilenceBar: byId("atm-silence-bar"),
    atmThermal: byId("atm-thermal"),
    atmThermalBar: byId("atm-thermal-bar"),
    atmDomImb: byId("atm-domimb"),
    atmDomImbBar: byId("atm-domimb-bar"),
    instMiasma: byId("inst-miasma"),
    atmMiasma: byId("atm-miasma"),
    diffMiasma: byId("diff-miasma"),
    atmMiasmaBar: byId("atm-miasma-bar"),

    btnFreezeJson: byId("btn-freeze-json"),
    btnCopyJson: byId("btn-copy-json"),
    jsonStatus: byId("json-status"),
    rawJson: byId("raw-json"),
  };

  const setText = (el, text) => {
    const str = String(text);
    if (el.textContent !== str) el.textContent = str;
  };

  function setError(message) {
    if (!message) {
      els.errorBanner.classList.remove("visible");
      setText(els.errorBanner, "");
      return;
    }
    els.errorBanner.classList.add("visible");
    setText(els.errorBanner, `ERROR: ${message}`);
  }

  // State
  let engine = null;
  let unsubscribe = null;
  let currentExecutionMode = DEFAULT_CONFIG.executionMode;
  let disposed = false;

  // Monotonic timestamp tracker aligned with performance.now()
  let lastEngineTs = 0;
  function monotonicTs(candidate = nowFn()) {
    lastEngineTs = Math.max(lastEngineTs, candidate);
    return lastEngineTs;
  }

  // Snapshot telemetry state
  let snapshotTickCount = 0;
  const tickWallTimes = [];
  let latestSnapshot = null;
  let jsonFrozen = false;

  // Input meter state
  let peakHoldDb = -100;
  let audioCtx = null;
  let micStream = null;
  let micSourceNode = null;
  let micAnalyser = null;
  let micAnalyserBuf = null;
  let micMeterTimer = null;

  // Decoded audio file state
  let loadedFileMeta = null; // { name, decodedBuffer, pcm16k }
  let fileStreamTimer = null;
  let filePlaybackSource = null;
  let filePlaybackGain = null;

  // Injection timers
  let activeEventTimer = null;
  let activeSpikeTimer = null;

  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctor = win.AudioContext || win.webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio API AudioContext is unavailable in this environment.");
      audioCtx = new Ctor();
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function dbToMeter01(db) {
    // Map [-60 dBFS .. 0 dBFS] -> [0 .. 1]
    return Math.max(0, Math.min(1, (db + 60) / 60));
  }

  function renderLevelMeter(metrics, sourceLabel) {
    if (metrics.peakDb > peakHoldDb) {
      peakHoldDb = metrics.peakDb;
    }
    const rmsNorm = dbToMeter01(metrics.rmsDb);
    const peakNorm = dbToMeter01(metrics.peakDb);
    setText(els.meterSource, sourceLabel);
    setText(els.meterRmsDb, `${metrics.rmsDb.toFixed(2)} dBFS`);
    setText(els.meterRmsLin, format4(metrics.rms));
    els.meterRmsBar.value = rmsNorm;
    setText(els.meterRmsAscii, asciiBar01(rmsNorm, 20));

    setText(els.meterPeakDb, `${metrics.peakDb.toFixed(2)} dBFS`);
    setText(els.meterPeakLin, format4(metrics.peak));
    els.meterPeakBar.value = peakNorm;
    setText(els.meterPeakHoldDb, `${peakHoldDb.toFixed(2)} dBFS`);
  }

  function readUiConfig() {
    const readPositive = (input, fallback, minVal) => {
      const num = Number(input.value);
      if (!Number.isFinite(num) || num < minVal) {
        input.value = String(fallback);
        return fallback;
      }
      return num;
    };
    const executionMode = els.cfgExecutionMode.value === "worker" ? "worker" : "main";
    const targetVoicedMs = readPositive(els.cfgTargetVoicedMs, DEFAULT_CONFIG.targetVoicedMs, 100);
    const logCompressionKappa = readPositive(els.cfgLogKappa, DEFAULT_CONFIG.logCompressionKappa, 0.05);
    const attackTauMs = readPositive(els.cfgAttackTauMs, DEFAULT_CONFIG.attackTauMs, 1);
    const releaseTauMs = readPositive(els.cfgReleaseTauMs, DEFAULT_CONFIG.releaseTauMs, 1);
    const maxSlewPerSec = readPositive(els.cfgMaxSlew, DEFAULT_CONFIG.maxSlewPerSec, 0.001);
    return {
      executionMode,
      engineConfig: {
        emitIntervalMs: 100,
        calibration: {
          provisionalVoicedMs: Math.min(2500, targetVoicedMs),
          targetVoicedMs,
        },
        smoothing: {
          logCompressionKappa,
          attackTauMs,
          releaseTauMs,
          maxSlewPerSec,
        },
      },
    };
  }

  function renderSnapshot(snapshot) {
    latestSnapshot = snapshot;
    const now = nowFn();
    snapshotTickCount++;
    tickWallTimes.push(now);
    while (tickWallTimes.length > 1 && now - tickWallTimes[0] > 2000) {
      tickWallTimes.shift();
    }
    const effectiveHz = tickWallTimes.length >= 2
      ? ((tickWallTimes.length - 1) * 1000) / Math.max(1, tickWallTimes[tickWallTimes.length - 1] - tickWallTimes[0])
      : 0;

    const actualMode = currentExecutionMode === "worker"
      ? `worker (${engine?.executionMode ?? "worker"})`
      : "main";
    setText(els.telMode, actualMode);
    setText(els.telPeers, `peers=${snapshot.peerCount} active=${snapshot.activeSpeakerCount}`);

    const frameUs = snapshot.telemetry.wasmFrameProcessTimeUs;
    const inferUs = snapshot.telemetry.wasmInferenceTimeUs;
    setText(els.telFrameUs, `${format4(frameUs)} us`);
    setText(els.telFrameMs, `${format4(frameUs / 1000)} ms / 20ms frame`);
    setText(els.telInferUs, `${format4(inferUs)} us`);
    setText(els.telInferMs, `${format4(inferUs / 1000)} ms (wav2small)`);
    setText(els.telTicks, String(snapshotTickCount));
    setText(els.telHz, `${effectiveHz.toFixed(2)} Hz (ts=${snapshot.timestampMs.toFixed(1)} ms)`);

    const selfPeer = snapshot.peers.find(p => p.peerId === PEER_ID) ?? snapshot.peers[0];
    if (selfPeer) {
      const cal = selfPeer.calibration;
      const targetMs = Number(els.cfgTargetVoicedMs.value) || DEFAULT_CONFIG.targetVoicedMs;
      const provisionalMs = Math.min(2500, targetMs);
      const p = cal.progress;
      const smoothWeight = cal.voicedDurationMs >= provisionalMs ? p * p * (3 - 2 * p) : 0;

      setText(els.calStatus, cal.status);
      setText(els.calRoom, `allCalibrated=${snapshot.roomCalibration.allCalibrated}`);
      setText(els.calProgress, format4(cal.progress));
      els.calProgressBar.value = cal.progress;
      setText(els.calProgressAscii, asciiBar01(cal.progress, 16));
      setText(els.calVoicedMs, `${format4(cal.voicedDurationMs)} ms`);
      setText(els.calWeight, `smoothstep w(p)=${format4(smoothWeight)}`);
      setText(els.calBasePitch, cal.baselinePitchHz === null ? "null" : `${format4(cal.baselinePitchHz)} Hz`);

      const emo = selfPeer.emotion;
      setText(els.emoRawVal, format4(emo.rawValence01));
      els.emoRawValBar.value = emo.rawValence01;
      setText(els.emoRawValAscii, asciiBar01(emo.rawValence01, 10));

      setText(els.emoRawAro, format4(emo.rawArousal01));
      els.emoRawAroBar.value = emo.rawArousal01;
      setText(els.emoRawAroAscii, asciiBar01(emo.rawArousal01, 10));

      setText(els.emoRawDom, format4(emo.rawDominance01));
      els.emoRawDomBar.value = emo.rawDominance01;
      setText(els.emoRawDomAscii, asciiBar01(emo.rawDominance01, 10));

      setText(els.emoCalVal, formatSigned4(emo.valence));
      els.emoCalValBar.value = 1 + emo.valence;
      setText(els.emoCalValAscii, asciiBarSigned(emo.valence, 5));

      setText(els.emoCalAro, formatSigned4(emo.arousal));
      els.emoCalAroBar.value = 1 + emo.arousal;
      setText(els.emoCalAroAscii, asciiBarSigned(emo.arousal, 5));

      setText(els.emoCalDom, formatSigned4(emo.dominance));
      els.emoCalDomBar.value = 1 + emo.dominance;
      setText(els.emoCalDomAscii, asciiBarSigned(emo.dominance, 5));

      const pro = selfPeer.prosody;
      setText(els.proSpeaking, String(selfPeer.isSpeaking));
      setText(els.proVad, format4(selfPeer.vadProbability));
      els.proVadBar.value = selfPeer.vadProbability;
      setText(els.proVadAscii, asciiBar01(selfPeer.vadProbability, 12));

      setText(els.proPitch, pro.pitchHz === null ? "null" : `${format4(pro.pitchHz)} Hz`);

      setText(els.proFlat, format4(pro.intonationFlatness));
      els.proFlatBar.value = pro.intonationFlatness;
      setText(els.proFlatAscii, asciiBar01(pro.intonationFlatness, 12));

      setText(els.proJitter, format4(pro.vocalJitter));
      els.proJitterBar.value = pro.vocalJitter;
      setText(els.proJitterAscii, asciiBar01(pro.vocalJitter, 12));

      setText(els.proSigh, format4(pro.sighBreathiness));
      els.proSighBar.value = pro.sighBreathiness;
      setText(els.proSighAscii, asciiBar01(pro.sighBreathiness, 12));

      setText(els.proLaugh, format4(pro.forcedLaughScore));
      els.proLaughBar.value = pro.forcedLaughScore;
      setText(els.proLaughAscii, asciiBar01(pro.forcedLaughScore, 12));
    }

    const atm = snapshot.atmosphere;
    const inst = snapshot.instantLogMetrics;
    setText(els.atmMood, atm.moodLabel);
    setText(els.atmConf, format4(atm.confidence));
    els.atmConfBar.value = atm.confidence;

    setText(els.atmVal, formatSigned4(atm.valence));
    els.atmValBar.value = 1 + atm.valence;
    setText(els.atmAro, formatSigned4(atm.arousal));
    els.atmAroBar.value = 1 + atm.arousal;

    setText(els.instTension, format4(inst.tension));
    setText(els.atmTension, format4(atm.tension));
    setText(els.diffTension, formatSigned4(inst.tension - atm.tension));
    els.atmTensionBar.value = atm.tension;

    setText(els.instHarmony, format4(inst.forcedHarmony));
    setText(els.atmHarmony, format4(atm.forcedHarmony));
    setText(els.diffHarmony, formatSigned4(inst.forcedHarmony - atm.forcedHarmony));
    els.atmHarmonyBar.value = atm.forcedHarmony;

    setText(els.instSilence, format4(inst.awkwardSilence));
    setText(els.atmSilence, format4(atm.awkwardSilence));
    setText(els.diffSilence, formatSigned4(inst.awkwardSilence - atm.awkwardSilence));
    els.atmSilenceBar.value = atm.awkwardSilence;

    setText(els.atmThermal, format4(atm.thermalGap));
    els.atmThermalBar.value = atm.thermalGap;

    setText(els.atmDomImb, format4(atm.dominanceImbalance));
    els.atmDomImbBar.value = atm.dominanceImbalance;

    setText(els.instMiasma, format4(inst.miasma));
    setText(els.atmMiasma, format4(atm.miasma));
    setText(els.diffMiasma, formatSigned4(inst.miasma - atm.miasma));
    els.atmMiasmaBar.value = atm.miasma;

    if (!jsonFrozen) {
      setText(els.rawJson, JSON.stringify(snapshot, null, 2));
    }
  }

  async function readFreshSnapshot(ts) {
    if (!engine) return null;
    if (typeof engine.syncSnapshot === "function") {
      return await engine.syncSnapshot(ts);
    }
    return engine.getSnapshot(ts);
  }

  let swapGeneration = 0;
  async function initOrSwapEngine(mode, engineConfig) {
    const generation = ++swapGeneration;
    const previousEngine = engine;
    unsubscribe?.();
    unsubscribe = null;
    if (previousEngine) {
      if (micStream) {
        try {
          previousEngine.detachMediaStream(PEER_ID);
        } catch {}
      }
      previousEngine.dispose();
      engine = null;
    }

    currentExecutionMode = mode;
    lastEngineTs = 0;
    const nextEngine = mode === "worker"
      ? createWorkerAtmosphereEngine(engineConfig, wasmBytes)
      : createAtmosphereEngine(engineConfig, wasmBytes);

    try {
      await nextEngine.init();
    } catch (error) {
      nextEngine.dispose();
      if (disposed || generation !== swapGeneration) return;
      throw error;
    }
    if (disposed || generation !== swapGeneration) {
      nextEngine.dispose();
      return;
    }
    nextEngine.registerPeer({
      peerId: PEER_ID,
      role: "self",
      disableBrowserAudioProcessing: false,
    });
    engine = nextEngine;

    if (micStream) {
      engine.attachMediaStream(PEER_ID, micStream, "self");
    }

    unsubscribe = engine.subscribe(snapshot => renderSnapshot(snapshot));
    const initial = await readFreshSnapshot(0);
    if (disposed || generation !== swapGeneration) return;
    if (initial) renderSnapshot(initial);
    updateConfigStatusLine(engineConfig);
  }

  function updateConfigStatusLine(engineConfig) {
    const c = engineConfig.calibration;
    const s = engineConfig.smoothing;
    const actual = currentExecutionMode === "worker"
      ? `worker (${engine?.executionMode ?? "worker"})`
      : "main";
    setText(
      els.configStatus,
      `Active: mode=${actual} | targetVoicedMs=${c.targetVoicedMs} (provisional=${c.provisionalVoicedMs}) | kappa=${s.logCompressionKappa} | attack=${s.attackTauMs}ms | release=${s.releaseTauMs}ms | maxSlew=${s.maxSlewPerSec}/s`,
    );
  }

  async function applyRuntimeConfig() {
    setError("");
    try {
      const { executionMode, engineConfig } = readUiConfig();
      if (!engine || executionMode !== currentExecutionMode) {
        await initOrSwapEngine(executionMode, engineConfig);
      } else {
        engine.configure(engineConfig);
        updateConfigStatusLine(engineConfig);
        const snap = await readFreshSnapshot();
        if (snap) renderSnapshot(snap);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // Device enumeration
  async function refreshAudioDevices() {
    const mediaDevices = win.navigator?.mediaDevices;
    if (!mediaDevices?.enumerateDevices) return;
    try {
      const devices = await mediaDevices.enumerateDevices();
      const inputs = devices.filter(d => d.kind === "audioinput");
      const previousValue = els.micDeviceSelect.value;
      els.micDeviceSelect.innerHTML = "";
      const defaultOpt = doc.createElement("option");
      defaultOpt.value = "";
      defaultOpt.textContent = "Default Audio Input";
      els.micDeviceSelect.appendChild(defaultOpt);

      inputs.forEach((dev, idx) => {
        if (!dev.deviceId) return;
        const opt = doc.createElement("option");
        opt.value = dev.deviceId;
        opt.textContent = dev.label || `Audio Input #${idx + 1} (${dev.deviceId.slice(0, 8)})`;
        els.micDeviceSelect.appendChild(opt);
      });

      if (previousValue && inputs.some(d => d.deviceId === previousValue)) {
        els.micDeviceSelect.value = previousValue;
      }
    } catch (err) {
      setError(`enumerateDevices failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function stopMicMeter() {
    if (micMeterTimer !== null) {
      clearInterval(micMeterTimer);
      micMeterTimer = null;
    }
    if (micSourceNode) {
      try {
        micSourceNode.disconnect();
      } catch {}
      micSourceNode = null;
    }
    micAnalyser = null;
    micAnalyserBuf = null;
  }

  function startMicMeter(stream) {
    stopMicMeter();
    const ctx = ensureAudioContext();
    micSourceNode = ctx.createMediaStreamSource(stream);
    micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 1024;
    micAnalyserBuf = new Float32Array(micAnalyser.fftSize);
    micSourceNode.connect(micAnalyser);

    micMeterTimer = setInterval(() => {
      if (!micAnalyser || !micAnalyserBuf) return;
      micAnalyser.getFloatTimeDomainData(micAnalyserBuf);
      renderLevelMeter(computeLevelMetrics(micAnalyserBuf), "mic");
    }, 50);
  }

  function buildMicConstraints() {
    const raw = Boolean(els.chkRawMic.checked);
    const deviceId = els.micDeviceSelect.value;
    const baseAudio = raw
      ? { ...microphoneConstraints().audio }
      : { channelCount: 1, noiseSuppression: true, autoGainControl: true };
    if (deviceId) {
      baseAudio.deviceId = { exact: deviceId };
    }
    return { audio: baseAudio };
  }

  function stopMic() {
    stopMicMeter();
    if (micStream) {
      try {
        engine?.detachMediaStream(PEER_ID);
      } catch {}
      micStream.getTracks().forEach(t => t.stop());
      micStream = null;
    }
    els.btnStartMic.disabled = false;
    els.btnStopMic.disabled = true;
    setText(els.micTrackInfo, "Mic: stopped");
    if (!fileStreamTimer) {
      renderLevelMeter({ rms: 0, peak: 0, rmsDb: -100, peakDb: -100 }, "idle");
    }
  }

  async function startMic() {
    setError("");
    stopFileStream();
    const mediaDevices = win.navigator?.mediaDevices;
    if (!mediaDevices?.getUserMedia) {
      setError("navigator.mediaDevices.getUserMedia unavailable (use localhost or HTTPS).");
      return;
    }
    els.btnStartMic.disabled = true;
    try {
      ensureAudioContext();
      const constraints = buildMicConstraints();
      const stream = await mediaDevices.getUserMedia(constraints);
      if (disposed || !engine) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) {
        stream.getTracks().forEach(t => t.stop());
        throw new Error("Captured MediaStream has no audio track.");
      }
      const raw = Boolean(els.chkRawMic.checked);
      try {
        await track.applyConstraints({ noiseSuppression: !raw, autoGainControl: !raw });
      } catch {}

      micStream = stream;
      track.addEventListener("ended", () => {
        if (micStream === stream) stopMic();
      });

      await refreshAudioDevices();
      const settings = typeof track.getSettings === "function" ? track.getSettings() : {};
      if (settings.deviceId && Array.from(els.micDeviceSelect.options).some(o => o.value === settings.deviceId)) {
        els.micDeviceSelect.value = settings.deviceId;
      }

      engine.attachMediaStream(PEER_ID, stream, "self");
      startMicMeter(stream);

      els.btnStartMic.disabled = true;
      els.btnStopMic.disabled = false;
      setText(
        els.micTrackInfo,
        `Mic: LIVE | label="${track.label || "microphone"}" | sampleRate=${settings.sampleRate ?? "?"}Hz | noiseSuppression=${settings.noiseSuppression ?? !raw} | autoGainControl=${settings.autoGainControl ?? !raw}`,
      );
    } catch (err) {
      stopMic();
      setError(`Start Mic failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // File decoding & 20ms 16kHz mono streaming
  function stopFilePlaybackAudio() {
    if (filePlaybackSource) {
      try {
        filePlaybackSource.stop();
      } catch {}
      try {
        filePlaybackSource.disconnect();
      } catch {}
      filePlaybackSource = null;
    }
    if (filePlaybackGain) {
      try {
        filePlaybackGain.disconnect();
      } catch {}
      filePlaybackGain = null;
    }
  }

  function stopFileStream(completed = false) {
    if (fileStreamTimer !== null) {
      clearInterval(fileStreamTimer);
      fileStreamTimer = null;
    }
    stopFilePlaybackAudio();
    els.btnStopFile.disabled = true;
    els.btnPlayFile.disabled = !loadedFileMeta;
    if (loadedFileMeta && !completed) {
      const durSec = (loadedFileMeta.pcm16k.length / TARGET_SAMPLE_RATE).toFixed(2);
      setText(
        els.fileStatus,
        `File stopped: "${loadedFileMeta.name}" (${durSec}s @ 16000Hz mono, ${Math.ceil(loadedFileMeta.pcm16k.length / FRAME_SAMPLES)} frames ready)`,
      );
    }
    if (!micStream) {
      renderLevelMeter({ rms: 0, peak: 0, rmsDb: -100, peakDb: -100 }, "idle");
    }
  }

  function startDecodedPcmStream(meta) {
    if (!engine) return;
    stopMic();
    stopFileStream();

    const { name, decodedBuffer, pcm16k } = meta;
    const totalFrames = Math.ceil(pcm16k.length / FRAME_SAMPLES);
    if (totalFrames === 0) {
      setText(els.fileStatus, `File "${name}" contains 0 audio samples.`);
      return;
    }

    if (decodedBuffer && audioCtx) {
      try {
        ensureAudioContext();
        filePlaybackGain = audioCtx.createGain();
        filePlaybackGain.gain.value = els.chkFilePlayback.checked ? 1 : 0;
        filePlaybackSource = audioCtx.createBufferSource();
        filePlaybackSource.buffer = decodedBuffer;
        filePlaybackSource.connect(filePlaybackGain).connect(audioCtx.destination);
        filePlaybackSource.start(0);
      } catch {
        stopFilePlaybackAudio();
      }
    }

    const startWall = nowFn();
    const baseEngineTs = monotonicTs(startWall);
    const frameBuf = new Float32Array(FRAME_SAMPLES);
    let frameIndex = 0;

    els.btnStopFile.disabled = false;
    els.btnPlayFile.disabled = false;

    const pushDueFrames = () => {
      if (!engine) {
        stopFileStream();
        return;
      }
      const elapsedMs = Math.max(0, nowFn() - startWall);
      const targetFrame = Math.min(totalFrames, Math.floor(elapsedMs / FRAME_DURATION_MS) + 1);

      while (frameIndex < targetFrame) {
        const sampleOffset = frameIndex * FRAME_SAMPLES;
        frameBuf.fill(0);
        const end = Math.min(pcm16k.length, sampleOffset + FRAME_SAMPLES);
        frameBuf.set(pcm16k.subarray(sampleOffset, end));
        const ts = monotonicTs(baseEngineTs + (frameIndex + 1) * FRAME_DURATION_MS);
        engine.pushPcm16k(PEER_ID, frameBuf, ts);
        frameIndex++;
      }

      renderLevelMeter(computeLevelMetrics(frameBuf), "audio-file");
      const curSec = ((frameIndex * FRAME_SAMPLES) / TARGET_SAMPLE_RATE).toFixed(2);
      const totSec = (pcm16k.length / TARGET_SAMPLE_RATE).toFixed(2);
      setText(
        els.fileStatus,
        `Streaming "${name}": ${curSec}s / ${totSec}s (frame ${frameIndex} / ${totalFrames}, 320 samples @ 16kHz)`,
      );

      if (frameIndex >= totalFrames) {
        stopFileStream(true);
        setText(
          els.fileStatus,
          `Completed "${name}": ${totSec}s (${totalFrames} x 20ms frames pushed to peerId="self")`,
        );
      }
    };

    pushDueFrames();
    if (frameIndex < totalFrames) {
      fileStreamTimer = setInterval(pushDueFrames, FRAME_DURATION_MS);
    }
  }

  async function loadAndStreamAudioFile(file) {
    setError("");
    stopFileStream();
    setText(els.fileStatus, `Decoding "${file.name}"...`);
    try {
      const ctx = ensureAudioContext();
      const arrayBuffer = await file.arrayBuffer();
      const decodedBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const pcm16k = await resampleAudioBufferTo16kMono(decodedBuffer, win.OfflineAudioContext);
      loadedFileMeta = {
        name: file.name,
        decodedBuffer,
        pcm16k,
        origRate: decodedBuffer.sampleRate,
        origChannels: decodedBuffer.numberOfChannels,
      };
      els.btnPlayFile.disabled = false;
      setText(
        els.fileStatus,
        `Decoded "${file.name}": ${decodedBuffer.sampleRate}Hz ${decodedBuffer.numberOfChannels}ch -> 16000Hz mono (${pcm16k.length} samples). Starting 20ms frame stream...`,
      );
      startDecodedPcmStream(loadedFileMeta);
    } catch (err) {
      els.btnPlayFile.disabled = !loadedFileMeta;
      setError(`Audio file decode failed: ${err instanceof Error ? err.message : String(err)}`);
      setText(els.fileStatus, `Decode failed for "${file.name}".`);
    }
  }

  // Paralinguistic Event Injection (400ms = 20 x 20ms ticks)
  function injectParalinguisticBurst(label, scores, durationMs = 400) {
    if (!engine) return Promise.resolve();
    setError("");
    if (activeEventTimer !== null) {
      clearInterval(activeEventTimer);
      activeEventTimer = null;
    }

    const totalTicks = Math.max(1, Math.round(durationMs / FRAME_DURATION_MS));
    const silentCarrier = new Float32Array(FRAME_SAMPLES);
    const baseTs = monotonicTs(lastEngineTs > 0 ? Math.max(nowFn(), lastEngineTs) : nowFn());
    let tick = 0;

    return new Promise(resolve => {
      const step = () => {
        if (!engine || disposed) {
          if (activeEventTimer !== null) clearInterval(activeEventTimer);
          activeEventTimer = null;
          resolve();
          return;
        }
        tick++;
        const liveExternalStream = Boolean(micStream) || fileStreamTimer !== null;
        const ts = monotonicTs(liveExternalStream ? nowFn() : baseTs + tick * FRAME_DURATION_MS);
        engine.pushParalinguisticEvents(PEER_ID, scores, ts);
        // When neither mic nor file stream is pushing PCM frames, push a 20ms silent carrier frame
        // so WASM Engine::push advances the clock and integrates the paralinguistic event window.
        if (!liveExternalStream) {
          engine.pushPcm16k(PEER_ID, silentCarrier, ts);
        }
        const selfCal = latestSnapshot?.peers?.[0]?.calibration;
        const calNote = selfCal && selfCal.voicedDurationMs < Math.min(2500, Number(els.cfgTargetVoicedMs.value) || 8000)
          ? " (note: peer uncalibrated -> smoothstep w(p)=0 dampens prosody until provisionalVoicedMs)"
          : "";
        setText(
          els.injectStatus,
          `Injecting ${label}: ${tick * FRAME_DURATION_MS}ms / ${durationMs}ms${calNote}`,
        );

        if (tick >= totalTicks) {
          if (activeEventTimer !== null) clearInterval(activeEventTimer);
          activeEventTimer = null;
          void readFreshSnapshot(ts).then(snap => {
            if (snap) renderSnapshot(snap);
            setText(
              els.injectStatus,
              `Injected ${label} (${durationMs}ms) -> sighBreathiness=${format4(snap?.peers?.[0]?.prosody.sighBreathiness ?? 0)}, forcedLaughScore=${format4(snap?.peers?.[0]?.prosody.forcedLaughScore ?? 0)}${calNote}`,
            );
            resolve();
          });
        }
      };

      step();
      if (tick < totalTicks) {
        activeEventTimer = setInterval(step, FRAME_DURATION_MS);
      }
    });
  }

  // 200ms Full-Scale Noise Spike Injection (10 x 20ms = 3200 samples @ +-1.0)
  async function injectNoiseSpike200ms() {
    if (!engine) return null;
    setError("");
    if (activeSpikeTimer !== null) {
      clearInterval(activeSpikeTimer);
      activeSpikeTimer = null;
    }

    const totalFrames = 10; // 10 * 20ms = 200ms
    const spikeFrame = new Float32Array(FRAME_SAMPLES);
    let seed = 0x9e3779b9;
    let nextFrame = 0;
    let inFlight = false;

    els.btnInjectSpike.disabled = true;
    const baseTs = monotonicTs(lastEngineTs > 0 ? Math.max(nowFn(), lastEngineTs) : nowFn());
    const baselineSnap = await readFreshSnapshot(baseTs);
    const baseTension = baselineSnap?.atmosphere.tension ?? 0;
    const baseMiasma = baselineSnap?.atmosphere.miasma ?? 0;
    let maxDeltaTension = 0;
    let maxDeltaMiasma = 0;
    let peakInstTension = 0;
    let peakInstMiasma = 0;

    return new Promise(resolve => {
      const step = async () => {
        if (inFlight) return;
        if (!engine || disposed) {
          if (activeSpikeTimer !== null) clearInterval(activeSpikeTimer);
          activeSpikeTimer = null;
          els.btnInjectSpike.disabled = false;
          resolve(null);
          return;
        }
        inFlight = true;
        try {
          while (nextFrame < totalFrames) {
            nextFrame++;
            if (nextFrame >= totalFrames && activeSpikeTimer !== null) {
              clearInterval(activeSpikeTimer);
              activeSpikeTimer = null;
            }
            for (let i = 0; i < FRAME_SAMPLES; i++) {
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              spikeFrame[i] = (seed >>> 31) === 0 ? 1.0 : -1.0;
            }
            const ts = monotonicTs(baseTs + nextFrame * FRAME_DURATION_MS);
            engine.pushPcm16k(PEER_ID, spikeFrame, ts);
            renderLevelMeter(computeLevelMetrics(spikeFrame), "spike-0dBFS");

            const snap = await readFreshSnapshot(ts);
            if (snap) {
              renderSnapshot(snap);
              maxDeltaTension = Math.max(maxDeltaTension, Math.abs(snap.atmosphere.tension - baseTension));
              maxDeltaMiasma = Math.max(maxDeltaMiasma, Math.abs(snap.atmosphere.miasma - baseMiasma));
              peakInstTension = Math.max(peakInstTension, snap.instantLogMetrics.tension);
              peakInstMiasma = Math.max(peakInstMiasma, snap.instantLogMetrics.miasma);
            }

            if (nextFrame >= totalFrames) {
              els.btnInjectSpike.disabled = false;
              const passed = Math.max(maxDeltaTension, maxDeltaMiasma) < 0.035;
              const summary = {
                maxDeltaTension,
                maxDeltaMiasma,
                peakInstTension,
                peakInstMiasma,
                passed,
              };
              setText(
                els.injectStatus,
                `200ms Full-Scale Noise Spike: max |dTension|=${format4(maxDeltaTension)}, max |dMiasma|=${format4(maxDeltaMiasma)} (${passed ? "< 0.0350 PASS" : ">= 0.0350"}) | peak instantLog tension=${format4(peakInstTension)}, miasma=${format4(peakInstMiasma)}`,
              );
              resolve(summary);
              return;
            }
            // Yield one 20ms interval per frame so UI table ticks remain observable live
            break;
          }
        } finally {
          inFlight = false;
        }
      };

      void step();
      activeSpikeTimer = setInterval(() => {
        void step();
      }, FRAME_DURATION_MS);
    });
  }

  // Event Listeners
  els.btnStartMic.addEventListener("click", () => {
    void startMic();
  });
  els.btnStopMic.addEventListener("click", () => {
    stopMic();
  });
  els.btnRefreshDevices.addEventListener("click", () => {
    void refreshAudioDevices();
  });
  els.chkRawMic.addEventListener("change", () => {
    const track = micStream?.getAudioTracks?.()[0];
    if (!track) return;
    const raw = Boolean(els.chkRawMic.checked);
    void track.applyConstraints({ noiseSuppression: !raw, autoGainControl: !raw })
      .then(() => {
        const s = typeof track.getSettings === "function" ? track.getSettings() : {};
        setText(
          els.micTrackInfo,
          `Mic: LIVE | label="${track.label || "microphone"}" | sampleRate=${s.sampleRate ?? "?"}Hz | noiseSuppression=${s.noiseSuppression ?? !raw} | autoGainControl=${s.autoGainControl ?? !raw}`,
        );
      })
      .catch(() => {});
  });
  els.btnResetPeak.addEventListener("click", () => {
    peakHoldDb = -100;
    setText(els.meterPeakHoldDb, "-100.00 dBFS");
  });

  els.fileInput.addEventListener("change", () => {
    const file = els.fileInput.files?.[0];
    if (file) void loadAndStreamAudioFile(file);
  });
  els.btnPlayFile.addEventListener("click", () => {
    if (loadedFileMeta) startDecodedPcmStream(loadedFileMeta);
  });
  els.btnStopFile.addEventListener("click", () => {
    stopFileStream();
  });
  els.chkFilePlayback.addEventListener("change", () => {
    if (filePlaybackGain) {
      filePlaybackGain.gain.value = els.chkFilePlayback.checked ? 1 : 0;
    }
  });

  els.btnInjectLaugh.addEventListener("click", () => {
    void injectParalinguisticBurst("Laugh", { laughter: 0.95, snicker: 0, sigh: 0, throatClear: 0 }, 400);
  });
  els.btnInjectSnicker.addEventListener("click", () => {
    void injectParalinguisticBurst("Snicker", { laughter: 0, snicker: 0.95, sigh: 0, throatClear: 0 }, 400);
  });
  els.btnInjectSigh.addEventListener("click", () => {
    void injectParalinguisticBurst("Sigh", { laughter: 0, snicker: 0, sigh: 0.95, throatClear: 0 }, 400);
  });
  els.btnInjectSpike.addEventListener("click", () => {
    void injectNoiseSpike200ms();
  });
  els.btnResetCalibration.addEventListener("click", () => {
    if (!engine) return;
    lastEngineTs = 0;
    engine.resetCalibration(PEER_ID);
    void readFreshSnapshot(0).then(snap => {
      if (snap) renderSnapshot(snap);
      setText(els.injectStatus, "Calibration reset for peerId=\"self\".");
    });
  });

  for (const ctrl of [
    els.cfgExecutionMode,
    els.cfgTargetVoicedMs,
    els.cfgLogKappa,
    els.cfgAttackTauMs,
    els.cfgReleaseTauMs,
    els.cfgMaxSlew,
  ]) {
    ctrl.addEventListener("change", () => {
      void applyRuntimeConfig();
    });
  }
  els.btnApplyConfig.addEventListener("click", () => {
    void applyRuntimeConfig();
  });
  els.btnResetConfig.addEventListener("click", () => {
    els.cfgExecutionMode.value = DEFAULT_CONFIG.executionMode;
    els.cfgTargetVoicedMs.value = String(DEFAULT_CONFIG.targetVoicedMs);
    els.cfgLogKappa.value = String(DEFAULT_CONFIG.logCompressionKappa);
    els.cfgAttackTauMs.value = String(DEFAULT_CONFIG.attackTauMs);
    els.cfgReleaseTauMs.value = String(DEFAULT_CONFIG.releaseTauMs);
    els.cfgMaxSlew.value = String(DEFAULT_CONFIG.maxSlewPerSec);
    void applyRuntimeConfig();
  });

  els.btnFreezeJson.addEventListener("click", () => {
    jsonFrozen = !jsonFrozen;
    setText(els.btnFreezeJson, jsonFrozen ? "Resume JSON" : "Freeze JSON");
    setText(els.jsonStatus, jsonFrozen ? "FROZEN" : "Live updating");
    if (!jsonFrozen && latestSnapshot) {
      setText(els.rawJson, JSON.stringify(latestSnapshot, null, 2));
    }
  });

  els.btnCopyJson.addEventListener("click", async () => {
    const payload = els.rawJson.textContent || "{}";
    try {
      if (win.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(payload);
        setText(els.jsonStatus, jsonFrozen ? "FROZEN (Copied to clipboard)" : "Copied to clipboard");
      } else {
        const sel = win.getSelection?.();
        sel?.selectAllChildren?.(els.rawJson);
        setText(els.jsonStatus, "Selected JSON (clipboard API unavailable)");
      }
    } catch {
      setText(els.jsonStatus, "Clipboard copy blocked; select text manually");
    }
  });

  if (win.navigator?.mediaDevices?.addEventListener) {
    win.navigator.mediaDevices.addEventListener("devicechange", () => {
      void refreshAudioDevices();
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (activeEventTimer !== null) clearInterval(activeEventTimer);
    if (activeSpikeTimer !== null) clearInterval(activeSpikeTimer);
    activeEventTimer = activeSpikeTimer = null;
    stopFileStream();
    stopMic();
    unsubscribe?.();
    unsubscribe = null;
    engine?.dispose();
    engine = null;
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  }

  if (typeof win.addEventListener === "function") {
    win.addEventListener("pagehide", dispose);
  }

  await refreshAudioDevices();
  const initialCfg = readUiConfig();
  await initOrSwapEngine(initialCfg.executionMode, initialCfg.engineConfig);

  return {
    getEngine: () => engine,
    getLatestSnapshot: () => latestSnapshot,
    pushPcm16kSynchronously(pcm16k, startTimestampMs = 20) {
      if (!engine) throw new Error("Engine not initialized");
      const frame = new Float32Array(FRAME_SAMPLES);
      let ts = startTimestampMs;
      for (let off = 0; off < pcm16k.length; off += FRAME_SAMPLES) {
        frame.fill(0);
        frame.set(pcm16k.subarray(off, Math.min(pcm16k.length, off + FRAME_SAMPLES)));
        lastEngineTs = Math.max(lastEngineTs, ts);
        engine.pushPcm16k(PEER_ID, frame, ts);
        renderLevelMeter(computeLevelMetrics(frame), "pcm16k-direct");
        ts += FRAME_DURATION_MS;
      }
      return readFreshSnapshot(lastEngineTs).then(snap => {
        if (snap) renderSnapshot(snap);
        return snap;
      });
    },
    startDecodedPcmStream,
    injectParalinguisticBurst,
    injectNoiseSpike200ms,
    applyRuntimeConfig,
    dispose,
  };
}

if (typeof document !== "undefined" && document.getElementById("debug-root")) {
  bootDebugInspector().catch(err => {
    const banner = document.getElementById("error-banner");
    if (banner) {
      banner.classList.add("visible");
      banner.textContent = `FATAL INIT ERROR: ${err instanceof Error ? err.message : String(err)}`;
    }
    console.error("Failed to initialize EmotionalVC debug inspector:", err);
  });
}
