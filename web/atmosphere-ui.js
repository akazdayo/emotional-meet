// EmotionalVC Meeting UI & Off-Main-Thread Non-WebRTC Audio Integration for Emotional Meet.
import { defineEmotionalAtmosphere } from '/emotional-vc/dist/index.js'
import {
  createNonWebRTCAudioAdapter,
  encodeAudioPacket,
  MAX_ANALYSIS_PEERS,
} from '/audio-adapter.js'

defineEmotionalAtmosphere()

const MOOD_JA = {
  calibrating: {
    title: '基準計測中',
    short: '計測中',
    desc: '各参加者の普段の声高・抑揚ベースラインを学習しています（有声8秒）',
    tone: 'calibrating',
  },
  warm_flow: {
    title: '活発・好意的',
    short: '好調',
    desc: '自然な抑揚と温かみのある対話フローが続いています',
    tone: 'warm',
  },
  calm_neutral: {
    title: '穏やか・平常',
    short: '穏やか',
    desc: '落ち着いた安定したトーンで会議が進行しています',
    tone: 'calm',
  },
  tense_focus: {
    title: '張り詰めた緊張',
    short: '緊張',
    desc: '声の微細な硬さ・緊張気圧の上昇を検知しています',
    tone: 'tense',
  },
  awkward_freeze: {
    title: '凍りついた沈黙',
    short: '沈黙',
    desc: '発話後の気まずい間（1.2〜4.0秒）が発生しています',
    tone: 'awkward',
  },
  forced_harmony: {
    title: '表面合意（アビリーン警報）',
    short: '表面合意',
    desc: '棒読み・低Valenceと愛想笑いの乖離（同調圧力サイン）を検知しました',
    tone: 'abilene',
  },
  heavy_miasma: {
    title: '澱んだ空気（Miasma）',
    short: '澱み',
    desc: '発言の偏り・ため息・緊張による場の澱みが蓄積しています',
    tone: 'miasma',
  },
}

const METRICS_JA = [
  ['miasma', '場の澱み (Miasma)', '#e05388', false],
  ['tension', '緊張気圧 (Tension)', '#f08c42', false],
  ['forcedHarmony', '表面合意・愛想笑い', '#8a5cf6', false],
  ['awkwardSilence', '気まずい沈黙', '#2da89b', false],
  ['thermalGap', '話し手との温度差', '#e6a23c', false],
  ['dominanceImbalance', '発言独占・萎縮度', '#6366f1', false],
  ['valence', '快・不快 (Valence)', '#22b07d', true],
  ['arousal', '熱量・活性 (Arousal)', '#d97706', true],
]

let activeSession = null

function disposeActiveSession() {
  if (!activeSession) return
  const s = activeSession
  activeSession = null
  if (s.simTimer) clearInterval(s.simTimer)
  s.cleanupListeners?.()
  s.adapter?.dispose({ disposeEngine: false })
}

function deriveMuseMood(peer) {
  if (!peer?.emotion) return null
  const { emotion, prosody, calibration } = peer
  const p = calibration?.progress ?? 0
  const rawV = Number.isFinite(emotion.rawValence01) ? (emotion.rawValence01 - 0.5) * 2 : 0
  const rawA = Number.isFinite(emotion.rawArousal01) ? (emotion.rawArousal01 - 0.5) * 2 : 0
  const mix = p >= 0.35 ? 1 : Math.max(0, Math.min(1, (p - 0.15) / 0.2))
  const valence = mix * emotion.valence + (1 - mix) * (0.65 * emotion.valence + 0.35 * rawV)
  const arousal = mix * emotion.arousal + (1 - mix) * (0.65 * emotion.arousal + 0.35 * rawA)
  const forcedLaugh = prosody?.forcedLaughScore ?? 0
  const jitter = prosody?.vocalJitter ?? 0
  const sigh = prosody?.sighBreathiness ?? 0

  if (valence >= 0.14 && forcedLaugh < 0.5) return 'happy'
  if ((valence <= -0.14 && arousal >= 0.08) || (jitter >= 0.45 && arousal >= 0.1)) return 'angry'
  if ((valence <= -0.14 && arousal < 0.08) || (sigh >= 0.42 && valence < 0.05)) return 'sad'
  if (Math.abs(valence) < 0.1 && Math.abs(arousal) < 0.14) return 'normal'
  return null
}

