import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveObjectURL } from 'node:buffer';
import { Worker as Thread } from 'node:worker_threads';
import {
  createAtmosphereEngine, createWorkerAtmosphereEngine, bindWebRTCRoom,
} from '../dist/index.js';

const wasm = readFileSync(new URL('../dist/atmosphere_core.wasm', import.meta.url));

function stream(id, audio = true) {
  return {
    id,
    track: audio ? { id: id + '-audio', kind: 'audio', readyState: 'live' } : null,
    getAudioTracks() { return this.track ? [this.track] : []; },
  };
}

// Like the SDK, attach can also register a previously unknown peer.
function mockEngine() {
  const peers = new Map(), attached = new Map(), calls = [];
  return {
    peers, attached, calls,
    registerPeer({ peerId, role }) {
      assert.ok(!peers.has(peerId), 'duplicate registration: ' + peerId);
      peers.set(peerId, role);
      calls.push(['register', peerId]);
    },
    attachMediaStream(id, source, role) {
      if (!peers.has(id)) this.registerPeer({ peerId: id, role: role ?? 'remote' });
      if (role !== undefined) assert.equal(role, peers.get(id));
      assert.ok(source.getAudioTracks().length);
      attached.set(id, source);
      calls.push(['attach', id]);
    },
    detachMediaStream(id) {
      attached.delete(id);
      calls.push(['detach', id]);
    },
    unregisterPeer(id) {
      assert.ok(peers.delete(id), 'unknown peer: ' + id);
      calls.push(['unregister', id]);
    },
    operations(id) { return calls.filter(([, peer]) => peer === id).map(([op]) => op); },
  };
}

function checkIds(room, ...ids) {
  assert.deepEqual([...room.peerIds].sort(), ids.sort());
}

for (const format of ['Map', 'Record']) {
  test('bindWebRTCRoom initial ' + format + ', membership diff and disposal', () => {
    const engine = mockEngine();
    engine.registerPeer({ peerId: 'external', role: 'remote' });
    engine.calls.length = 0;
    const localStream = stream('mic'), a = stream('a'), b = stream('b');
    const video = stream('camera', false);
    const state = remotes => ({
      localStream,
      remoteStreams: format === 'Map' ? new Map(Object.entries(remotes)) : remotes,
    });
    const room = bindWebRTCRoom(engine, state({ a, video }));
    checkIds(room, 'local', 'a');
    assert.equal(engine.peers.get('local'), 'self');
    assert.equal(engine.peers.get('a'), 'remote');
    assert.equal(engine.attached.get('local'), localStream);
    assert.equal(engine.attached.get('a'), a);
    assert.deepEqual(engine.operations('video'), []);

    engine.calls.length = 0;
    room.update(state({ a, video }));
    assert.deepEqual(engine.calls, []);
    room.update(state({ b, a, video }));
    checkIds(room, 'a', 'b', 'local');
    assert.deepEqual(engine.operations('a'), []);
    assert.deepEqual(engine.operations('local'), []);
    assert.equal(engine.peers.get('b'), 'remote');
    assert.equal(engine.attached.get('b'), b);

    engine.calls.length = 0;
    room.update(state({ b, video }));
    checkIds(room, 'b', 'local');
    assert.deepEqual(engine.operations('a').sort(), ['detach', 'unregister']);
    assert.deepEqual(engine.operations('local'), []);
    assert.deepEqual(engine.operations('b'), []);
    assert.deepEqual(engine.operations('video'), []);
    assert.ok(!engine.attached.has('a'));

    engine.calls.length = 0;
    room.dispose();
    checkIds(room);
    for (const id of ['local', 'b']) {
      assert.deepEqual(engine.operations(id).sort(), ['detach', 'unregister']);
    }
    assert.deepEqual([...engine.peers.keys()], ['external']);
    assert.equal(engine.attached.size, 0);
    engine.calls.length = 0;
    room.dispose();
    assert.throws(() => room.update(state({ a })));
    assert.deepEqual(engine.calls, []);
  });
}

test('stream and in-place track replacements reattach without losing the peer', () => {
  const engine = mockEngine();
  const mic = stream('mic'), first = stream('first'), next = stream('next');
  const state = source => ({
    localPeerId: 'me', localStream: mic, remoteStreams: { other: source },
  });
  const room = bindWebRTCRoom(engine, state(first));
  checkIds(room, 'me', 'other');
  assert.equal(engine.peers.get('me'), 'self');
  // A different MediaStream can wrap the very same MediaStreamTrack.
  next.track = first.track;
  for (const change of [
    () => next,
    () => { next.track = stream('new-device').track; return next; },
  ]) {
    engine.calls.length = 0;
    room.update(state(change()));
    assert.deepEqual(engine.operations('me'), []);
    assert.deepEqual(engine.operations('other').filter(op => op !== 'detach'), ['attach']);
    assert.equal(engine.attached.get('other'), next);
    checkIds(room, 'me', 'other');
    engine.calls.length = 0;
    room.update(state(next));
    assert.deepEqual(engine.calls, []);
  }
  room.dispose();
});

