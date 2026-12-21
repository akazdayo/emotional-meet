# EmotionalVC WASM measurements

All scenario checks passed. The stimuli are deterministic synthetic signals. They test the engine’s dynamics and numerical behavior. They cannot establish emotion recognition accuracy, intent or group agreement in real conversations.

**Model** Embedded audeering/wav2small weights.
The release module is **218,989 bytes raw** and **106,263 bytes gzipped** at level 9.

## Throughput

Node v24.22.2 · V8 13.6.233.17-node.63 · Apple M3 · darwin 27.2.0 arm64

Each distribution shows **p50 / p95 / p99** using nearest ranks. A fresh WebAssembly instance runs 5 s of warmup and 100 s of measured room audio per row. All peers speak simultaneously at 16 kHz. Each processes 50 frames and one non-overlapping inference window per second.

| Peers | DSP frame (µs) | Inference (ms) | Room tick (ms) | Ticks >20 ms | RTF | CPU equivalent | Process CPU |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0.792 / 0.875 / 2.166 | 0.950 / 1.889 / 2.890 | 0.001 / 0.002 / 0.951 | 0/5000 | 0.0012 | 0.12% | 0.11% |
| 3 | 0.792 / 1.000 / 2.208 | 0.941 / 1.997 / 2.581 | 0.003 / 0.907 / 1.150 | 0/5000 | 0.0034 | 0.34% | 0.33% |
| 5 | 0.792 / 1.000 / 2.125 | 0.938 / 1.675 / 2.525 | 0.005 / 0.944 / 1.218 | 0/5000 | 0.0055 | 0.55% | 0.52% |
| 8 | 0.750 / 0.916 / 1.083 | 0.884 / 1.037 / 1.531 | 0.008 / 0.905 / 1.003 | 0/5000 | 0.0077 | 0.77% | 0.77% |

DSP measures one WASM push. Inference measures one WASM infer call. Room ticks include copying precomputed PCM, all pushes, all due inferences, snapshot aggregation and timing overhead. Inference windows coincide, so the tick tails show burst costs that the average can hide. RTF divides elapsed wall time by room duration. CPU equivalent is 100 × RTF. Process CPU uses Node’s user plus system time divided by the same duration and may include helper threads. Browser capture, resampling and rendering are outside these measurements.

## Calibration

Two stationary three-harmonic voices at 110 Hz (gain 0.05) and 230 Hz (gain 0.24) start together. After 10 s the largest absolute corrected A/D/V value is 0.0001 (limit 0.1) and maximum baseline error is 0.0415 Hz (limit 5 Hz).

| Time (s) | Voice | Progress | Baseline (Hz) | Arousal | Dominance | Valence |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 2.5 | low | 0.3125 | 110.00 | 0.0000 | 0.0000 | 0.0000 |
| 2.5 | high | 0.3125 | 230.04 | 0.0000 | 0.0000 | 0.0000 |
| 8 | low | 1.0000 | 110.00 | 0.0000 | 0.0000 | 0.0000 |
| 8 | high | 1.0000 | 230.04 | 0.0000 | 0.0000 | 0.0000 |
| 10 | low | 1.0000 | 110.00 | 0.0000 | 0.0000 | 0.0000 |
| 10 | high | 1.0000 | 230.04 | -0.0001 | 0.0000 | -0.0001 |

## Spike rejection

After 10 s of the low voice, full-scale uniform noise replaces it for 200 ms. The acceptance limit is **< 0.035** maximum absolute change from the last pre-burst output across all ten frames. The final column applies the same limit to differences against a synchronized unperturbed run through 2 s after the burst, including delayed inference effects. The engine runs inference on every window and uses the result for subsequent emotion scoring only when at least 20% of samples are in voiced frames and those frames carry more energy than the unvoiced frames combined.

| Metric | Baseline | Raw Δ | Instant log Δ | Linear EMA Δ | Engine Δ | Extended Δ vs control |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| tension | 0.0002 | 0.1100 | 0.2986 | 0.0055 | 0.0163 | 0.0164 |
| miasma | 0.0001 | 0.0976 | 0.2738 | 0.0047 | 0.0142 | 0.0143 |

Raw scores invert the instantaneous log transform with (10ʸ − 1) / 9. The linear comparison uses the same raw input changes with a 2.5 s symmetric EMA, no log and no slew cap. Small signals can be amplified by the log transform.

## Abilene scenario

After the same two-voice calibration, the first speaker makes a modulated proposal and both fall silent for 1.8 s. The second responds at a fixed 240 Hz with 400 ms laughter and snicker events every second, then varies pitch rapidly with periodic sigh events. Both return to their calibration tones. Event probabilities enter via the SDK. The engine derives valence from PCM. The reply frequency was selected from a sweep of tones for lower predicted valence than the 230 Hz baseline. This is a controlled response test, not an independent test of emotion recognition.

| End (s) | Phase | Reply valence | Flatness | Silence | Forced harmony | Tension | Miasma |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | proposal | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 0.2362 | 0.1526 |
| 3.8 | silence | 0.0000 | 0.0000 | 0.1004 | 0.0000 | 0.1886 | 0.1565 |
| 7.8 | flat reply | -0.2787 | 0.9937 | 0.0609 | 0.5527 | 0.2282 | 0.3405 |
| 15.8 | strain | 0.2910 | 0.0000 | 0.0224 | 0.2477 | 0.6713 | 0.5904 |
| 27.8 | recovery | -0.0085 | 0.9986 | 0.0050 | 0.0553 | 0.1806 | 0.1896 |

Maximum 20 ms miasma step was 0.002513 against a slew limit of 0.003600. [Machine-readable results](benchmarks/results.json) include the 200 ms trace, per-stage checks, sample counts and binary hashes.

## Reproduction

With dependencies installed and wasm32-unknown-unknown available, run `npm run benchmark` from the repository root. This rebuilds the module and SDK, writes both reports and exits unsuccessfully if a scenario check fails. Timing varies with host load and runtime.
