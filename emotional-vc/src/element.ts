import type { AtmosphereEngineConfig, AtmosphereMoodLabel, RoomAtmosphereSnapshot } from "./contract.js";
import { createAtmosphereEngine } from "./engine.js";
import { createWorkerAtmosphereEngine } from "./engine-worker.js";

const meters = [
  ["tension", "Tension", "#77d9ff"],
  ["miasma", "Miasma", "#faaebd"],
  ["forcedHarmony", "Forced harmony", "#bca0fc"],
  ["awkwardSilence", "Awkward silence", "#89ead7"],
  ["thermalGap", "Thermal gap", "#ffc891"],
  ["dominanceImbalance", "Dominance imbalance", "#acaaff"],
  ["valence", "Valence", "#79ebbe"],
  ["arousal", "Arousal", "#ffe390"],
] as const;

// Start and end hues of the wave field, in degrees.
const palette: Record<AtmosphereMoodLabel, [number, number]> = {
  calibrating: [206, 252],
  warm_flow: [48, 354],
  calm_neutral: [158, 215],
  tense_focus: [8, 42],
  awkward_freeze: [237, 182],
  forced_harmony: [302, 35],
  heavy_miasma: [266, 342],
};

const markup = `
<style>
:host{display:block;color:#f3f6fc;font:14px system-ui,sans-serif;container-type:inline-size;font-variant-numeric:tabular-nums}
section{border:1px solid #303543;border-radius:20px;background:#11151f;overflow:hidden}
figure{margin:0;position:relative;height:clamp(190px,29cqw,320px);background:#0c1220}
canvas{width:100%;height:100%;display:block}
header{position:absolute;inset:0;display:flex;justify-content:space-between;padding:clamp(16px,3cqw,34px);background:linear-gradient(#0e1320ab,transparent 55%)}
small{font:11px ui-monospace,monospace;color:#b4bfd7;letter-spacing:1px;text-transform:uppercase}
strong{display:block;font-size:clamp(24px,4cqw,44px);font-weight:500;letter-spacing:-.04em;margin-top:5px}
aside{text-align:right}
progress{display:block;appearance:none;border:none;background:#333e55;width:100%;height:4px;border-radius:3px;overflow:hidden;margin-top:10px;color:#83eadd}
progress::-webkit-progress-bar{background:#333e55}
progress::-webkit-progress-value{background:#83eadd}
progress::-moz-progress-bar{background:#83eadd}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px 0;padding:22px 0;border-block:1px solid #2b3344}
article{padding:0 10%;color:#bec6d7;font-size:clamp(12px,1.5cqw,14px);display:flex;flex-direction:column;justify-content:end}
article:not(:nth-child(4n+1)){border-left:1px solid #2b3241}
b{color:white;font-size:23px;letter-spacing:-.04em;font-weight:500;margin:4px 0 10px}
i{display:block;height:5px;background:#292f3e;border-radius:3px;overflow:hidden;position:relative}
span{display:block;height:100%;width:0;transition:width .16s linear,margin-left .16s linear}
article:nth-child(n+7) i::after{content:"";position:absolute;inset:0 50% 0 auto;border-right:1px solid white}
footer{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px 2.5%;font:12px ui-monospace,monospace;color:#bac8dc}
.telemetry{color:#9ce5de;white-space:pre-wrap}
@container(max-width:620px){
  .metrics{grid-template-columns:1fr 1fr}
  article:nth-child(odd){border:0}
  header{display:block}aside{text-align:left;margin-top:10px;width:150px}progress{margin-top:5px}
  footer{padding:12px 5%}
}
:host([mode="ambient-bar"]) section{display:grid;grid-template-columns:minmax(0,1fr) auto auto;grid-template-rows:62px;align-items:center;height:62px;border-radius:14px}
:host([mode="ambient-bar"]) figure{height:100%;min-width:0}
:host([mode="ambient-bar"]) header{align-items:center;padding:0 12px;gap:6px;background:none;display:flex}
:host([mode="ambient-bar"]) div>small,:host([mode="ambient-bar"]) .confidence,:host([mode="ambient-bar"]) article:nth-child(n+3){display:none}
:host([mode="ambient-bar"]) strong,:host([mode="ambient-bar"]) aside,:host([mode="ambient-bar"]) .telemetry{border-radius:12px;padding:5px 9px;background:#101829eb;box-shadow:inset 0 0 0 1px #ffffff21;margin:0;width:auto;white-space:nowrap;font-size:12px;letter-spacing:0}
:host([mode="ambient-bar"]) small{font-size:10px;letter-spacing:0}
:host([mode="ambient-bar"]) progress{margin-top:3px;height:2px}
:host([mode="ambient-bar"]) .metrics{padding:0;grid-template-columns:repeat(2,clamp(70px,11cqw,118px));border:0}
:host([mode="ambient-bar"]) article{font-size:11px}
:host([mode="ambient-bar"]) b{font-size:14px;margin:0 0 4px}
:host([mode="ambient-bar"]) footer{padding:0 10px 0 0}
:host([mode="ambient-bar"]) .telemetry{font-size:10px;line-height:1.5;white-space:pre;background:#192132}
@container(max-width:570px){
  :host([mode="ambient-bar"]) header{flex-direction:column;justify-content:center;gap:2px;padding:0}
  :host([mode="ambient-bar"]) strong,:host([mode="ambient-bar"]) aside{padding:3px 6px;font-size:11px}
  :host([mode="ambient-bar"]) .metrics{grid-template-columns:repeat(2,57px)}
}
@container(max-width:380px){
  :host([mode="ambient-bar"]) footer{padding:0 3px}
  :host([mode="ambient-bar"]) strong,:host([mode="ambient-bar"]) aside{font-size:10px;padding:3px 4px}
  :host([mode="ambient-bar"]) small{font-size:9px}
  :host([mode="ambient-bar"]) .telemetry{font-size:9px;padding:4px}
  :host([mode="ambient-bar"]) .metrics{grid-template-columns:repeat(2,48px)}
  :host([mode="ambient-bar"]) article{font-size:10px}
}
@media(prefers-reduced-motion:reduce){span{transition:none}}
</style>
<section aria-label="Room atmosphere">
  <figure>
    <canvas aria-hidden="true"></canvas>
    <header>
      <div><small>Room atmosphere</small><strong role="status">Standby</strong></div>
      <aside><small>Calibration <output>0%</output></small><progress value="0" max="1" aria-label="Calibration"></progress></aside>
    </header>
  </figure>
  <div class="metrics">${meters.map(([key, label, color]) => `<article data-metric="${key}">${label}<b>0.00</b><i><span style="background:${color}"></span></i></article>`).join("")}</div>
  <footer><div class="confidence">Confidence 0%</div><div class="telemetry">WASM DSP 0 µs
Inference 0 µs</div></footer>
</section>`;

