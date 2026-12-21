// Non-WebRTC Audio Transport & Resampling Adapter for EmotionalVC + Emotional Meet.
// Converts arbitrary per-speaker audio packets (PCM16LE, Float32, multi-channel,
// AudioBuffer, 8kHz..96kHz HTTP/WebSocket chunks) into 16 kHz mono Float32 frames
// and feeds AtmosphereEngine / WorkerAtmosphereEngine via pushPcm16k().

export const TARGET_SAMPLE_RATE = 16000
export const MAX_ANALYSIS_PEERS = 32
const FRAME_MS = 20
const FRAME_SAMPLES = 320
const LIVE_DELAY_MS = 240 // allow one upload and one poll before committing a room tick
export const AUDIO_FORMAT_S16LE = 1
export const AUDIO_FORMAT_F32LE = 2

const MAGIC_0 = 0x45 // 'E'
const MAGIC_1 = 0x4d // 'M'
const MAGIC_2 = 0x41 // 'A'
const MAGIC_3 = 0x55 // 'U'
const HEADER_BYTES = 28

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function clampSample(x) {
  if (!Number.isFinite(x)) return 0
  return x < -1 ? -1 : x > 1 ? 1 : x
}

/**
 * Convert little-endian 16-bit signed PCM (Int16Array, Uint8Array, DataView, or ArrayBuffer)
 * into normalized Float32Array in [-1, 1]. Safe on unaligned byte offsets.
 */
export function pcm16ToFloat32(input) {
  if (input instanceof Float32Array) {
    const out = new Float32Array(input.length)
    for (let i = 0; i < input.length; i++) out[i] = clampSample(input[i])
    return out
  }
  if (input instanceof Int16Array) {
    const out = new Float32Array(input.length)
    for (let i = 0; i < input.length; i++) out[i] = input[i] / 32768
    return out
  }
  let view
  if (input instanceof DataView) {
    view = input
  } else if (ArrayBuffer.isView(input)) {
    view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  } else if (input instanceof ArrayBuffer) {
    view = new DataView(input)
  } else {
    throw new TypeError('Unsupported PCM16 buffer type')
  }
  if (view.byteLength % 2 !== 0) {
    throw new RangeError('PCM16 byteLength must be even, got ' + view.byteLength)
  }
  const count = view.byteLength / 2
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768
  }
  return out
}

/**
 * Convert Float32Array [-1, 1] into little-endian signed 16-bit PCM (Int16Array).
 */
export function float32ToPcm16(input) {
  const out = new Int16Array(input.length)
  for (let i = 0; i < input.length; i++) {
    const x = clampSample(input[i])
    const scaled = Math.round(x * 32768)
    out[i] = scaled < -32768 ? -32768 : scaled > 32767 ? 32767 : scaled
  }
  return out
}

function bytesToFloat32(input) {
  if (input instanceof Float32Array) return input
  let view
  if (input instanceof DataView) {
    view = input
  } else if (ArrayBuffer.isView(input)) {
    if (input.byteOffset % 4 === 0 && input.byteLength % 4 === 0) {
      return new Float32Array(input.buffer, input.byteOffset, input.byteLength / 4)
    }
    view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  } else if (input instanceof ArrayBuffer) {
    view = new DataView(input)
  } else {
    throw new TypeError('Unsupported Float32 buffer type')
  }
  if (view.byteLength % 4 !== 0) {
    throw new RangeError('Float32 PCM byteLength must be a multiple of 4, got ' + view.byteLength)
  }
  const count = view.byteLength / 4
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true)
  return out
}

function isAudioBufferLike(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.numberOfChannels === 'number' &&
    typeof value.getChannelData === 'function'
  )
}

/**
 * Downmix AudioBuffer, planar channel arrays, or interleaved PCM (Int16 / Float32)
 * into a mono Float32Array in [-1, 1].
 */
