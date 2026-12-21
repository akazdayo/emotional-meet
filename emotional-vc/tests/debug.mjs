import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootDebugInspector } from '../demo/debug.js';
import { bindWebRTCRoom, createAtmosphereEngine } from '../dist/index.js';

const wasm = readFileSync(new URL('../dist/atmosphere_core.wasm', import.meta.url));

function audio(t) {
  const calls = [], nodes = [];
  class Stream {
    constructor(tracks) {
      this.track = tracks?.[0] ?? Object.assign(new EventTarget(), {
        applyConstraints: async options => calls.push([this, options]), stop() {},
      });
    }
    getAudioTracks() { return [this.track]; }
    getTracks() { return [this.track]; }
  }
  class Context {
    currentTime = 0;
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect: n => n, disconnect() {} }; }
    async resume() {}
    async close() {}
  }
  class Worklet {
    constructor() { nodes.push(this); }
    port = { close() {} };
    connect() {}
    disconnect() {}
  }
  for (const [name, value] of Object.entries({ MediaStream: Stream, AudioContext: Context, AudioWorkletNode: Worklet })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    globalThis[name] = value;
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  return { calls, nodes, Stream };
}

test('room updates processing on the existing track and its replacement without resetting calibration', async t => {
  const { calls, nodes, Stream } = audio(t);
  const engine = createAtmosphereEngine({}, wasm);
  t.after(() => engine.dispose());
  await engine.init();
  const localStream = new Stream(), replacement = new Stream();
  const room = bindWebRTCRoom(engine, { localStream, localDisplayName: 'A' });
  engine.pushPcm16k('local', Float32Array.from({ length: 16000 }, (_, i) => Math.sin(i / 16) / 4), 1000);
  const before = engine.getSnapshot().peers[0].calibration;
  assert.ok(before.voicedDurationMs > 0);
  room.update({ localStream, localDisplayName: 'B' });
  assert.equal(engine.getSnapshot().peers[0].displayName, 'B');
  room.update({ localStream, localDisplayName: 'B', disableLocalAudioProcessing: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(nodes.length, 1);
  room.update({ localStream: replacement, localDisplayName: 'C', disableLocalAudioProcessing: true });
  const peer = engine.getSnapshot().peers[0];
  assert.equal(peer.displayName, 'C');
  assert.deepEqual(peer.calibration, before);
  const processing = enabled => ({ noiseSuppression: enabled, autoGainControl: enabled });
  assert.deepEqual(calls, [[localStream, processing(false)], [localStream, processing(true)], [replacement, processing(false)]]);
  room.dispose();
});

async function inspector(t) {
  const { nodes, Stream } = audio(t);
  const elements = new Map(), timers = new Map();
  let now = 0;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { timers.set(fn, ms); return fn; });
  t.mock.method(globalThis, 'clearInterval', fn => timers.delete(fn));
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {
      value: '', textContent: '', options: [], classList: { add() {}, remove() {} },
    }));
    return elements.get(id);
  };
  const window = { navigator: { mediaDevices: { getUserMedia: async () => new Stream() } } };
  const debug = await bootDebugInspector({ document: { getElementById }, window, wasmBytes: wasm, now: () => now });
  t.after(() => debug.dispose());
  const frames = [];
  const engine = debug.getEngine(), push = engine.pushPcm16k;
  engine.pushPcm16k = (id, pcm, ts) => { frames.push({ pcm: pcm.slice(), ts }); push(id, pcm, ts); };
  return { debug, nodes, frames, timers, getElementById, tick() {
    now += 20;
    for (const [fn, ms] of timers) if (ms === 20) fn();
  } };
}

for (const source of ['mic', 'file']) {
  test(source + ' replaces exactly ten live frames with full-scale broadband noise', async t => {
    const { debug, nodes, frames, timers, tick, getElementById } = await inspector(t);
    const mic = source === 'mic';
    if (mic) {
      getElementById('btn-start-mic').dispatchEvent(new Event('click'));
      await new Promise(resolve => setImmediate(resolve));
    } else {
      debug.startDecodedPcmStream({ name: 'clip', pcm16k: new Float32Array(320 * 13).fill(0.25) });
    }
    const start = frames.length;
    const done = debug.injectNoiseSpike200ms();
    assert.equal([...timers.values()].filter(ms => ms === 20).length, mic ? 0 : 1);
    for (let i = 1; i <= 11; i++) {
      if (mic) nodes[0].port.onmessage({ data: { pcm: new Float32Array(320).fill(0.25), time: i * 20 } });
      else tick();
    }
    assert.equal((await done).passed, false, 'uncalibrated input cannot pass');
    const live = frames.slice(start);
    assert.equal(live.length, 11);
    assert.equal(live[10].pcm[0], 0.25);
    const noise = live.slice(0, 10).flatMap(f => [...f.pcm]);
    assert.equal(noise.length, 3200);
    assert.ok(noise.every(x => Math.abs(x) === 1));
    const changes = noise.filter((x, i) => i && x !== noise[i - 1]).length;
    assert.ok(changes > 1400 && changes < 1800);
    for (let i = 1; i < live.length; i++) assert.ok(Math.abs(live[i].ts - live[i - 1].ts - 20) < 0.001);
  });
}

test('switching back to main cancels a worker stalled in init', async t => {
  const { debug, getElementById } = await inspector(t);
  let terminated = 0;
  const old = globalThis.Worker;
  globalThis.Worker = class { postMessage() {} terminate() { terminated++; } };
  t.after(() => { if (old) globalThis.Worker = old; else delete globalThis.Worker; });
  const mode = getElementById('cfg-execution-mode');
  mode.value = 'worker';
  const pending = debug.applyRuntimeConfig();
  mode.value = 'main';
  await debug.applyRuntimeConfig();
  await pending;
  assert.equal(terminated, 1);
  assert.equal(debug.getEngine().getSnapshot().peerCount, 1);
});

test('idle spike owns one clock and disposal settles unfinished injections', async t => {
  const { debug, frames, timers, tick } = await inspector(t);
  const done = debug.injectNoiseSpike200ms();
  for (let i = 0; i < 10; i++) tick();
  assert.equal((await done).calibrated, false);
  assert.equal(frames.length, 10);
  const pending = debug.injectNoiseSpike200ms();
  debug.dispose();
  assert.equal(await pending, null);
  assert.equal(timers.size, 0);
});