function draw(canvas: HTMLCanvasElement, t: number, start: number, end: number,
              tension: number, miasma: number, activity: number) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const aura = ctx.createRadialGradient(w * .52, h * .72, 0, w * .52, h * .72, w * .6);
  aura.addColorStop(0, `hsla(${end},90%,54%,.28)`);
  aura.addColorStop(1, "transparent");
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, w, h);
  const lines = ctx.createLinearGradient(0, 0, w, 0);
  lines.addColorStop(0, `hsl(${start},90%,65%)`);
  lines.addColorStop(1, `hsl(${end},100%,75%)`);
  ctx.strokeStyle = lines;
  const compact = h < 100;
  const slices = compact ? 16 : 48;
  const step = Math.max(4, w / 260);
  for (let i = 0; i < slices; i++) {
    const z = i / (slices - 1);
    ctx.globalAlpha = 0.44 + 0.27 * Math.sin(z * 13 - t);
    ctx.beginPath();
    for (let x = 0; x <= w + step; x += step) {
      const u = x / w;
      const field =
        Math.sin(10 * u - 3 * z + t) +
        0.7 * Math.cos(16 * u + 4 * z + t * 0.7) +
        (0.3 + tension * 0.4) * Math.sin(24 * u + z * 6 - t * 1.5);
      const y = (compact ? .31 : .57) + z * .36 +
        field * ((compact ? .14 : .085) + .022 * activity + .02 * miasma);
      ctx.lineTo(x, h * y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

export class EmotionalAtmosphereElement extends (globalThis.HTMLElement ??
  (class {} as typeof HTMLElement)) {
  static observedAttributes = ["mode", "log-kappa", "calibration-ms", "emit-interval-ms"];

  private instance?: ReturnType<typeof createAtmosphereEngine>;
  private unsubscribe?: () => void;
  private snapshot?: RoomAtmosphereSnapshot;
  private readonly root = this.attachShadow({ mode: "open" });
  private readonly canvas: HTMLCanvasElement;
  private readonly reducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  private frame?: number;
  private lastPaint?: number;
  private startHue = palette.calibrating[0];
  private endHue = palette.calibrating[1];
  private tension = 0;
  private miasma = 0;
  private activity = 0;

  constructor() {
    super();
    this.root.innerHTML = markup;
    this.canvas = this.root.querySelector("canvas")!;
  }

  private settings(): AtmosphereEngineConfig {
    const positive = (name: string, fallback: number) => {
      const value = Math.fround(Number(this.getAttribute(name)));
      return value > 0 && Number.isFinite(value) ? value : fallback;
    };
    const targetVoicedMs = positive("calibration-ms", 8000);
    return {
      calibration: { targetVoicedMs, provisionalVoicedMs: Math.min(2500, targetVoicedMs) },
      smoothing: { logCompressionKappa: positive("log-kappa", 9) },
      emitIntervalMs: Math.max(1, positive("emit-interval-ms", 100)),
    };
  }

  get engine() {
    // Execution mode is selected once per mount. Live settings keep the same engine.
    const create = this.getAttribute("execution-mode") === "worker"
      ? createWorkerAtmosphereEngine : createAtmosphereEngine;
    return (this.instance ??= create(this.settings()));
  }

  attributeChangedCallback(name: string, previous: string | null, next: string | null) {
    // Layout switches entirely via CSS, keeping the same canvas and subscription.
    if (previous !== next && name !== "mode") this.instance?.configure(this.settings());
  }

  connectedCallback() {
    const engine = this.engine;
    this.frame = requestAnimationFrame(this.paint);
    engine.init().then(() => {
      if (this.instance !== engine) return;
      this.unsubscribe = engine.subscribe((snapshot) => {
        this.render(snapshot);
        this.dispatchEvent(new CustomEvent("atmosphere-change", {
          detail: snapshot, bubbles: true, composed: true,
        }));
      });
    }).catch((error) => {
      if (this.instance !== engine) return;
      this.root.querySelector("strong")!.textContent = "Engine unavailable";
      this.dispatchEvent(new CustomEvent("atmosphere-error", {
        detail: error, bubbles: true, composed: true,
      }));
    });
  }

  disconnectedCallback() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = this.lastPaint = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.instance?.dispose();
    this.instance = undefined;
    this.snapshot = undefined;
  }

  private readonly paint = (now: number) => {
    this.frame = requestAnimationFrame(this.paint);
    const elapsed = this.lastPaint === undefined ? 1000 / 60 : now - this.lastPaint;
    this.lastPaint = now;
    const s = this.snapshot;
    const [start, end] = palette[s?.atmosphere.moodLabel ?? "calibrating"];
    const reduced = this.reducedMotion?.matches;
    const mix = reduced ? 1 : 1 - Math.exp(-elapsed / 260);
    // Take the shortest arc through the hue circle, including across red.
    const hueDelta = (to: number, from: number) => ((to - from + 540) % 360) - 180;
    this.startHue = (this.startHue + mix * hueDelta(start, this.startHue) + 360) % 360;
    this.endHue = (this.endHue + mix * hueDelta(end, this.endHue) + 360) % 360;
    this.tension += mix * ((s?.atmosphere.tension ?? 0) - this.tension);
    this.miasma += mix * ((s?.atmosphere.miasma ?? 0) - this.miasma);
    this.activity += mix * ((s?.peerCount ? s.activeSpeakerCount / s.peerCount : 0) - this.activity);
    draw(this.canvas, reduced ? 0 : now * .00052, this.startHue, this.endHue,
      this.tension, this.miasma, this.activity);
  };

  private render(s: RoomAtmosphereSnapshot) {
    this.snapshot = s;
    const title = s.peerCount
      ? s.atmosphere.moodLabel.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase())
      : "Standby";
    const status = this.root.querySelector("strong")!;
    if (status.textContent !== title) status.textContent = title;
    this.root.querySelector("progress")!.value = s.roomCalibration.progress;
    this.root.querySelector("output")!.value = Math.floor(100 * s.roomCalibration.progress) + "%";
    this.root.querySelector(".confidence")!.textContent =
      `${s.activeSpeakerCount}/${s.peerCount} speaking · Confidence ${Math.round(s.atmosphere.confidence * 100)}%`;
    this.root.querySelector(".telemetry")!.textContent =
      `WASM DSP ${Math.round(s.telemetry.wasmFrameProcessTimeUs)} µs\nInference ${Math.round(s.telemetry.wasmInferenceTimeUs)} µs`;
    this.root.querySelectorAll("article").forEach((row, i) => {
      const key = meters[i]![0];
      const value = s.atmosphere[key];
      const signed = key === "valence" || key === "arousal";
      row.querySelector("b")!.textContent = value.toFixed(2);
      const fill = row.querySelector("span")!.style;
      fill.marginLeft = signed ? 50 + Math.min(0, value) * 50 + "%" : "0";
      fill.width = (signed ? Math.abs(value) * 50 : 100 * value) + "%";
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "emotional-atmosphere": EmotionalAtmosphereElement;
  }
}

export function defineEmotionalAtmosphere() {
  if (globalThis.customElements && !customElements.get("emotional-atmosphere")) {
    customElements.define("emotional-atmosphere", EmotionalAtmosphereElement);
  }
}
defineEmotionalAtmosphere();