export function downmixToMono(samples, options = {}) {
  if (isAudioBufferLike(samples)) {
    const chCount = Math.max(1, samples.numberOfChannels | 0)
    const first = samples.getChannelData(0)
    const len = first.length
    const mono = new Float32Array(len)
    if (chCount === 1) {
      for (let i = 0; i < len; i++) mono[i] = clampSample(first[i])
    } else {
      const inv = 1 / chCount
      for (let ch = 0; ch < chCount; ch++) {
        const plane = samples.getChannelData(ch)
        for (let i = 0; i < len; i++) mono[i] += clampSample(plane[i]) * inv
      }
    }
    return { mono, sampleRate: samples.sampleRate }
  }

  if (Array.isArray(samples)) {
    if (samples.length === 0) return { mono: new Float32Array(0), sampleRate: options.sampleRate }
    const planes = samples.map((p) => (p instanceof Float32Array ? p : pcm16ToFloat32(p)))
    const len = planes[0].length
    const mono = new Float32Array(len)
    const inv = 1 / planes.length
    for (let ch = 0; ch < planes.length; ch++) {
      const plane = planes[ch]
      const limit = Math.min(len, plane.length)
      for (let i = 0; i < limit; i++) mono[i] += clampSample(plane[i]) * inv
    }
    return { mono, sampleRate: options.sampleRate }
  }

  const channels = options.channels ?? 1
  if (!Number.isInteger(channels) || channels < 1 || channels > 16) {
    throw new RangeError('Invalid channel count: ' + channels)
  }

  const format =
    options.format ??
    (samples instanceof Int16Array ? 's16le' : samples instanceof Float32Array ? 'f32le' : 's16le')

  const interleaved =
    format === 's16le' || format === AUDIO_FORMAT_S16LE
      ? pcm16ToFloat32(samples)
      : bytesToFloat32(samples)

  if (channels === 1) {
    const mono = new Float32Array(interleaved.length)
    for (let i = 0; i < interleaved.length; i++) mono[i] = clampSample(interleaved[i])
    return { mono, sampleRate: options.sampleRate }
  }

  if (interleaved.length % channels !== 0) {
    throw new RangeError(
      `Interleaved sample length (${interleaved.length}) is not divisible by channels (${channels})`,
    )
  }
  const frames = interleaved.length / channels
  const mono = new Float32Array(frames)
  const inv = 1 / channels
  for (let i = 0; i < frames; i++) {
    let acc = 0
    const base = i * channels
    for (let c = 0; c < channels; c++) acc += clampSample(interleaved[base + c])
    mono[i] = acc * inv
  }
  return { mono, sampleRate: options.sampleRate }
}

/**
 * Stateful anti-aliased resampler to 16 kHz mono Float32.
 * - > 16 kHz (e.g. 48 kHz, 44.1 kHz, 24 kHz): exact integer-phase proportional box-filter decimation
 * - == 16 kHz: clamped copy
 * - < 16 kHz (e.g. 8 kHz): stateful linear interpolation across chunk boundaries
 */
export class PeerResampler {
  constructor(targetRate = TARGET_SAMPLE_RATE) {
    this.targetRate = targetRate
    this.sourceRate = 0
    this.phase = 0
    this.sum = 0
    this.previous = undefined
  }

  reset() {
    this.sourceRate = 0
    this.phase = 0
    this.sum = 0
    this.previous = undefined
  }

  process(mono, sourceRate = TARGET_SAMPLE_RATE) {
    const srcRate = Math.round(sourceRate)
    if (!Number.isFinite(srcRate) || srcRate < 2000 || srcRate > 192000) {
      throw new RangeError('Unsupported audio sampleRate: ' + sourceRate)
    }
    if (mono.length === 0) return new Float32Array(0)
    if (this.sourceRate !== srcRate) {
      this.reset()
      this.sourceRate = srcRate
    }
    const dstRate = this.targetRate
    if (srcRate === dstRate) {
      const out = new Float32Array(mono.length)
      for (let i = 0; i < mono.length; i++) out[i] = clampSample(mono[i])
      return out
    }

    if (srcRate > dstRate) {
      const maxOut = Math.ceil((this.phase + mono.length * dstRate) / srcRate) + 1
      const buf = new Float32Array(maxOut)
      let cursor = 0
      for (let i = 0; i < mono.length; i++) {
        const x = clampSample(mono[i])
        this.phase += dstRate
        if (this.phase < srcRate) {
          this.sum += x * dstRate
        } else {
          this.phase -= srcRate
          this.sum += x * (dstRate - this.phase)
          buf[cursor++] = this.sum / srcRate
          this.sum = x * this.phase
        }
      }
      return cursor === buf.length ? buf : buf.subarray(0, cursor)
    }

    // Upsampling (srcRate < dstRate, e.g. 8 kHz -> 16 kHz)
    const maxOut = Math.ceil((this.phase + mono.length * dstRate) / srcRate) + 2
    const buf = new Float32Array(maxOut)
    let cursor = 0
    for (let i = 0; i < mono.length; i++) {
      const x = clampSample(mono[i])
      const prev = this.previous ?? x
      this.phase += dstRate
      while (this.phase >= srcRate) {
        this.phase -= srcRate
        const remaining = this.phase / dstRate
        buf[cursor++] = x + (prev - x) * remaining
      }
      this.previous = x
    }
    return cursor === buf.length ? buf : buf.subarray(0, cursor)
  }
}

/**
 * Encode a single per-speaker non-WebRTC audio packet using the self-describing "EMAU" binary envelope.
 */
