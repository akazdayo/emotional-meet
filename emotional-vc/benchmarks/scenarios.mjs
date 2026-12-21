import { createAtmosphereEngine } from '../dist/engine.js';

const ids = ['low', 'high'];
const neutral = [[110, .05], [230, .24]];
const zero = new Float32Array(320);

function oscillator(seed) {
  let phase = 0;
  return ([hz, gain, noise = 0]) => {
    const pcm = new Float32Array(320);
    for (let i = 0; i < pcm.length; ++i) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const x = seed / 2 ** 31 - 1;
      pcm[i] = gain * (.72 * Math.sin(phase) + .2 * Math.sin(2 * phase) + .08 * Math.sin(3 * phase)) + noise * x;
      phase += 2 * Math.PI * hz / 16000;
    }
    return pcm;
  };
}

async function room(bytes, count) {
  const engine = createAtmosphereEngine({}, bytes);
  await engine.init();
  const voices = ids.slice(0, count).map((peerId, i) => {
    engine.registerPeer({ peerId, role: i ? 'remote' : 'self' });
    return oscillator(703 + i);
  });
  let ms = 0;
  function step(inputs, events) {
    ms += 20;
    if (events) engine.pushParalinguisticEvents('high',
      { laughter: 0, snicker: 0, sigh: 0, throatClear: 0, ...events }, ms);
    voices.forEach((gen, i) => engine.pushPcm16k(ids[i], inputs[i] ? gen(inputs[i]) : zero, ms));
    return engine.getSnapshot(ms);
  }
  const checkpoints = [];
  let snapshot;
  for (let i = 1; i <= 500; i++) {
    snapshot = step(neutral);
    if ([125, 400, 500].includes(i)) checkpoints.push({
      ms, peers: snapshot.peers.map(({peerId, calibration, emotion}) => ({
        peerId, ...calibration, valence: emotion.valence, arousal: emotion.arousal, dominance: emotion.dominance
      }))
    });
  }
  return { step, checkpoints, snapshot, dispose: () => engine.dispose() };
}

async function spike(bytes) {
  const test = await room(bytes, 1);
  const control = await room(bytes, 1);
  const metrics = {};
  for (const key of ['tension', 'miasma']) metrics[key] = {
    baseline: test.snapshot.atmosphere[key], maxAbsChange: 0, peakInstantLogChange: 0,
    peakRawChange: 0, peakLinearChange: 0, maxVsControl: 0, maxVsControlThrough2s: 0
  };
  // Recover unsmoothed [0,1] inputs from the debug log scores.
  const inverse = y => Math.expm1(y * Math.log(10)) / 9;
  const linear = { tension: 0, miasma: 0 };
  const abs = Math.abs;
  for (let i = 0; i < 110; i++) {
    const s = test.step(i < 10 ? [[110, 0, 1]] : neutral);
    const ref = control.step(neutral);
    for (const [key, m] of Object.entries(metrics)) {
      const delta = abs(s.atmosphere[key] - ref.atmosphere[key]);
      m.maxVsControlThrough2s = Math.max(m.maxVsControlThrough2s, delta);
      if (i >= 10) continue;
      const y = s.instantLogMetrics[key], start = test.snapshot.instantLogMetrics[key];
      const rawDelta = inverse(y) - inverse(start);
      linear[key] += (1 - Math.exp(-20/2500)) * (rawDelta - linear[key]);
      m.maxAbsChange = Math.max(m.maxAbsChange, abs(s.atmosphere[key] - m.baseline));
      m.peakInstantLogChange = Math.max(m.peakInstantLogChange, abs(y - start));
      m.peakRawChange = Math.max(m.peakRawChange, abs(rawDelta));
      m.peakLinearChange = Math.max(m.peakLinearChange, abs(linear[key]));
      m.maxVsControl = Math.max(m.maxVsControl, delta);
    }
  }
  test.dispose();
  control.dispose();
  return metrics;
}

export async function scenarios(bytes) {
  const { step, snapshot, checkpoints, dispose } = await room(bytes, 2);
  const calibration = {
    checkpoints,
    neutralMaxAbs: Math.max(...snapshot.peers.flatMap(({emotion: e}) => [e.valence,e.arousal,e.dominance].map(Math.abs))),
    pitchMaxErrorHz: Math.max(...snapshot.peers.map((p,i) => Math.abs(p.calibration.baselinePitchHz - neutral[i][0])))
  };
  const trace = [];
  let previous = snapshot.atmosphere.miasma;
  let largestMiasmaStep = 0;
  function phase(name, duration, stimulus) {
    let point;
    for (let t = 0; t < duration; t += 20) {
      const s = step(...stimulus(t));
      const { awkwardSilence, forcedHarmony, tension, miasma } = s.atmosphere;
      largestMiasmaStep = Math.max(largestMiasmaStep, Math.abs(previous - miasma));
      previous = miasma;
      if ((t+20) % 200 === 0) {
        point = { phase: name, ms: s.timestampMs - 10000, awkwardSilence, forcedHarmony, tension, miasma,
          responderValence: s.peers[1].emotion.valence, responderFlatness: s.peers[1].prosody.intonationFlatness };
        trace.push(point);
      }
    }
    return point;
  }
  const proposal = phase('proposal', 2000, t => [[[135 + 20 * Math.sin(t / 140), .18]]]);
  const silence = phase('silence', 1800, () => [[]]);
  const reply = phase('flat reply', 4000, t => [[null, [240, .08]], t % 1000 >= 600 ? { laughter: .92, snicker: .72 } : null]);
  const strain = phase('strain', 8000, t => [[null, [300 + 38 * Math.sin(t / 42), .46, .03]], t % 2000 >= 1400 ? { sigh: .9 } : null]);
  const recovery = phase('recovery', 12000, () => [neutral]);
  dispose();
  const abilene = { trace, endpoints: [proposal, silence, reply, strain, recovery], largestMiasmaStep };
  const spikeRejection = await spike(bytes);
  const checks = {
    calibrated: snapshot.roomCalibration.allCalibrated && calibration.pitchMaxErrorHz < 5 && calibration.neutralMaxAbs < .1,
    spikeBelow035: Object.values(spikeRejection).every(m => m.maxAbsChange < .035),
    delayedSpikeBelow035: Object.values(spikeRejection).every(m => m.maxVsControlThrough2s < .035),
    silenceRises: silence.awkwardSilence > proposal.awkwardSilence,
    harmonyRises: reply.forcedHarmony > silence.forcedHarmony,
    flatReply: reply.responderFlatness > .8,
    negativeReply: reply.responderValence < 0,
    miasmaRises: strain.miasma > reply.miasma,
    miasmaDecays: recovery.miasma < strain.miasma,
    slewLimited: largestMiasmaStep <= .003601
  };
  return { calibration, spikeRejection, abilene, checks };
}