test('video-only streams can gain and lose audio between updates', () => {
  const engine = mockEngine(), camera = stream('camera', false);
  const state = { localStream: stream('local-video', false), remoteStreams: { camera } };
  const room = bindWebRTCRoom(engine, state);
  checkIds(room);
  assert.deepEqual(engine.calls, []);
  camera.track = stream('voice').track;
  room.update(state);
  checkIds(room, 'camera');
  assert.equal(engine.attached.get('camera'), camera);
  camera.track = null;
  room.update(state);
  checkIds(room);
  assert.equal(engine.peers.size, 0);
  assert.equal(engine.attached.size, 0);
  room.dispose();
});

function replaceGlobal(t, name, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, name, old);
    else delete globalThis[name];
  });
}

// Blob URLs belong to the creating thread. Resolve synchronously before the SDK
// revokes the URL, then run the actual module in a separate JS/WASM isolate.
const bootstrap = `
  import { parentPort, workerData } from 'node:worker_threads';
  globalThis.self = globalThis;
  globalThis.onmessage = null;
  globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
  globalThis.close = () => parentPort.close();
  const events = new EventTarget();
  globalThis.addEventListener = events.addEventListener.bind(events);
  globalThis.removeEventListener = events.removeEventListener.bind(events);
  const source = await workerData.text();
  await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  parentPort.on('message', data => {
    const event = new MessageEvent('message', { data });
    globalThis.onmessage?.(event);
    events.dispatchEvent(event);
  });
`;

function installWorker(t) {
  const threads = [];
  class BlobWorker extends EventTarget {
    constructor(url) {
      super();
      const blob = resolveObjectURL(String(url));
      assert.ok(blob instanceof Blob, 'expected an inline Blob worker');
      const entry = new URL('data:text/javascript,' + encodeURIComponent(bootstrap));
      const thread = this.thread = new Thread(entry, { workerData: blob });
      threads.push(thread);
      thread.on('message', data => {
        const event = new MessageEvent('message', { data });
        this.onmessage?.(event);
        this.dispatchEvent(event);
      });
      thread.on('error', error => {
        const event = Object.assign(new Event('error'), { error, message: error.message });
        this.onerror?.(event);
        this.dispatchEvent(event);
      });
    }
    postMessage(data, transfer) { this.thread.postMessage(data, transfer); }
    terminate() { return this.thread.terminate(); }
  }
  replaceGlobal(t, 'Worker', BlobWorker);
  t.after(() => Promise.all(threads.map(thread => thread.terminate())));
  return threads;
}

function parity(actual, expected) {
  for (const key of ['peers', 'atmosphere', 'instantLogMetrics', 'roomCalibration']) {
    assert.deepEqual(actual[key], expected[key], key);
  }
}

function feed(engine) {
  engine.registerPeer({ peerId: 'me', role: 'self' });
  engine.registerPeer({ peerId: 'guest', role: 'remote' });
  // Cross inference boundaries for both peers, including staggered windows.
  for (let frame = 0; frame < 65; frame++) {
    const ms = (frame + 1) * 20;
    if (frame === 30) engine.configure({
      calibration: { targetVoicedMs: 400 },
      smoothing: { logCompressionKappa: 4 },
    });
    if (frame === 63) engine.pushParalinguisticEvents('guest', {
      laughter: 1, snicker: 1, sigh: 0.2, throatClear: 0,
    }, ms);
    for (const [id, hz] of [['me', 130], ['guest', 220]]) {
      const pcm = Float32Array.from({ length: 320 }, (_, i) =>
        0.18 * Math.sin(2 * Math.PI * hz * (frame * 320 + i) / 16000));
      engine.pushPcm16k(id, pcm, ms);
    }
  }
}

for (const mode of ['worker', 'main-thread']) {
  test('createWorkerAtmosphereEngine snapshot parity in ' + mode, { timeout: 15000 }, async t => {
    const threads = mode === 'worker' ? installWorker(t) : replaceGlobal(t, 'Worker', undefined);
    const config = { emitIntervalMs: 250 };
    const reference = createAtmosphereEngine(config, new Uint8Array(wasm));
    const engine = createWorkerAtmosphereEngine(config, new Uint8Array(wasm));
    let unsubscribe;
    t.after(() => {
      unsubscribe?.();
      engine.dispose();
      reference.dispose();
    });
    await Promise.all([reference.init(), engine.init()]);
    assert.equal(engine.executionMode, mode);
    if (threads) assert.ok(threads.some(thread => thread.threadId > 0));

    feed(reference);
    feed(engine);
    const expected = reference.getSnapshot(1300);
    assert.equal(expected.peers.length, 2);
    assert.ok(expected.roomCalibration.allCalibrated);
    parity(await engine.syncSnapshot(1300), expected);

    // The interval may advance idle time. Read the reference at the same instant.
    const notification = new Promise(resolve => { unsubscribe = engine.subscribe(resolve); });
    const received = await notification;
    unsubscribe();
    unsubscribe = undefined;
    assert.ok(received.timestampMs >= 1300, 'subscription should reflect the submitted PCM');
    parity(received, reference.getSnapshot(received.timestampMs));

    for (const id of ['guest', undefined]) {
      reference.resetCalibration(id);
      engine.resetCalibration(id);
      const snapshot = await engine.syncSnapshot(received.timestampMs);
      parity(snapshot, reference.getSnapshot(received.timestampMs));
      assert.equal(snapshot.roomCalibration.progress, id ? 0.5 : 0);
    }
  });
}