export function encodeAudioPacket({
  seq = 0,
  peerId,
  sampleRate = TARGET_SAMPLE_RATE,
  timestampMs = 0,
  channels = 1,
  format = 's16le',
  samples,
}) {
  if (!peerId || typeof peerId !== 'string') throw new TypeError('peerId must be a non-empty string')
  const peerBytes = textEncoder.encode(peerId)
  if (peerBytes.length > 65535) throw new RangeError('peerId too long')

  const fmtCode =
    format === 'f32le' || format === AUDIO_FORMAT_F32LE ? AUDIO_FORMAT_F32LE : AUDIO_FORMAT_S16LE

  let payload
  if (samples instanceof Uint8Array) {
    payload = samples
  } else if (samples instanceof ArrayBuffer) {
    payload = new Uint8Array(samples)
  } else if (fmtCode === AUDIO_FORMAT_S16LE) {
    const pcm16 = samples instanceof Int16Array ? samples : float32ToPcm16(samples)
    payload = new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)
  } else {
    const f32 = samples instanceof Float32Array ? samples : pcm16ToFloat32(samples)
    payload = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
  }

  const out = new Uint8Array(HEADER_BYTES + peerBytes.length + payload.byteLength)
  const view = new DataView(out.buffer)
  out[0] = MAGIC_0
  out[1] = MAGIC_1
  out[2] = MAGIC_2
  out[3] = MAGIC_3
  view.setUint32(4, seq >>> 0, true)
  view.setUint32(8, Math.round(sampleRate) >>> 0, true)
  view.setFloat64(12, Number.isFinite(timestampMs) ? timestampMs : 0, true)
  view.setUint8(20, channels & 0xff)
  view.setUint8(21, fmtCode)
  view.setUint16(22, peerBytes.length, true)
  view.setUint32(24, payload.byteLength >>> 0, true)
  out.set(peerBytes, HEADER_BYTES)
  out.set(payload, HEADER_BYTES + peerBytes.length)
  return out
}

/**
 * Decode one or more concatenated "EMAU" binary packets from a non-WebRTC HTTP or WebSocket payload.
 */
export function decodeAudioPackets(buffer) {
  let bytes
  if (buffer instanceof Uint8Array) {
    bytes = buffer
  } else if (ArrayBuffer.isView(buffer)) {
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  } else if (buffer instanceof ArrayBuffer) {
    bytes = new Uint8Array(buffer)
  } else {
    throw new TypeError('Expected ArrayBuffer or ArrayBufferView')
  }
  if (bytes.byteLength === 0) return []

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const packets = []
  let offset = 0
  while (offset < bytes.byteLength) {
    if (offset + HEADER_BYTES > bytes.byteLength) {
      throw new RangeError('Truncated EMAU packet header at byte ' + offset)
    }
    if (
      bytes[offset] !== MAGIC_0 ||
      bytes[offset + 1] !== MAGIC_1 ||
      bytes[offset + 2] !== MAGIC_2 ||
      bytes[offset + 3] !== MAGIC_3
    ) {
      throw new Error('Invalid EMAU packet magic at byte ' + offset)
    }
    const seq = view.getUint32(offset + 4, true)
    const sampleRate = view.getUint32(offset + 8, true)
    const timestampMs = view.getFloat64(offset + 12, true)
    const channels = view.getUint8(offset + 20) || 1
    const fmtCode = view.getUint8(offset + 21)
    const peerLen = view.getUint16(offset + 22, true)
    const byteLen = view.getUint32(offset + 24, true)
    const payloadStart = offset + HEADER_BYTES + peerLen
    const packetEnd = payloadStart + byteLen
    if (packetEnd > bytes.byteLength) {
      throw new RangeError('Truncated EMAU packet payload at byte ' + offset)
    }
    const peerId = textDecoder.decode(bytes.subarray(offset + HEADER_BYTES, payloadStart))
    const rawBytes = bytes.subarray(payloadStart, packetEnd)
    const format = fmtCode === AUDIO_FORMAT_F32LE ? 'f32le' : 's16le'
    packets.push({
      seq,
      peerId,
      sampleRate,
      timestampMs,
      channels,
      format,
      rawBytes,
    })
    offset = packetEnd
  }
  return packets
}

/**
 * Jitter-buffered Web Audio player for non-WebRTC remote PCM voice frames.
 */
export class RemoteAudioPlayer {
  constructor(AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext) {
    this.AudioContextClass = AudioContextClass
    this.context = null
    this.nextTime = new Map()
    this.sources = new Map()
    this.muted = false
  }

