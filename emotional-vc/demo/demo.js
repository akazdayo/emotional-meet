import { microphoneConstraints } from "../dist/index.js";
import { createVoices, Preview } from "./voices.js";
import { aura, pressureHistory } from "./charts.js";

const $ = selector => document.querySelector(selector);
const view = $("emotional-atmosphere");
const { engine } = view;
const mic = $("#mic"), sound = $("#sound"), scenario = $("#scenario");
const proposal = $("#proposal"), spike = $("#spike"), result = $("#result");
const names = ["Alex", "Sam", "Robin"];
const colors = ["#ad9aff", "#65e3c5", "#86caff", "#ffb579"];
const preview = new Preview();
const voice = createVoices();
const plot = pressureHistory($("#history"));
const animate = aura($("#waves"));
const percent = v => Math.round(v * 100) + "%";
const pitch = hz => hz ? Math.round(hz) + " Hz" : "—";
const set = (node, value) => {
  if (node.textContent !== value) node.textContent = value;
};

function gauge(parent, label, color, signed = false) {
  const row = document.createElement("div");
  row.className = "gauge";
  row.innerHTML = `<span>${label}</span><div class="track"><span></span></div><b>—</b>`;
  parent.append(row);
  const bar = row.querySelector(".track span");
  if (signed) bar.parentNode.classList.add("signed");
  if (color) row.style.setProperty("--accent", color);
  return value => {
    const number = value.toFixed(2);
    if (signed) {
      bar.style.width = Math.abs(value) * 50 + "%";
      bar.style.left = 50 + Math.min(0, value) * 50 + "%";
      set(row.lastChild, Number(number) === 0 ? "0.00" : value > 0 ? "+" + number : number);
    } else {
      bar.style.width = percent(value);
      set(row.lastChild, number);
    }
  };
}

const metrics = [
  ["valence", "Valence", colors[2], true],
  ["arousal", "Arousal", colors[2], true],
  ["tension", "Tension", colors[3]],
  ["forcedHarmony", "Forced harmony", colors[0]],
  ["awkwardSilence", "Awkward silence", colors[0]],
  ["thermalGap", "Thermal gap", colors[0]],
  ["dominanceImbalance", "Dominance imbalance", colors[0]],
  ["miasma", "Miasma", colors[1]],
].map(([key, ...args]) => {
  const update = gauge($("#metrics"), ...args);
  return atmosphere => update(atmosphere[key]);
});

const cards = new Map();
function addPeer(peerId, i) {
  const self = peerId === "You";
  engine.registerPeer({ peerId, role: self ? "self" : "remote" });
  const card = document.createElement("article");
  card.className = "panel";
  card.style.setProperty("--accent", colors[i]);
  card.innerHTML = `
    <div class="row"><span class="avatar">${peerId[0]}</span>
      <strong>${peerId}${self ? " (self)" : ""}</strong><span class="status"></span>
    </div>
    <div class="detail"></div><div class="bars"></div><div class="detail"></div>
    <div class="bars emotions">
      <div class="row"><strong>Calibrated emotion</strong><small>−1 to +1</small></div>
    </div>`;
  $("#peers").append(card);
  const status = card.querySelector(".status");
  const [info, baseline] = card.querySelectorAll(".detail");
  const bars = card.querySelector(".bars");
  const calibration = gauge(bars, "Calibration");
  const activity = gauge(bars, "Voice activity");
  const prosody = [
    ["intonationFlatness", "Flatness"], ["vocalJitter", "Jitter"],
    ["sighBreathiness", "Breathiness"], ["forcedLaughScore", "Forced laugh"],
  ].map(([key, label]) => [key, gauge(bars, label)]);
  const emotions = card.querySelector(".emotions");
  const valence = gauge(emotions, "Valence", colors[1], true);
  const arousal = gauge(emotions, "Arousal", colors[3], true);
  const dominance = gauge(emotions, "Dominance", colors[0], true);
  cards.set(peerId, {
    card,
    update(p) {
      const c = p.calibration;
      card.classList.toggle("active", p.isSpeaking);
      set(status, p.isSpeaking ? "Speaking" : "Quiet");
      set(info, `Pitch ${pitch(p.prosody.pitchHz)} · Baseline ${pitch(c.baselinePitchHz)}`);
      const state = c.status === "calibrated" ? "Calibrated" : `Calibration ${percent(c.progress)}`;
      set(baseline, `${state} · ${(c.voicedDurationMs / 1000).toFixed(1)} s voiced`);
      calibration(c.progress);
      activity(p.vadProbability);
      for (const [key, update] of prosody) update(p.prosody[key]);
      valence(p.emotion.valence);
      arousal(p.emotion.arousal);
      dominance(p.emotion.dominance);
    },
  });
}