test('execution-mode="worker" selects the worker engine on the custom element',
  { timeout: 15000 }, async t => {
    const threads = installWorker(t);
    replaceGlobal(t, 'fetch', async () => new Response(wasm));
    replaceGlobal(t, 'HTMLElement', class extends EventTarget {
      attachShadow() { return { querySelector: () => ({}), querySelectorAll: () => [] }; }
      getAttribute(name) { return name === 'execution-mode' ? 'worker' : null; }
    });
    // Re-evaluate the element after installing its browser base class in Node.
    const { EmotionalAtmosphereElement } = await import('../dist/element.js?worker-test');
    const element = new EmotionalAtmosphereElement();
    const engine = element.engine;
    t.after(() => engine.dispose());
    await engine.init();
    assert.equal(engine.executionMode, 'worker');
    assert.ok(threads.some(thread => thread.threadId > 0));
    assert.equal((await engine.syncSnapshot()).peerCount, 0);
  });

for (const mode of ['worker', 'main-thread']) {
  test(mode + ' recalibrates active and idle peers without additional PCM', async t => {
    if (mode === 'worker') installWorker(t);
    else replaceGlobal(t, 'Worker', undefined);
    const calibration = { provisionalVoicedMs: 100, targetVoicedMs: 300 };
    const engine = createWorkerAtmosphereEngine({ calibration }, wasm);
    t.after(() => engine.dispose());
    await engine.init();
    engine.registerPeer({ peerId: 'p', role: 'self' });
    engine.pushPcm16k('p', Float32Array.from({ length: 16000 },
      (_, i) => 0.25 * Math.sin(i * Math.PI / 50)), 1000);
    const first = await engine.syncSnapshot(1000);
    const initial = first.peers[0].calibration;
    assert.ok(initial.baselinePitchHz > 150);
    assert.equal(initial.progress, 1);
    engine.configure({ calibration: { targetVoicedMs: 4000, provisionalVoicedMs: 1500 } });
    const next = await engine.syncSnapshot(1000);
    const current = next.peers[0].calibration;
    assert.equal(current.baselinePitchHz, null);
    assert.equal(current.progress, Math.fround(initial.voicedDurationMs / 4000));
    assert.equal(next.atmosphere.confidence, current.progress);
    assert.equal(next.atmosphere.moodLabel, 'calibrating');
    assert.equal(next.atmosphere.tension, first.atmosphere.tension);
    await engine.syncSnapshot(1500);
    engine.configure({ calibration: { provisionalVoicedMs: 100 } });
    const idle = await engine.syncSnapshot(1500);
    assert.equal(idle.peers[0].calibration.baselinePitchHz, initial.baselinePitchHz);
    assert.equal(idle.peers[0].isSpeaking, false);
    engine.configure({ calibration });
    const restored = await engine.syncSnapshot(1500);
    assert.deepEqual(restored.peers[0].calibration, initial);
    assert.ok(restored.atmosphere.confidence > 0.85);
    assert.equal(restored.activeSpeakerCount, 0);
  });
}

test('terminal worker errors stop subscriptions and invalidate cached and pending reads', async t => {
  let worker, terminated = 0;
  replaceGlobal(t, 'Worker', class {
    constructor() { worker = this; }
    postMessage({ id, op }) {
      if (this.stalled || id === undefined) return;
      const result = op === 'snapshot' ? { data: new Float32Array(526) } : undefined;
      queueMicrotask(() => this.onmessage({ data: { id, result } }));
    }
    terminate() { terminated++; }
  });
  const engine = createWorkerAtmosphereEngine({}, wasm);
  t.after(() => engine.dispose());
  await engine.init();
  const clear = t.mock.method(globalThis, 'clearInterval');
  engine.subscribe(() => {});
  worker.stalled = true;
  const pending = engine.syncSnapshot();
  worker.onerror({ message: 'worker crashed' });
  await assert.rejects(pending, /worker crashed/);
  await assert.rejects(engine.init(), /worker crashed/);
  await assert.rejects(engine.syncSnapshot(), /worker crashed/);
  assert.throws(() => engine.getSnapshot(), /worker crashed/);
  assert.throws(() => engine.configure({}), /worker crashed/);
  assert.equal(clear.mock.callCount(), 1);
  engine.dispose();
  assert.equal(terminated, 1);
});