  ensureContext() {
    if (!this.AudioContextClass) return null
    if (!this.context) {
      this.context = new this.AudioContextClass()
    }
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(error => console.warn('Playback resume failed', error))
    }
    return this.context
  }

  play(peerId, monoFloat32, sampleRate = TARGET_SAMPLE_RATE) {
    if (this.muted || !monoFloat32.length) return
    const ctx = this.ensureContext()
    if (!ctx) return
    const now = ctx.currentTime
    const maxSamples = Math.floor(sampleRate * 0.4)
    if (monoFloat32.length > maxSamples) monoFloat32 = monoFloat32.subarray(-maxSamples)
    let scheduled = this.nextTime.get(peerId) ?? 0
    if (scheduled + monoFloat32.length / sampleRate > now + 0.5) {
      this.stopPeer(peerId)
      scheduled = 0
    }
    if (scheduled < now + 0.015) scheduled = now + 0.04
    const buffer = ctx.createBuffer(1, monoFloat32.length, sampleRate)
    buffer.getChannelData(0).set(monoFloat32)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    const nodes = this.sources.get(peerId) ?? new Set()
    this.sources.set(peerId, nodes)
    nodes.add(source)
    source.onended = () => {
      nodes.delete(source)
      source.disconnect()
      if (!nodes.size && this.sources.get(peerId) === nodes) this.sources.delete(peerId)
    }
    source.start(scheduled)
    this.nextTime.set(peerId, scheduled + monoFloat32.length / sampleRate)
  }

  stopPeer(peerId) {
    this.nextTime.delete(peerId)
    for (const source of this.sources.get(peerId) ?? []) {
      source.onended = null
      source.stop()
      source.disconnect()
    }
    this.sources.delete(peerId)
  }

  close() {
    for (const id of this.sources.keys()) this.stopPeer(id)
    this.nextTime.clear()
    if (this.context) {
      void this.context.close().catch(error => console.warn('Playback close failed', error))
      this.context = null
    }
  }
}

// Inline 16 kHz mono AudioWorklet processor source for non-WebRTC mic capture + uplink.
const WORKLET_PROCESSOR_SOURCE = `
class EmotionalMeetMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(320);
    this.cursor = 0;
    this.phase = 0;
    this.sum = 0;
    this.previous = undefined;
  }
  emit(sample, endFrame) {
    this.frame[this.cursor++] = sample;
    if (this.cursor === 320) {
      const pcm = this.frame;
      const time = (endFrame * 1000) / sampleRate;
      this.port.postMessage({ pcm, time }, [pcm.buffer]);
      this.frame = new Float32Array(320);
      this.cursor = 0;
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      const end = currentFrame + i + 1;
      if (sampleRate === 16000) {
        this.emit(x, end);
      } else if (sampleRate > 16000) {
        this.phase += 16000;
        if (this.phase < sampleRate) {
          this.sum += x * 16000;
        } else {
          this.phase -= sampleRate;
          this.sum += x * (16000 - this.phase);
          this.emit(this.sum / sampleRate, end - this.phase / 16000);
          this.sum = x * this.phase;
        }
      } else {
        const prev = this.previous === undefined ? x : this.previous;
        this.phase += 16000;
        while (this.phase >= sampleRate) {
          this.phase -= sampleRate;
          const rem = this.phase / 16000;
          this.emit(x + (prev - x) * rem, end - rem);
        }
        this.previous = x;
      }
    }
    return true;
  }
}
registerProcessor("emotional-meet-mic", EmotionalMeetMicProcessor);
`

/**
 * Create a Non-WebRTC Audio Adapter bridging Emotional Meet's room roster and
 * per-speaker audio packets into an AtmosphereEngine / WorkerAtmosphereEngine.
 */
