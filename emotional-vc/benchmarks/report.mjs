const d = n => Math.abs(n) < .00005 ? '0.0000' : n.toFixed(4);
const latency = v => [v.p50, v.p95, v.p99].map(x => x.toFixed(3)).join(' / ');
const rows = (data, format) => data.map(item => '| ' + format(item).join(' | ') + ' |').join('\n');

export function markdown({environment: env, wasm, warmupSeconds, measuredSeconds, timings,
                          calibration, spikeRejection, abilene, checks}) {
  const failed = Object.keys(checks).filter(k => !checks[k]);
  return `# EmotionalVC WASM measurements

${failed.length ? '**Failed checks** ' + failed.join(', ') : 'All scenario checks passed.'} The stimuli are deterministic synthetic signals. They test the engine’s dynamics and numerical behavior. They cannot establish emotion recognition accuracy, intent or group agreement in real conversations.

**Model** ${wasm.model === 'audeering/wav2small' ? 'Embedded audeering/wav2small weights.' : 'Embedded fallback (' + wasm.model + '). These timings and responses do not validate the pretrained audeering/wav2small checkpoint.'}
The release module is **${wasm.rawBytes.toLocaleString('en-US')} bytes raw** and **${wasm.gzipBytes.toLocaleString('en-US')} bytes gzipped** at level 9.

## Throughput

Node ${env.node} · V8 ${env.v8} · ${env.cpu} · ${env.os}

Each distribution shows **p50 / p95 / p99** using nearest ranks. A fresh WebAssembly instance runs ${warmupSeconds} s of warmup and ${measuredSeconds} s of measured room audio per row. All peers speak simultaneously at 16 kHz. Each processes 50 frames and one non-overlapping inference window per second.

| Peers | DSP frame (µs) | Inference (ms) | Room tick (ms) | Ticks >20 ms | RTF | CPU equivalent | Process CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows(timings, t => [t.peers, latency(t.frameUs), latency(t.inferenceMs), latency(t.roomTickMs), t.ticksOver20ms + '/' + t.roomTickMs.n, d(t.rtf), t.realtimeCpuEquivalentPct.toFixed(2)+'%', t.processCpuPct.toFixed(2)+'%'])}

DSP measures one WASM push. Inference measures one WASM infer call. Room ticks include copying precomputed PCM, all pushes, all due inferences, snapshot aggregation and timing overhead. Inference windows coincide, so the tick tails show burst costs that the average can hide. RTF divides elapsed wall time by room duration. CPU equivalent is 100 × RTF. Process CPU uses Node’s user plus system time divided by the same duration and may include helper threads. Browser capture, resampling and rendering are outside these measurements.

## Calibration

Two stationary three-harmonic voices at 110 Hz (gain 0.05) and 230 Hz (gain 0.24) start together. After 10 s the largest absolute corrected A/D/V value is ${d(calibration.neutralMaxAbs)} (limit 0.1) and maximum baseline error is ${d(calibration.pitchMaxErrorHz)} Hz (limit 5 Hz).

| Time (s) | Voice | Progress | Baseline (Hz) | Arousal | Dominance | Valence |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
${rows(calibration.checkpoints.flatMap(c => c.peers.map(p => [c.ms/1000, p])), ([t,p]) => [t,p.peerId,d(p.progress),p.baselinePitchHz?.toFixed(2) ?? '—',d(p.arousal),d(p.dominance),d(p.valence)])}

## Spike rejection

After 10 s of the low voice, full-scale uniform noise replaces it for 200 ms. The acceptance limit is **< 0.035** maximum absolute change from the last pre-burst output across all ten frames. The final column applies the same limit to differences against a synchronized unperturbed run through 2 s after the burst, including delayed inference effects. The engine runs inference on every window and uses the result for subsequent emotion scoring only when at least 20% of samples are in voiced frames and those frames carry more energy than the unvoiced frames combined.

| Metric | Baseline | Raw Δ | Instant log Δ | Linear EMA Δ | Engine Δ | Extended Δ vs control |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows(Object.entries(spikeRejection), ([key,m]) => [key,...[m.baseline,m.peakRawChange,m.peakInstantLogChange,m.peakLinearChange,m.maxAbsChange,m.maxVsControlThrough2s].map(d)])}

Raw scores invert the instantaneous log transform with (10ʸ − 1) / 9. The linear comparison uses the same raw input changes with a 2.5 s symmetric EMA, no log and no slew cap. Small signals can be amplified by the log transform.

## Abilene scenario

After the same two-voice calibration, the first speaker makes a modulated proposal and both fall silent for 1.8 s. The second responds at a fixed 240 Hz with 400 ms laughter and snicker events every second, then varies pitch rapidly with periodic sigh events. Both return to their calibration tones. Event probabilities enter via the SDK. The engine derives valence from PCM. The reply frequency was selected from a sweep of tones for lower predicted valence than the 230 Hz baseline. This is a controlled response test, not an independent test of emotion recognition.

| End (s) | Phase | Reply valence | Flatness | Silence | Forced harmony | Tension | Miasma |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows(abilene.endpoints, p => [p.ms/1000,p.phase,...[p.responderValence,p.responderFlatness,p.awkwardSilence,p.forcedHarmony,p.tension,p.miasma].map(d)])}

Maximum 20 ms miasma step was ${abilene.largestMiasmaStep.toFixed(6)} against a slew limit of 0.003600. [Machine-readable results](benchmarks/results.json) include the 200 ms trace, per-stage checks, sample counts and binary hashes.

## Reproduction

With dependencies installed and wasm32-unknown-unknown available, run \`npm run benchmark\` from the repository root. This rebuilds the module and SDK, writes both reports and exits unsuccessfully if a scenario check fails. Timing varies with host load and runtime.
`;
}