// Synthesize multi-speaker non-WebRTC EMAU packets (16 kHz & 48 kHz PCM16LE)
// to test the full Abilene Paradox flow inside a room even with a single user.
function createDemoPacketGenerator() {
  const demoPeers = [
    { id: 'sim_alex_16k', name: 'Alex (模擬16kHz)', f0: 125, rate: 16000 },
    { id: 'sim_saki_48k', name: 'Saki (模擬48kHz)', f0: 225, rate: 48000 },
  ]
  let tick = 0
  let seq = 100000

  return {
    demoPeers,
    nextBatch(now) {
      tick++
      // Cycle: 0..400 calibrate (8s) -> 400..510 proposal -> 510..620 awkward silence -> 620..760 flat reply + forced laugh
      const phase = tick < 400 ? 'calibrate' : tick < 510 ? 'proposal' : tick < 620 ? 'silence' : 'forced'
      const chunks = []

      for (let idx = 0; idx < demoPeers.length; idx++) {
        const peer = demoPeers[idx]
        const samplesPerTick = (peer.rate * 20) / 1000 // 20ms chunk (320 @ 16k, 960 @ 48k)
        const buf = new Float32Array(samplesPerTick)
        let active = false
        let f0 = peer.f0
        let amp = 0.16
        let jitter = 0.003
        let breath = 0.01

        if (phase === 'calibrate') {
          active = tick % 20 < 16
          f0 = peer.f0 * (1 + 0.05 * Math.sin(tick * 0.12 + idx))
        } else if (phase === 'proposal') {
          active = idx === 0
          f0 = peer.f0 * (1.14 + 0.12 * Math.sin(tick * 0.25))
          amp = 0.26
        } else if (phase === 'silence') {
          active = false
        } else {
          active = idx === 1 && tick % 24 < 18
          // Monotone low-energy voice + sudden forced-laugh burst drop
          const burst = tick % 40 < 7
          f0 = burst ? peer.f0 * 1.28 : peer.f0 * 0.94
          amp = burst ? 0.24 * Math.exp(-(tick % 40) * 0.25) : 0.11
          jitter = 0.022
          breath = 0.07
        }

        if (active) {
          for (let i = 0; i < samplesPerTick; i++) {
            const t = (tick * samplesPerTick + i) / peer.rate
            const vibrato = 1 + jitter * Math.sin(2 * Math.PI * 6.5 * t)
            const w = 2 * Math.PI * f0 * vibrato * t
            const harmonic =
              0.65 * Math.sin(w) + 0.24 * Math.sin(2 * w) + 0.11 * Math.sin(3 * w)
            const noise = ((Math.sin((i + 1) * 12.9898 + tick) * 43758.5453) % 1) * breath
            buf[i] = amp * harmonic + noise
          }
        }

        chunks.push(
          encodeAudioPacket({
            seq: ++seq,
            peerId: peer.id,
            sampleRate: peer.rate,
            timestampMs: now,
            channels: 1,
            format: 's16le',
            samples: buf,
          }),
        )
      }

      const total = chunks.reduce((acc, c) => acc + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) {
        merged.set(c, offset)
        offset += c.byteLength
      }
      return { merged, phase }
    },
  }
}

