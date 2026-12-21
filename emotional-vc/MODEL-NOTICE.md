# Model attribution

[Wav2Small2.0](https://huggingface.co/audeering/wav2small) by audEERING GmbH is provided for research under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). See the [upstream license](https://huggingface.co/audeering/wav2small/blob/main/LICENSE) and [model card](https://huggingface.co/audeering/wav2small/blob/main/README.md).

The original model.safetensors is supplied unchanged. The packed parameters embedded in atmosphere_core.wasm are adapted from this checkpoint, with inference-only tensors selected, batch normalization folded into affine coefficients and float32 values reordered for the Rust implementation. These adapted parameters are distributed under the same CC BY-NC-SA 4.0 license. Keep this notice with copies of the model and its adaptations.
