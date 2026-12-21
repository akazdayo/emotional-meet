import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolveObjectURL } from 'node:buffer'
import { Worker as Thread } from 'node:worker_threads'
import {
  createAtmosphereEngine,
  createWorkerAtmosphereEngine,
} from '../emotional-vc/dist/index.js'
import {
  pcm16ToFloat32,
  float32ToPcm16,
  downmixToMono,
  PeerResampler,
  encodeAudioPacket,
  decodeAudioPackets,
  createNonWebRTCAudioAdapter,
} from '../web/audio-adapter.js'

const wasmBytes = new Uint8Array(
  readFileSync(new URL('../emotional-vc/dist/atmosphere_core.wasm', import.meta.url)),
)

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
`

function installBlobWorker(t) {
  const threads = []
  const old = Object.getOwnPropertyDescriptor(globalThis, 'Worker')
  class BlobWorker extends EventTarget {
    constructor(url) {
      super()
      const blob = resolveObjectURL(String(url))
      assert.ok(blob instanceof Blob, 'expected an inline Blob worker')
      const entry = new URL('data:text/javascript,' + encodeURIComponent(bootstrap))
      const thread = (this.thread = new Thread(entry, { workerData: blob }))
      threads.push(thread)
      thread.on('message', (data) => {
        const event = new MessageEvent('message', { data })
        this.onmessage?.(event)
        this.dispatchEvent(event)
      })
      thread.on('error', (error) => {
        const event = Object.assign(new Event('error'), { error, message: error.message })
        this.onerror?.(event)
        this.dispatchEvent(event)
      })
    }
    postMessage(data, transfer) {
      this.thread.postMessage(data, transfer)
    }
    terminate() {
      return this.thread.terminate()
    }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: BlobWorker })
  t.after(async () => {
    await Promise.all(threads.map((th) => th.terminate()))
    if (old) Object.defineProperty(globalThis, 'Worker', old)
    else delete globalThis.Worker
  })
  return threads
}

function synthVoice(sampleRate, durationSec, f0Hz, amplitude = 0.22) {
  const total = Math.round(sampleRate * durationSec)
  const out = new Float32Array(total)
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate
    const w = 2 * Math.PI * f0Hz * t
    out[i] = amplitude * (0.68 * Math.sin(w) + 0.22 * Math.sin(2 * w) + 0.1 * Math.sin(3 * w))
  }
  return out
}

test('PCM16LE <-> Float32 conversion and unaligned Uint8Array safety', () => {
  const src = new Float32Array([-1.5, -1.0, -0.5, 0, 0.25, 0.5, 1.0, 1.5, Number.NaN])
  const s16 = float32ToPcm16(src)
  assert.equal(s16[0], -32768)
  assert.equal(s16[1], -32768)
  assert.equal(s16[3], 0)
  assert.equal(s16[6], 32767)
  assert.equal(s16[7], 32767)
  assert.equal(s16[8], 0)

  // Copy into an odd byteOffset=3 slice to verify zero Int16Array alignment RangeErrors.
  const backing = new Uint8Array(3 + s16.byteLength + 5)
  backing.set(new Uint8Array(s16.buffer, s16.byteOffset, s16.byteLength), 3)
  const unalignedSlice = backing.subarray(3, 3 + s16.byteLength)
  assert.equal(unalignedSlice.byteOffset % 2, 1)

  const roundTrip = pcm16ToFloat32(unalignedSlice)
  assert.equal(roundTrip.length, src.length)
  assert.equal(roundTrip[1], -1.0)
  assert.ok(Math.abs(roundTrip[4] - 0.25) < 1 / 32768)
  assert.ok(Math.abs(roundTrip[6] - 32767 / 32768) < 1e-7)

  assert.throws(() => pcm16ToFloat32(new Uint8Array(5)), RangeError)
})

test('downmixToMono supports interleaved stereo Int16/Float32, planar arrays, and AudioBuffer', () => {
  // Interleaved stereo: L = +0.6, R = -0.2 -> mono = +0.2
  const stereoF32 = new Float32Array([0.6, -0.2, -0.4, 0.8])
  const { mono: m1 } = downmixToMono(stereoF32, { channels: 2, format: 'f32le' })
  assert.equal(m1.length, 2)
  assert.ok(Math.abs(m1[0] - 0.2) < 1e-6)
  assert.ok(Math.abs(m1[1] - 0.2) < 1e-6)

  // Planar channels
  const { mono: m2 } = downmixToMono([
    new Float32Array([0.5, -0.5]),
    new Float32Array([0.1, 0.5]),
  ])
  assert.ok(Math.abs(m2[0] - 0.3) < 1e-6)
  assert.ok(Math.abs(m2[1] - 0.0) < 1e-6)

  // AudioBuffer-like object
  const fakeAudioBuffer = {
    numberOfChannels: 2,
    sampleRate: 48000,
    getChannelData(ch) {
      return ch === 0 ? new Float32Array([0.8, 0.4]) : new Float32Array([0.2, -0.4])
    },
  }
  const { mono: m3, sampleRate } = downmixToMono(fakeAudioBuffer)
  assert.equal(sampleRate, 48000)
  assert.ok(Math.abs(m3[0] - 0.5) < 1e-6)
  assert.ok(Math.abs(m3[1] - 0.0) < 1e-6)
})

test('PeerResampler chunk-boundary invariance across 48kHz, 44.1kHz, 24kHz, and 8kHz', () => {
  for (const rate of [48000, 44100, 24000, 8000]) {
    const signal = synthVoice(rate, 1.0, 145)
    const whole = new PeerResampler().process(signal, rate)
    assert.equal(whole.length, 16000, `1.0s at ${rate} Hz should yield 16000 samples`)

    const chunkedResampler = new PeerResampler()
    const parts = []
    const sizes = [113, 257, 509, 1021, 331]
    let offset = 0
    let idx = 0
    while (offset < signal.length) {
      const step = Math.min(sizes[idx++ % sizes.length], signal.length - offset)
      parts.push(chunkedResampler.process(signal.subarray(offset, offset + step), rate))
      offset += step
    }
    const merged = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
    let pos = 0
    for (const p of parts) {
      merged.set(p, pos)
      pos += p.length
    }
    assert.equal(merged.length, whole.length, `chunked length mismatch for ${rate} Hz`)
    for (let i = 0; i < whole.length; i++) {
      assert.ok(
        Math.abs(merged[i] - whole[i]) < 1e-6,
        `sample ${i} diverged at ${rate} Hz: ${merged[i]} vs ${whole[i]}`,
      )
    }
  }
})

test('Non-WebRTC adapter routes multi-rate Int16/Float32 EMAU packets into Worker WASM engine', { timeout: 15000 }, async (t) => {
  const threads = installBlobWorker(t)
  const engine = createWorkerAtmosphereEngine({
    calibration: { targetVoicedMs: 600, provisionalVoicedMs: 200 },
  }, wasmBytes)
  const reference = createAtmosphereEngine({
    calibration: { targetVoicedMs: 600, provisionalVoicedMs: 200 },
  }, wasmBytes)

  const remotePlayed = []
  const selfId = '11111111111111111111111111111111'
  const peer48k = '22222222222222222222222222222222'
  const peer44k = '33333333333333333333333333333333'

  await Promise.all([engine.init(), reference.init()])
  assert.equal(engine.executionMode, 'worker')
  assert.ok(threads.length >= 1)

  const adapter = createNonWebRTCAudioAdapter(engine, {
    selfPeerId: selfId,
    usePacketTimestamps: true,
    onRemoteAudio(peerId, pcm16k, rate) {
      remotePlayed.push({ peerId, len: pcm16k.length, rate })
    },
  })
  t.after(() => {
    adapter.dispose({ disposeEngine: true })
    reference.dispose()
  })

  // Sync Emotional Meet 3-member roster
  adapter.syncRoster(
    [
      { id: selfId, name: '自分' },
      { id: peer48k, name: '花子 (48kHz PCM16)' },
      { id: peer44k, name: '太郎 (44.1kHz Float32 Stereo)' },
    ],
    selfId,
  )
  assert.deepEqual(adapter.peerIds, [selfId, peer48k, peer44k])

  // Stream 1.2s (60 x 20ms) of audio across all 3 non-WebRTC formats
  const selfWave = synthVoice(16000, 1.2, 125)
  const wave48k = synthVoice(48000, 1.2, 220)
  const wave44kMono = synthVoice(44100, 1.2, 165)

  let seq = 0
  for (let frame = 0; frame < 60; frame++) {
    const ts = (frame + 1) * 20

    // Local self mic chunk (16 kHz Float32)
    adapter.pushAudioChunk({
      peerId: selfId,
      samples: selfWave.subarray(frame * 320, (frame + 1) * 320),
      sampleRate: 16000,
      format: 'f32le',
      timestampMs: ts,
    })

    // Multiplexed incoming EMAU stream containing self-echo (should be ignored),
    // peer48k (48 kHz mono Int16), and peer44k (44.1 kHz stereo Float32).
    const echoPkt = encodeAudioPacket({
      seq: ++seq,
      peerId: selfId,
      sampleRate: 16000,
      timestampMs: ts,
      format: 's16le',
      samples: selfWave.subarray(frame * 320, (frame + 1) * 320),
    })

    const p48Slice = wave48k.subarray(frame * 960, (frame + 1) * 960)
    const pkt48 = encodeAudioPacket({
      seq: ++seq,
      peerId: peer48k,
      sampleRate: 48000,
      timestampMs: ts,
      channels: 1,
      format: 's16le',
      samples: p48Slice,
    })

    const start44 = Math.floor((frame * 44100) / 50)
    const end44 = Math.floor(((frame + 1) * 44100) / 50)
    const mono44 = wave44kMono.subarray(start44, end44)
    const stereo44 = new Float32Array(mono44.length * 2)
    for (let i = 0; i < mono44.length; i++) {
      stereo44[i * 2] = mono44[i]
      stereo44[i * 2 + 1] = mono44[i]
    }
    const pkt44 = encodeAudioPacket({
      seq: ++seq,
      peerId: peer44k,
      sampleRate: 44100,
      timestampMs: ts,
      channels: 2,
      format: 'f32le',
      samples: stereo44,
    })

    const batch = new Uint8Array(echoPkt.byteLength + pkt48.byteLength + pkt44.byteLength)
    batch.set(echoPkt, 0)
    batch.set(pkt48, echoPkt.byteLength)
    batch.set(pkt44, echoPkt.byteLength + pkt48.byteLength)

    const decoded = decodeAudioPackets(batch)
    assert.equal(decoded.length, 3)

    const res = adapter.ingestPacketStream(batch, { ignorePeerId: selfId })
    assert.equal(res.packetCount, 3)
    assert.equal(res.ingestedCount, 2)
  }

  // Remote playback hook fired only for remote peers, never for self.
  assert.ok(remotePlayed.length === 120)
  assert.ok(remotePlayed.every((item) => item.peerId !== selfId && item.rate === 16000))

  const snap = await engine.syncSnapshot(1200)
  assert.equal(snap.peerCount, 3)
  assert.ok(snap.roomCalibration.allCalibrated, 'all 3 multi-rate peers should reach calibrated')

  const byId = new Map(snap.peers.map((p) => [p.peerId, p]))
  assert.equal(byId.get(selfId).role, 'self')
  assert.equal(byId.get(peer48k).role, 'remote')
  assert.equal(byId.get(peer44k).role, 'remote')

  // Verify pitch accuracy after Int16/stereo conversion + resampling to 16 kHz!
  assert.ok(Math.abs(byId.get(selfId).prosody.pitchHz - 125) < 1.5)
  assert.ok(Math.abs(byId.get(peer48k).prosody.pitchHz - 220) < 2.0)
  assert.ok(Math.abs(byId.get(peer44k).prosody.pitchHz - 165) < 2.0)

  // Verify roster update preserves existing peers' calibration when 1 peer leaves and 1 joins!
  const peerNew = '44444444444444444444444444444444'
  adapter.syncRoster(
    [
      { id: selfId, name: '自分' },
      { id: peer48k, name: '花子' },
      { id: peerNew, name: '新規参加者' },
    ],
    selfId,
  )
  assert.deepEqual(adapter.peerIds, [selfId, peer48k, peerNew])

  const afterRoster = await engine.syncSnapshot(1220)
  const afterMap = new Map(afterRoster.peers.map((p) => [p.peerId, p]))
  assert.equal(afterMap.has(peer44k), false, 'departed peer must be unregistered')
  assert.equal(afterMap.get(peer48k).calibration.status, 'calibrated', 'remaining peer keeps calibration')
  assert.equal(afterMap.get(peerNew).calibration.status, 'uncalibrated', 'new peer starts clean')
})

test('connectHttpRelay polls EMAU packets and advances X-Meet-Audio-Seq cursor', async (t) => {
  const engine = createAtmosphereEngine({}, wasmBytes)
  await engine.init()

  const selfId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const remoteId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const adapter = createNonWebRTCAudioAdapter(engine, {
    selfPeerId: selfId,
    usePacketTimestamps: true,
  })
  t.after(() => adapter.dispose({ disposeEngine: true }))

  adapter.syncRoster([{ id: selfId }, { id: remoteId }], selfId)

  const remoteWave = synthVoice(24000, 0.2, 180)
  const pkt = encodeAudioPacket({
    seq: 7,
    peerId: remoteId,
    sampleRate: 24000,
    timestampMs: 200,
    format: 's16le',
    samples: remoteWave,
  })

  const requestedUrls = []
  const fakeFetch = async (url) => {
    requestedUrls.push(url)
    const hasNew = url.includes('after=0')
    return {
      ok: true,
      headers: new Map([['X-Meet-Audio-Seq', '7']]),
      async arrayBuffer() {
        return hasNew ? pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength) : new ArrayBuffer(0)
      },
    }
  }

  const relay = adapter.connectHttpRelay({
    roomId: 'TESTROOM1234',
    meetKey: 'secret-tab-key',
    peerId: selfId,
    fetchImpl: fakeFetch,
    pollIntervalMs: 60000,
    flushIntervalMs: 60000,
  })

  // Wait for initial pollInbound() triggered on connect, then do a second poll.
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(relay.afterSeq, 7)
  await relay.pollInbound()
  assert.ok(requestedUrls.some((u) => u.includes('after=7')), 'second poll must request after=7')

  const snap = engine.getSnapshot(200)
  const remoteSnap = snap.peers.find((p) => p.peerId === remoteId)
  assert.ok(remoteSnap.calibration.voicedDurationMs > 0, '24kHz HTTP relay packet fed WASM VAD')
})