view.addEventListener("atmosphere-change", ({ detail: snapshot }) => {
  const { atmosphere: a, telemetry, peers, roomCalibration: room } = snapshot;
  plot(snapshot);
  animate(a.miasma);
  metrics.forEach(update => update(a));
  peers.forEach(p => cards.get(p.peerId)?.update(p));
  if (stream) {
    const self = peers.find(p => p.peerId === "You");
    set($("#source"), self?.calibration.status === "calibrated"
      ? "Live mic + simulated peers"
      : "Live mic · Speak for 8 seconds to calibrate your voice");
  }
  set($("#count"), String(peers.length));
  set($("#mood"), a.moodLabel.replaceAll("_", " ").replace(/^./, c => c.toUpperCase()));
  set($("#confidence"), percent(a.confidence));
  set($("#room"), room.allCalibrated ? "Room calibrated" : percent(room.progress) + " calibrated");
  set($("#instant"), snapshot.instantLogMetrics.miasma.toFixed(3));
  set($("#smooth"), a.miasma.toFixed(3));
  set($("#tension"), a.tension.toFixed(3));
  set($("#dsp"), Math.round(telemetry.wasmFrameProcessTimeUs) + " µs");
  set($("#infer"), (telemetry.wasmInferenceTimeUs / 1000).toFixed(2) + " ms");
});

const sequence = [
  ["proposal", 125], ["quiet", 160], ["laugh", 255], ["strain", 350], ["steady", 540],
];
const descriptions = {
  baseline: "Calibrating Alex, Sam and Robin",
  proposal: "Alex makes an enthusiastic proposal",
  quiet: "The team goes silent",
  laugh: "Sam answers flatly, then chuckles",
  strain: "Robin sounds strained and sighs",
  steady: "The team takes turns speaking",
};
let mode = "baseline", frame = 0, step = -1, scripted = false;
function begin(next, automatic = false) {
  mode = next;
  scripted = automatic;
  frame = 0;
}
function selectScenario() {
  step = 0;
  if (scenario.value === "loop") begin(sequence[step][0], true);
  else begin(scenario.value);
}
scenario.onchange = selectScenario;
proposal.onclick = () => {
  scenario.value = "loop";
  selectScenario();
};

let bump;
spike.onclick = () => {
  const { miasma, tension } = engine.getSnapshot().atmosphere;
  bump = { miasma, tension, dm: 0, dt: 0, frames: 0 };
  spike.disabled = true;
  result.className = "";
  set(result, "Measuring 200 ms of full-scale noise…");
};
function measure(stamp) {
  const snapshot = engine.getSnapshot(stamp);
  plot(snapshot, bump.frames === 0);
  const a = snapshot.atmosphere;
  bump.dm = Math.max(bump.dm, Math.abs(a.miasma - bump.miasma));
  bump.dt = Math.max(bump.dt, Math.abs(a.tension - bump.tension));
  if (++bump.frames < 10) return;
  const passed = Math.max(bump.dm, bump.dt) < .035;
  result.className = passed ? "pass" : "warn";
  set(result, `200 ms peak change · Miasma ${bump.dm.toFixed(4)} · Tension ${bump.dt.toFixed(4)} · ${passed ? "Both below" : "At least one ≥"} 0.035`);
  bump = null;
  spike.disabled = false;
}

