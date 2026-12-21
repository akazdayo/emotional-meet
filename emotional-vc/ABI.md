Each engine owns one WASM instance. No imports. All pointers are byte addresses. All exports below.
- configure(provisionalMs,targetMs,driftMs,kappa,attackMs,releaseMs,slew) f32 args
- register_peer(slot), unregister_peer(slot), reset_calibration(slot) slots 0..31, reset 32 for all
- pcm_ptr() fixed buffer max 16000 f32. push(slot,len,timestampMs:f64) -> 1 if inference due, else 0. Send one frame at a time. If due immediately call infer(slot) (timed separately, 1s window every 1s, applies from next frame).
- events(slot,laughter,snicker,sigh,throatClear,timestampMs:f64) scores f32
- snapshot(timestampMs:f64) -> ptr to f32 array: 14 room values (10 atmosphere incl mood then 4 instant in CONTRACT order, mood zero based). Followed by 16 floats per slot: speaking,vad,progress,voicedMs,baselinePitch,valence,arousal,dominance,rawArousal,rawDominance,rawValence,pitch,flatness,jitter,breathiness,forcedLaugh. 0 pitch means null. status derive from progress (0 uncalibrated, >=1 calibrated). Refresh memory views after calls if buffer changed. Timestamp monotone room clock, push timestamp denotes frame end. Room automatically advances on timestamp change, snapshot flushes pending timestamp. 