function buildAtmospherePanel(container) {
  container.innerHTML = `
    <div class="atmoWrap">
      <div class="atmoMoodCard" data-tone="calibrating">
        <div class="atmoEyebrow">
          <span>場の空気（エッジWASM推論）</span>
          <b id="atmoConfidence">信頼度 0%</b>
        </div>
        <h3 id="atmoMoodTitle">基準計測中</h3>
        <p id="atmoMoodDesc">各参加者の普段の声高・抑揚ベースラインを学習しています（有声8秒）</p>
        <div class="atmoCalibRow">
          <span>キャリブレーション</span>
          <output id="atmoCalibPct">0%</output>
        </div>
        <div class="atmoBarTrack"><span id="atmoCalibFill"></span></div>
      </div>

      <div id="atmoAlert" class="atmoAlert" hidden></div>

      <div class="atmoMetrics">
        ${METRICS_JA.map(
          ([key, label, color, signed]) => `
          <div class="atmoMetric" data-metric="${key}">
            <div class="atmoMetricHead">
              <span>${label}</span>
              <b data-val="${key}">0.00</b>
            </div>
            <div class="atmoTrack ${signed ? 'signed' : ''}">
              <span data-bar="${key}" style="background:${color}"></span>
            </div>
          </div>`,
        ).join('')}
      </div>

      <div class="atmoControls">
        <label class="atmoCheck">
          <input type="checkbox" id="autoMuseSync" checked />
          <span>自分の声の感情を neo 表情に自動連動</span>
        </label>
        <button type="button" id="simAbileneBtn" class="atmoSimBtn">
          非WebRTC模擬会話で空気感を試す
        </button>
      </div>

      <div class="atmoPeersBlock">
        <p class="atmoSubhead">音声ストリーム状態 <small id="atmoPeerCount">0</small></p>
        <div id="atmoPeersList" class="atmoPeersList"></div>
      </div>

      <div class="atmoFooter">
        <span id="atmoTelemetry">Worker WASM · DSP 0 µs · 推論 0.00 ms</span>
        <a href="/debug" target="_blank" rel="noopener">生パラメータ検証 (/debug) ↗</a>
      </div>
    </div>
  `
}