export function createNonWebRTCAudioAdapter(engine, options = {}) {
  if (!engine || typeof engine.pushPcm16k !== 'function') {
    throw new TypeError('Expected an AtmosphereEngine instance')
  }

  let selfPeerId = options.selfPeerId ?? 'self'
  const autoRegisterUnknownPeers = options.autoRegisterUnknownPeers ?? true
  const usePacketTimestamps = options.usePacketTimestamps ?? false
  const nowMs = options.nowMs ?? (() => performance.now())
  const onRemoteAudio = options.onRemoteAudio ?? null
  const onLocalPcm16k = options.onLocalPcm16k ?? null

  const peers = new Map() // peerId -> { role, displayName, resampler, lastTimeMs }
  let roomClockMs = -Infinity
  let roster = null
  const playbackOnly = new Map()
  let pendingFrames = []
  const delayMs = options.live ? 80 : LIVE_DELAY_MS
  let liveTimer
  function onTick() {
    try {
      drainFrames()
    } catch (error) {
      clearInterval(liveTimer)
      if (options.onAnalysisError) options.onAnalysisError(error)
      else throw error
    }
  }
  if (options.live && !usePacketTimestamps) liveTimer = setInterval(onTick, FRAME_MS)
  let disposed = false

  // Local microphone capture state
  let mic = null
  let starting = null
  let muted = true

  // HTTP relay transport state
  let relayDisposer = null

  function ensureActive() {
    if (disposed) throw new Error('Non-WebRTC audio adapter is disposed')
  }

  function registerPeer(peerId, role, displayName) {
    ensureActive()
    if (!peerId) throw new TypeError('peerId must be non-empty')
    const resolvedRole = role ?? (peerId === selfPeerId ? 'self' : 'remote')
    const existing = peers.get(peerId)
    if (existing) {
      existing.displayName = displayName ?? existing.displayName
      if (existing.role === resolvedRole) return existing
      // Role changed: re-register cleanly.
      unregisterPeer(peerId)
    }
    if (peers.size >= MAX_ANALYSIS_PEERS) throw new RangeError('Maximum 32 analysis peers')
    engine.registerPeer({
      peerId,
      role: resolvedRole,
      displayName,
      disableBrowserAudioProcessing: resolvedRole === 'self',
    })
    const entry = {
      peerId,
      role: resolvedRole,
      displayName,
      resampler: new PeerResampler(TARGET_SAMPLE_RATE),
      lastTimeMs: -Infinity,
      carry: new Float32Array(0),
    }
    peers.set(peerId, entry)
    return entry
  }

  function unregisterPeer(peerId) {
    const entry = peers.get(peerId)
    if (!entry) return false
    entry.resampler.reset()
    peers.delete(peerId)
    pendingFrames = pendingFrames.filter(frame => frame.entry !== entry)
    options.onPeerRemoved?.(peerId)
    try {
      engine.unregisterPeer(peerId)
    } catch (error) {
      if (!disposed) throw error
      console.warn('Peer cleanup failed', error)
    }
    return true
  }

  /**
   * Diff Emotional Meet's `state.members` ([{ id, name, ... }]) against active peers.
   * Preserves existing peers so their 8-second Welford voice baseline is never lost on poll refreshes.
   */
  function syncRoster(members, nextSelfPeerId) {
    ensureActive()
    if (nextSelfPeerId) selfPeerId = nextSelfPeerId
    const wanted = new Map()
    for (const item of members ?? []) {
      const id = typeof item === 'string' ? item : item?.id
      if (!id) continue
      const name = typeof item === 'object' ? item?.name : undefined
      wanted.set(id, { id, name })
    }
    roster = wanted
    // Reserve a slot for self and keep excess participants audible.
    const ids = [...wanted.keys()].filter(id => id !== selfPeerId)
    if (wanted.has(selfPeerId)) ids.unshift(selfPeerId)
    const selected = new Set(ids.slice(0, MAX_ANALYSIS_PEERS))
    for (const id of peers.keys()) {
      if (!selected.has(id)) unregisterPeer(id)
    }
    for (const id of playbackOnly.keys()) {
      if (!wanted.has(id) || selected.has(id)) {
        playbackOnly.delete(id)
        if (!wanted.has(id)) options.onPeerRemoved?.(id)
      }
    }
    for (const id of selected) {
      registerPeer(id, id === selfPeerId ? 'self' : 'remote', wanted.get(id).name)
    }
    return [...peers.keys()]
  }

  function drainFrames() {
    const live = liveTimer !== undefined
    const limit = live ? nowMs() - delayMs : Infinity
    let count = 0
    for (const { entry, time, pcm } of pendingFrames) {
      if (time > limit) break
      count++
      if (time < roomClockMs || (live && time < limit - LIVE_DELAY_MS)) continue
      engine.pushPcm16k(entry.peerId, pcm, time)
      roomClockMs = time
    }
    if (count) pendingFrames.splice(0, count)
  }

  // Expand each speaker's packets before sorting, since the SDK splits a
  // large chunk backwards from its end timestamp. Keep partial frames per peer.
  function schedule(batch) {
    const tick = Math.floor(nowMs() / FRAME_MS) * FRAME_MS
    const live = liveTimer !== undefined
    for (const [entry, chunks] of batch) {
      const frames = []
      for (const { pcm, timestampMs } of chunks) {
        let data = pcm
        if (entry.carry.length) {
          data = new Float32Array(entry.carry.length + pcm.length)
          data.set(entry.carry)
          data.set(pcm, entry.carry.length)
        }
        let i = 0
        for (; i + FRAME_SAMPLES <= data.length; i += FRAME_SAMPLES) {
          const time = timestampMs - (data.length - i - FRAME_SAMPLES) / 16
          frames.push({ entry, pcm: data.subarray(i, i + FRAME_SAMPLES), time })
        }
        entry.carry = data.slice(i)
      }
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[i]
        if (live && entry.role === 'self' && Number.isFinite(frame.time)) {
          // The local worklet epoch is in the same performance clock domain.
          frame.time = Math.round(frame.time / FRAME_MS) * FRAME_MS
        } else if (!usePacketTimestamps || !Number.isFinite(frame.time)) {
          const end = live ? tick : Math.max(tick, frames.length * FRAME_MS)
          frame.time = Math.max(entry.lastTimeMs + FRAME_MS, end - (frames.length - 1 - i) * FRAME_MS)
        }
        if (live && (frame.time < tick - LIVE_DELAY_MS || frame.time > tick + 100)) continue
        if (frame.time < roomClockMs || frame.time <= entry.lastTimeMs) continue
        entry.lastTimeMs = frame.time
        pendingFrames.push(frame)
      }
    }
    pendingFrames.sort((a, b) => a.time - b.time)
    drainFrames()
  }

  /**
   * Push a non-WebRTC audio chunk for a specific speaker.
   * Supports PCM16LE (Int16Array / Uint8Array / ArrayBuffer), Float32Array, planar arrays,
   * or Web Audio AudioBuffer at any sampleRate (8kHz..96kHz) and channel count.
   */
  function pushAudioChunk(chunk) {
    const batch = new Map()
    const samples16k = collectChunk(chunk, batch)
    schedule(batch)
    const last = peers.get(chunk.peerId)?.lastTimeMs
    return { samples16k, timestampMs: Number.isFinite(last) ? last : nowMs() }
  }

  function collectChunk({
    peerId,
    samples,
    sampleRate = TARGET_SAMPLE_RATE,
    channels = 1,
    format,
    timestampMs,
    role,
    displayName,
  }, batch) {
    ensureActive()
    if (!peerId) throw new TypeError('peerId is required')
    if (roster && !roster.has(peerId)) return 0
    let entry = peers.get(peerId)
    if (!entry && roster && !onRemoteAudio) return 0
    if (!entry && !roster) {
      if (!autoRegisterUnknownPeers) throw new Error('Unknown peerId (autoRegisterUnknownPeers=false): ' + peerId)
      entry = registerPeer(peerId, role, displayName)
    }
    const { mono, sampleRate: detectedRate } = downmixToMono(samples, {
      sampleRate,
      channels,
      format,
    })
    const effectiveRate = detectedRate ?? sampleRate ?? TARGET_SAMPLE_RATE
    let resampler = entry?.resampler ?? playbackOnly.get(peerId)
    if (!resampler) {
      resampler = new PeerResampler()
      playbackOnly.set(peerId, resampler)
    }
    const pcm = resampler.process(mono, effectiveRate)
    if (!pcm.length) return 0
    if (entry) {
      if (!batch.has(entry)) batch.set(entry, [])
      batch.get(entry).push({ pcm, timestampMs })
    }
    if (peerId !== selfPeerId && entry?.role !== 'self') {
      onRemoteAudio?.(peerId, pcm, TARGET_SAMPLE_RATE, usePacketTimestamps ? timestampMs : nowMs())
    }
    return pcm.length
  }

  /**
   * Decode and route a multiplexed "EMAU" binary batch from HTTP or WebSocket relay.
   */
  function ingestPacketStream(buffer, { ignorePeerId = selfPeerId } = {}) {
    ensureActive()
    const packets = decodeAudioPackets(buffer)
    let maxSeq = 0
    let ingested = 0
    const batch = new Map()
    const tails = new Map()
    const selected = []
    // Count skipped sequence numbers too, including departed peers and history.
    for (let i = packets.length - 1; i >= 0; i--) {
      const pkt = packets[i]
      if (pkt.seq > maxSeq) maxSeq = pkt.seq
      if (ignorePeerId && pkt.peerId === ignorePeerId) continue
      if (roster && !roster.has(pkt.peerId)) continue
      if (liveTimer !== undefined) {
        const remaining = tails.get(pkt.peerId) ?? LIVE_DELAY_MS
        if (remaining <= 0) continue
        const stride = pkt.channels * (pkt.format === 'f32le' ? 4 : 2)
        const bytes = Math.floor(remaining * pkt.sampleRate / 1000) * stride
        if (pkt.rawBytes.length > bytes) pkt.rawBytes = pkt.rawBytes.subarray(pkt.rawBytes.length - bytes)
        tails.set(pkt.peerId, remaining - pkt.rawBytes.length * 1000 / stride / pkt.sampleRate)
      }
      selected.push(pkt)
    }
    for (const pkt of selected.reverse()) {
      collectChunk({
        peerId: pkt.peerId,
        samples: pkt.rawBytes,
        sampleRate: pkt.sampleRate,
        channels: pkt.channels,
        format: pkt.format,
        timestampMs: pkt.timestampMs,
      }, batch)
      ingested++
    }
    schedule(batch)
    return { packetCount: packets.length, ingestedCount: ingested, maxSeq }
  }

  /**
   * Capture local microphone audio without WebRTC (raw mono, AGC/NS disabled for accurate prosody),
   * feeding `self` into EmotionalVC and emitting 16 kHz PCM16 chunks via `onLocalPcm16k` / HTTP relay.
   */
  async function startLocalMicrophone(micOptions = {}) {
    ensureActive()
    if (starting) return starting.promise
    if (mic) {
      muted = Boolean(micOptions.muted ?? false)
      return
    }
    const capture = { stream: micOptions.stream, owned: !micOptions.stream }
    starting = capture
    capture.promise = setupMicrophone(capture, micOptions)
    return capture.promise
  }

  function releaseCapture(capture) {
    if (!capture) return
    const { node, source, ctx, track, stream, owned } = capture
    capture.node = capture.source = capture.ctx = capture.stream = capture.track = null
    track?.removeEventListener?.('ended', capture.ended)
    if (owned) stream?.getTracks().forEach(t => t.stop())
    if (ctx) void ctx.close().catch(error => console.warn('AudioContext close failed', error))
    if (node) {
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
    }
    source?.disconnect()
  }

  async function setupMicrophone(capture, micOptions) {
    function checkPending() {
      ensureActive()
      if (starting !== capture) throw new Error('Microphone start cancelled')
    }
    try {
      const AudioCtx = micOptions.AudioContextClass || globalThis.AudioContext || globalThis.webkitAudioContext
      if (!AudioCtx) throw new Error('Web Audio API is unavailable in this environment')
      if (capture.owned) {
        if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
          throw new Error('マイク権限は localhost または HTTPS 環境でのみ利用できます')
        }
        capture.stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, noiseSuppression: false, autoGainControl: false, echoCancellation: true },
        })
      }
      checkPending()
      const track = capture.track = capture.stream.getAudioTracks()[0]
      if (!track) throw new TypeError('Microphone MediaStream has no audio track')
      capture.ended = () => {
        if (starting === capture || mic === capture) {
          stopLocalMicrophone()
          options.onMicEnded?.()
        }
      }
      track.addEventListener('ended', capture.ended, { once: true })
      try {
        capture.ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE })
      } catch {
        capture.ctx = new AudioCtx()
      }
      const ctx = capture.ctx
      const url = URL.createObjectURL(new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'text/javascript' }))
      try {
        await ctx.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      checkPending()
      await ctx.resume()
      checkPending()
      if (track.readyState === 'ended') throw new Error('Microphone track ended')
      const source = capture.source = ctx.createMediaStreamSource(new MediaStream([track]))
      const node = capture.node = new AudioWorkletNode(ctx, 'emotional-meet-mic', {
        channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1],
      })
      const epoch = nowMs() - ctx.currentTime * 1000
      node.port.onmessage = ({ data }) => {
        if (disposed || muted || mic !== capture) return
        const stamp = epoch + data.time
        pushAudioChunk({ peerId: selfPeerId, samples: data.pcm, timestampMs: stamp })
        const pcm16 = float32ToPcm16(data.pcm)
        onLocalPcm16k?.(pcm16, data.pcm, stamp)
        activeRelaySink?.(pcm16, stamp)
      }
      source.connect(node).connect(ctx.destination)
      registerPeer(selfPeerId, 'self')
      muted = Boolean(micOptions.muted ?? false)
      mic = capture
    } catch (error) {
      releaseCapture(capture)
      throw error
    } finally {
      if (starting === capture) starting = null
    }
  }

  function stopLocalMicrophone() {
    muted = true
    const capture = starting ?? mic
    starting = mic = null
    releaseCapture(capture)
  }

  function setMuted(nextMuted) {
    muted = Boolean(nextMuted)
    return muted
  }

  let activeRelaySink = null

  /**
   * Connect to Emotional Meet's non-WebRTC HTTP audio relay (`/api/rooms/:id/audio`).
   * Batches outgoing 16 kHz PCM16 frames and polls incoming multiplexed EMAU frames.
   */
  function connectHttpRelay({
    roomId,
    meetKey,
    peerId = selfPeerId,
    fetchImpl = globalThis.fetch,
    pollIntervalMs = 120,
    flushIntervalMs = 100,
    requestTimeoutMs = 5000,
    onError = error => console.warn('Audio relay request failed', error),
    onRecovery,
  }) {
    ensureActive()
    if (!roomId || !meetKey) throw new TypeError('roomId and meetKey are required')
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required')
    disconnectRelay()

    if (!usePacketTimestamps) liveTimer ??= setInterval(onTick, FRAME_MS)
    const requests = new Set()
    const failed = new Set()
    async function request(url, init) {
      const controller = new AbortController()
      requests.add(controller)
      const timer = setTimeout(() => controller.abort(new Error('Audio request timed out')), requestTimeoutMs)
      try {
        const response = await fetchImpl(url, { ...init, signal: controller.signal })
        if (!response.ok) {
          const error = new Error('Audio relay ' + init.method + ' HTTP ' + response.status)
          error.status = response.status
          throw error
        }
        const body = init.method === 'GET' ? await response.arrayBuffer() : null
        if (!stopped && failed.delete(init.method) && !failed.size) onRecovery?.()
        return { headers: response.headers, body }
      } catch (error) {
        if (!stopped) {
          failed.add(init.method)
          onError?.(error)
          if ([401, 403, 404].includes(error.status)) disconnectRelay()
        }
        return null
      } finally {
        clearTimeout(timer)
        requests.delete(controller)
      }
    }

    let afterSeq = 0
    let stopped = false
    let pulling = false
    let pushing = false
    const outboundQueue = []
    let outboundSamples = 0
    let latestStamp = 0

    activeRelaySink = (pcm16, stamp) => {
      if (stopped || muted) return
      outboundQueue.push(pcm16)
      outboundSamples += pcm16.length
      latestStamp = stamp
      // Only resume with the most recent quarter second of speech.
      while (outboundSamples > TARGET_SAMPLE_RATE / 4 && outboundQueue.length > 1) {
        outboundSamples -= outboundQueue.shift().length
      }
    }

    async function flushOutbound() {
      if (stopped || pushing || outboundSamples === 0) return
      if (muted || nowMs() - latestStamp > 500) {
        outboundQueue.length = 0
        outboundSamples = 0
        return
      }
      pushing = true
      const merged = new Int16Array(outboundSamples)
      let offset = 0
      while (outboundQueue.length) {
        const chunk = outboundQueue.shift()
        merged.set(chunk, offset)
        offset += chunk.length
      }
      outboundSamples = 0
      const body = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
      try {
        await request(`/api/rooms/${encodeURIComponent(roomId)}/audio`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Meet-Key': meetKey,
            'X-Meet-Peer': peerId,
            'X-Meet-Rate': String(TARGET_SAMPLE_RATE),
            'X-Meet-Channels': '1',
            'X-Meet-Format': 's16le',
            'X-Meet-Timestamp': String(Math.round(latestStamp || Date.now())),
          },
          body,
        })
      } finally {
        pushing = false
      }
    }

    async function pollInbound() {
      if (stopped || pulling || disposed) return
      pulling = true
      try {
        const url = `/api/rooms/${encodeURIComponent(roomId)}/audio?peer=${encodeURIComponent(peerId)}&after=${afterSeq}`
        const res = await request(url, {
          method: 'GET',
          headers: { 'X-Meet-Key': meetKey },
        })
        if (!res || stopped || disposed) return
        const seqHeader = Number(res.headers.get('X-Meet-Audio-Seq'))
        const buf = res.body
        if (buf.byteLength > 0) {
          const { maxSeq } = ingestPacketStream(buf, { ignorePeerId: peerId })
          if (maxSeq > afterSeq) afterSeq = maxSeq
        }
        if (Number.isFinite(seqHeader) && seqHeader > afterSeq) {
          afterSeq = seqHeader
        }
      } catch (err) {
        if (!stopped) onError?.(err)
      } finally {
        pulling = false
      }
    }

    const flushTimer = setInterval(() => void flushOutbound(), flushIntervalMs)
    const pollTimer = setInterval(() => void pollInbound(), pollIntervalMs)
    const stop = () => {
      stopped = true
      for (const controller of requests) controller.abort()
      if (!options.live) {
        clearInterval(liveTimer)
        liveTimer = undefined
      }
      pendingFrames = []
      activeRelaySink = null
      clearInterval(flushTimer)
      clearInterval(pollTimer)
      outboundQueue.length = 0
      outboundSamples = 0
    }
    relayDisposer = stop
    void pollInbound()
    return {
      flushOutbound,
      pollInbound,
      get afterSeq() {
        return afterSeq
      },
      disconnect() { if (relayDisposer === stop) disconnectRelay() },
    }
  }

  function disconnectRelay() {
    relayDisposer?.()
    relayDisposer = null
  }

  function dispose({ disposeEngine = false } = {}) {
    if (disposed) return
    disposed = true
    disconnectRelay()
    clearInterval(liveTimer)
    playbackOnly.clear()
    roster = null
    stopLocalMicrophone()
    for (const id of [...peers.keys()]) unregisterPeer(id)
    if (disposeEngine) {
      engine.dispose()
    }
  }

  return {
    engine,
    get selfPeerId() {
      return selfPeerId
    },
    get peerIds() {
      return [...peers.keys()]
    },
    get isMicActive() {
      return Boolean(mic)
    },
    get isMuted() {
      return muted
    },
    registerPeer,
    unregisterPeer,
    syncRoster,
    pushAudioChunk,
    ingestPacketStream,
    startLocalMicrophone,
    stopLocalMicrophone,
    setMuted,
    connectHttpRelay,
    disconnectRelay,
    dispose,
  }
}