const pcm = new Float32Array(320), mix = new Float32Array(320);
function tick() {
  const stamp = performance.now();
  const duration = scripted ? sequence[step][1] : mode === "baseline" ? 420 : 0;
  const remaining = duration ? " · " + ((duration - frame) / 50).toFixed(1) + " s" : "";
  const cue = stream && scripted && mode === "quiet" ? "Your turn to respond" : descriptions[mode];
  set($("#phase"), cue);
  set($("#countdown"), remaining);
  mix.fill(0);
  names.forEach((id, i) => {
    const events = voice(i, mode, frame, pcm);
    // Monitor only the voices. Never send a full-scale bump to the speakers.
    for (let j = 0; j < pcm.length; j++) mix[j] += pcm[j];
    if (bump && i === 0) {
      for (let j = 0; j < pcm.length; j++) pcm[j] = Math.random() < .5 ? -1 : 1;
    }
    engine.pushParalinguisticEvents(id, events, stamp);
    engine.pushPcm16k(id, pcm, stamp);
  });
  if (bump) measure(stamp);
  preview.play(mix);
  if (++frame === duration) {
    if (mode === "baseline") selectScenario();
    else {
      step = (step + 1) % sequence.length;
      begin(sequence[step][0], true);
    }
  }
}

let stream, timer, disposed = false;
function micState(active) {
  mic.setAttribute("aria-pressed", String(active));
  set(mic.querySelector("span"), active ? "Leave Live Mic" : "Join with Live Mic");
  set($("#source"), active ? "Live mic + simulated peers" : "Simulated peers");
}
function leave() {
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  if (cards.has("You")) {
    engine.detachMediaStream("You");
    engine.unregisterPeer("You");
    cards.get("You").card.remove();
    cards.delete("You");
  }
  micState(false);
}
mic.onclick = async () => {
  set($("#error"), "");
  if (stream) return leave();
  mic.disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Use HTTPS or localhost for microphone access.");
    const input = await navigator.mediaDevices.getUserMedia(microphoneConstraints());
    if (disposed) return input.getTracks().forEach(track => track.stop());
    stream = input;
    addPeer("You", 3);
    input.getAudioTracks()[0].onended = () => { if (stream === input) leave(); };
    await engine.attachMediaStream("You", input, "self");
    if (stream === input) micState(true);
  } catch (error) {
    leave();
    set($("#error"), "Microphone unavailable. " + error.message);
  } finally {
    mic.disabled = false;
  }
};
sound.onclick = async () => {
  const enable = sound.getAttribute("aria-pressed") !== "true";
  sound.disabled = true;
  set($("#error"), "");
  try {
    if (enable) await preview.start();
    else preview.stop();
    sound.setAttribute("aria-pressed", String(enable));
    set(sound.querySelector("span"), enable ? "On" : "Off");
  } catch (error) {
    preview.stop();
    set($("#error"), "Sound preview unavailable. " + error.message);
  } finally {
    sound.disabled = false;
  }
};
const layouts = document.querySelectorAll("[data-mode]");
for (const button of layouts) button.onclick = () => {
  view.setAttribute("mode", button.dataset.mode);
  layouts.forEach(item => item.setAttribute("aria-pressed", String(item === button)));
};

const copyButton = $("#copy-snippet");
const copyStatus = $("#copy-status");
const snippet = $("#webrtc-code");
copyButton.onclick = async () => {
  copyButton.disabled = true;
  set(copyStatus, "");
  try {
    await navigator.clipboard.writeText(snippet.textContent);
    set(copyStatus, "Copied");
  } catch {
    const selection = window.getSelection();
    selection?.selectAllChildren(snippet);
    set(copyStatus, "Clipboard unavailable. Copy the code manually.");
  } finally {
    copyButton.disabled = false;
  }
};

window.addEventListener("pagehide", () => {
  disposed = true;
  clearInterval(timer);
  leave();
  preview.stop();
  engine.dispose();
});
window.addEventListener("pageshow", event => {
  if (event.persisted) location.reload();
});
try {
  await engine.init();
  if (!disposed) {
    names.forEach(addPeer);
    timer = setInterval(tick, 20);
    for (const control of [mic, sound, proposal, spike, scenario]) control.disabled = false;
  }
} catch (error) {
  set($("#error"), "Could not start the engine. " + error.message);
}