async function mountMeetingAtmosphere({ room, peerId }) {
  disposeActiveSession()

  const bar = document.getElementById('roomAtmosphereBar')
  const panelEl = document.getElementById('atmospherePanel')
  if (!bar || !panelEl) return

  buildAtmospherePanel(panelEl)

  // MoQ already plays the remote audio. This adapter only feeds analysis.
  const engine = bar.engine
  const adapter = createNonWebRTCAudioAdapter(engine, {
    selfPeerId: peerId,
    live: true,
    onAnalysisError: failAnalysis,
  })
  const simBtn = document.getElementById('simAbileneBtn')
  simBtn.disabled = true
  const session = {
    roomId: room.id,
    peerId,
    bar,
    engine,
    adapter,
    ready: false,
    rosterMembers: window.emotionalMeetBridge?.getSession()?.members ?? [],
    syncCombinedRoster,
    failAnalysis,
    simActive: false,
    simTimer: null,
    simPeers: [],
    lastMuseSyncAt: 0,
    cleanupListeners: null,
  }
  activeSession = session

  function syncCombinedRoster() {
    const base = session.rosterMembers.length
      ? session.rosterMembers
      : [{ id: peerId, name: window.emotionalMeetBridge?.getSession()?.name || '自分' }]
    const full = base.length + 2 > MAX_ANALYSIS_PEERS
    if (full && session.simActive) stopSimulation()
    simBtn.disabled = full
    simBtn.title = full ? '模擬会話には空きが2人分必要です' : ''
    const combined = session.simActive ? [...base, ...session.simPeers] : base
    adapter.syncRoster(combined, peerId)
  }

  function renderSnapshot(snapshot) {
    if (activeSession !== session) return
    const { atmosphere: a, roomCalibration: rc, peers, telemetry } = snapshot
    const mood = MOOD_JA[a.moodLabel] || MOOD_JA.calibrating

    const moodShort = document.getElementById('moodShort')
    if (moodShort) moodShort.textContent = mood.short

    const inside = document.getElementById('inside')
    if (inside) {
      inside.style.setProperty('--atmo-miasma', a.miasma.toFixed(3))
      inside.style.setProperty('--atmo-tension', a.tension.toFixed(3))
    }

    const card = panelEl.querySelector('.atmoMoodCard')
    if (card) card.dataset.tone = mood.tone
    const titleEl = document.getElementById('atmoMoodTitle')
    if (titleEl) titleEl.textContent = mood.title
    const descEl = document.getElementById('atmoMoodDesc')
    if (descEl) descEl.textContent = mood.desc
    const confEl = document.getElementById('atmoConfidence')
    if (confEl) confEl.textContent = `信頼度 ${Math.round(a.confidence * 100)}%`

    const pct = Math.floor(rc.progress * 100) + '%'
    const calibPct = document.getElementById('atmoCalibPct')
    if (calibPct) calibPct.textContent = rc.allCalibrated ? '完了 (100%)' : pct
    const calibFill = document.getElementById('atmoCalibFill')
    if (calibFill) calibFill.style.width = Math.min(100, Math.round(rc.progress * 100)) + '%'

    const alertEl = document.getElementById('atmoAlert')
    if (alertEl) {
      if (a.forcedHarmony >= 0.35) {
        alertEl.hidden = false
        alertEl.textContent =
          'アビリーン・パラドックス注意：本音のトーン低下と愛想笑いの乖離が見られます。反対意見を出しやすい問いかけを試してください。'
      } else if (a.awkwardSilence >= 0.38) {
        alertEl.hidden = false
        alertEl.textContent =
          '発話後の長い沈黙を検知しました。論点の整理や指名で話しやすさを補えます。'
      } else {
        alertEl.hidden = true
      }
    }

    for (const [key, , , signed] of METRICS_JA) {
      const value = a[key] ?? 0
      const valNode = panelEl.querySelector(`[data-val="${key}"]`)
      const barNode = panelEl.querySelector(`[data-bar="${key}"]`)
      if (valNode) {
        const formatted = value.toFixed(2)
        valNode.textContent = signed && value > 0 ? '+' + formatted : formatted
      }
      if (barNode) {
        if (signed) {
          barNode.style.marginLeft = 50 + Math.min(0, value) * 50 + '%'
          barNode.style.width = Math.min(50, Math.abs(value) * 50) + '%'
        } else {
          barNode.style.marginLeft = '0'
          barNode.style.width = Math.min(100, Math.max(0, value * 100)) + '%'
        }
      }
    }

    // Update participant tiles speaking state & sidebar peer diagnostics
    const nameLookup = new Map()
    for (const m of session.rosterMembers) nameLookup.set(m.id, m.name)
    for (const m of session.simPeers) nameLookup.set(m.id, m.name)

    const peerMap = new Map(peers.map((p) => [p.peerId, p]))
    document.querySelectorAll('.person[data-member]').forEach((tile) => {
      const p = peerMap.get(tile.dataset.member)
      tile.classList.toggle('speaking', Boolean(p?.isSpeaking))
    })

    const peerCountEl = document.getElementById('atmoPeerCount')
    if (peerCountEl) {
      const extra = Math.max(0, session.rosterMembers.length - MAX_ANALYSIS_PEERS)
      peerCountEl.textContent = `${snapshot.activeSpeakerCount}/${peers.length} 発話中` +
        (extra ? `（ほか${extra}人は通話のみ）` : '')
    }

    const peersListEl = document.getElementById('atmoPeersList')
    if (peersListEl) {
      peersListEl.innerHTML = peers
        .map((p) => {
          const disp =
            (nameLookup.get(p.peerId) || p.peerId.slice(0, 8)) +
            (p.role === 'self' ? '（自分）' : '')
          const cal =
            p.calibration.status === 'calibrated'
              ? '補正完了'
              : p.calibration.voicedDurationMs > 0
                ? `学習 ${Math.floor(p.calibration.progress * 100)}%`
                : '未発話（待機）'
          const f0 = p.prosody.pitchHz ? `${Math.round(p.prosody.pitchHz)}Hz` : '—'
          const v = (p.emotion.valence >= 0 ? '+' : '') + p.emotion.valence.toFixed(2)
          return `<div class="atmoPeerRow ${p.isSpeaking ? 'active' : ''}">
            <span class="atmoDot"></span>
            <strong>${disp.replace(/[<>&]/g, '')}</strong>
            <small>${cal} · ${f0} · V:${v}</small>
          </div>`
        })
        .join('')
    }

    const telEl = document.getElementById('atmoTelemetry')
    if (telEl) {
      const modeLabel = engine.executionMode === 'worker' ? 'Worker WASM' : 'Main WASM'
      telEl.textContent = `${modeLabel} · DSP ${Math.round(telemetry.wasmFrameProcessTimeUs)} µs · 推論 ${(telemetry.wasmInferenceTimeUs / 1000).toFixed(2)} ms`
    }

    // Auto-sync neo expression from local speaker's voice emotion (ON by default)
    const autoMuse = document.getElementById('autoMuseSync')
    if (autoMuse ? autoMuse.checked : true) {
      const me = peerMap.get(peerId)
      const now = performance.now()
      if (
        me &&
        me.isSpeaking &&
        me.calibration.progress >= 0.15 &&
        now - session.lastMuseSyncAt > 1500
      ) {
        const nextMood = deriveMuseMood(me)
        if (nextMood && window.emotionalMeetBridge?.setAutoMood(nextMood)) {
          session.lastMuseSyncAt = now
        }
      }
    }
  }

  const onAtmosphereChange = (ev) => renderSnapshot(ev.detail)
  bar.addEventListener('atmosphere-change', onAtmosphereChange)

  const onMoqAudio = (ev) => {
    if (activeSession !== session || !session.ready) return
    const { peerId: speakerId, samples, sampleRate } = ev.detail || {}
    if (!speakerId || !samples) return
    try {
      adapter.pushAudioChunk({
        peerId: speakerId,
        samples,
        sampleRate: sampleRate || 48000,
        channels: 1,
        format: 'f32le',
      })
    } catch (error) {
      failAnalysis(error)
    }
  }
  window.addEventListener('emeet:moq-audio', onMoqAudio)

  function stopSimulation() {
    session.simActive = false
    clearInterval(session.simTimer)
    session.simTimer = null
    session.simPeers = []
    simBtn.textContent = '非WebRTC模擬会話で空気感を試す'
    simBtn.setAttribute('aria-pressed', 'false')
  }

  function failAnalysis(error) {
    if (activeSession !== session) return
    console.error('EmotionalVC analysis failed', error)
    stopSimulation()
    simBtn.disabled = true
    disposeActiveSession()
    const message = '音声分析を停止しました。再入室してお試しください。'
    panelEl.textContent = message
    window.emotionalMeetBridge?.notify(message)
  }

  const onSimClick = () => {
    if (activeSession !== session || !session.ready || simBtn.disabled) return
    if (session.simActive) {
      stopSimulation()
      syncCombinedRoster()
      return
    }
    const gen = createDemoPacketGenerator()
    session.simActive = true
    session.simPeers = gen.demoPeers
    syncCombinedRoster()
    simBtn.textContent = '模擬会話ストリームを停止'
    simBtn.setAttribute('aria-pressed', 'true')
    session.simTimer = setInterval(() => {
      if (activeSession !== session || !session.simActive) return
      try {
        const { merged } = gen.nextBatch(performance.now())
        adapter.ingestPacketStream(merged, { ignorePeerId: peerId })
      } catch (error) {
        failAnalysis(error)
      }
    }, 20)
  }
  simBtn?.addEventListener('click', onSimClick)

  session.cleanupListeners = () => {
    bar.removeEventListener('atmosphere-change', onAtmosphereChange)
    window.removeEventListener('emeet:moq-audio', onMoqAudio)
    simBtn?.removeEventListener('click', onSimClick)
  }

  try {
    await engine.init()
    if (activeSession !== session) return
    session.ready = true
    syncCombinedRoster()
  } catch (err) {
    failAnalysis(err)
  }
}

window.addEventListener('emeet:enter', (ev) => {
  void mountMeetingAtmosphere(ev.detail)
})

window.addEventListener('emeet:roster', (ev) => {
  if (!activeSession || activeSession.roomId !== ev.detail.roomId) return
  activeSession.rosterMembers = ev.detail.members ?? []
  if (!activeSession.ready) return
  try {
    activeSession.syncCombinedRoster()
  } catch (error) {
    activeSession.failAnalysis(error)
  }
})

window.addEventListener('emeet:leave', () => {
  disposeActiveSession()
})
