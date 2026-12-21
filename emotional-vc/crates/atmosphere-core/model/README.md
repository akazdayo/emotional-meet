# Wav2Small2.0 coefficients

Check `manifest.json` for the source and SHA-256 of the packed bytes in this build. The Rust module embeds `weights.bin` at compile time. No HTTP calls occur during inference.

## Official checkpoint

The [audEERING model card](https://huggingface.co/audeering/wav2small/blob/main/README.md) defines the 16 kHz Wav2Small2.0 architecture and identifies the model as research-only under [CC BY-NC-SA 4.0](https://huggingface.co/audeering/wav2small/blob/main/LICENSE). Review these terms before use or redistribution. To install the upstream parameters, run from the repository root

```sh
python3 crates/atmosphere-core/model/pack.py --download
cargo build --release --target wasm32-unknown-unknown
```

Alternatively, supply `--checkpoint /path/to/model.safetensors` instead of `--download`. The converter checks [the published SHA-256](https://huggingface.co/audeering/wav2small/blob/main/model.safetensors) before parsing, validates tensor shapes and folds batch normalization into an affine scale and offset per output channel with epsilon 0.00001. It writes 15,888 little-endian float32 values in DFT real, DFT imaginary, mel matrix, seven convolution/scale/offset groups, linear and softmax projections, ADV readout order. All weights retain PyTorch row-major order. Rebuild browser assets and rerun benchmarks after changing parameters.

## Offline fixture

When `source` is `synthetic-prosody`, the parameters exercise the full network with an independently designed signal-processing fixture. They contain no audEERING checkpoint data. To reproduce, run `python3 -B crates/atmosphere-core/model/fallback.py` with NumPy 2.5.5. Platform arithmetic may affect the last bits.

The fixture uses log-mel energy thresholds and temporal/spectral difference filters, six identity convolution blocks, uniform temporal attention, and a ridge readout fitted on 384 synthetic waveforms. Targets are hand-authored combinations of fundamental frequency, harmonic brightness, amplitude modulation and noise. They carry no human emotion annotations. Only timing and integration checks are meaningful with these weights. They cannot validate real-world emotion inference or the accuracy of the upstream model.
