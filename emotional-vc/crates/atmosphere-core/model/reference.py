"""Optional PyTorch parity check for the packed VGG7 (training tools only)."""
import math
import json
import struct
from pathlib import Path

import torch
from torch.nn import functional as F


def reference(signal, path):
    weights = torch.frombuffer(bytearray(path.read_bytes()), dtype=torch.float32)

    def take(*shape):
        nonlocal weights
        count = math.prod(shape)
        result, weights = weights[:count], weights[count:]
        return result.reshape(shape)

    signal = signal - signal.mean()
    signal = signal / torch.sqrt(signal.square().mean() + 1e-7)
    spectrum = sum(F.conv1d(signal[None, None], take(33, 1, 64), stride=32).square()
                   for _ in range(2))
    mel = spectrum.transpose(1, 2) @ take(33, 26)
    x = 10 * torch.log10(mel[:, None].clamp_min(1e-10))
    for layer in range(7):
        x = F.conv2d(x, take(13, x.size(1), 3, 3), padding=1)
        x = F.relu(x * take(13, 1, 1) + take(13, 1, 1))
        if layer == 2:
            x = F.max_pool2d(x, 3, stride=2, padding=1)
    values = F.conv2d(x, take(13, 13, 1, 1), take(13))
    logits = F.conv2d(x, take(13, 13, 1, 1), take(13))
    x = (values * logits.softmax(2)).sum(2)
    features = torch.cat([x, x @ x.transpose(1, 2)], dim=2)
    result = F.linear(features.flatten(1), take(3, 338), take(3))
    assert weights.numel() == 0
    return result.clamp(0, 1).flatten().tolist()


def checkpoint_reference(signal, path):
    """Independent forward pass on the original checkpoint, without BN folding."""
    data = bytearray(path.read_bytes())
    length, = struct.unpack_from("<Q", data)
    header = json.loads(data[8:8+length])

    def param(name):
        info = header[name]
        assert info["dtype"] == "F32"
        start, end = info["data_offsets"]
        return torch.frombuffer(data, dtype=torch.float32, offset=8+length+start,
                                count=(end-start)//4).reshape(info["shape"])

    signal = signal - signal.mean()
    signal = signal / torch.sqrt(signal.square().mean() + 1e-7)
    power = sum(F.conv1d(signal[None, None],
                         param(f"vgg7.spectrogram_extractor.conv_{part}.weight"),
                         stride=32).square() for part in ("real", "imag"))
    mel = power.transpose(1, 2) @ param("vgg7.logmel_extractor.melW")
    floor = param("vgg7.logmel_extractor.amin")
    x = 10 * torch.log10(torch.maximum(mel[:, None], floor))
    for layer in range(1, 8):
        prefix = f"vgg7.l{layer}."
        x = F.conv2d(x, param(prefix + "conv.weight"), padding=1)
        x = F.relu(F.batch_norm(x, *(param(prefix + "norm." + key)
                                     for key in ("running_mean", "running_var",
                                                 "weight", "bias"))))
        if layer == 3:
            x = F.max_pool2d(x, 3, stride=2, padding=1)
    values, scores = (F.conv2d(x, param(f"vgg7.{head}.weight"),
                               param(f"vgg7.{head}.bias")) for head in ("lin", "sof"))
    x = (values * scores.softmax(2)).sum(2)
    features = torch.cat([x, x @ x.transpose(1, 2)], dim=2)
    return F.linear(features.flatten(1), param("adv.weight"),
                    param("adv.bias")).clamp(0, 1).flatten().tolist()


if __name__ == "__main__":
    root = Path(__file__).parent
    official = json.loads((root / "manifest.json").read_text())["source"] == "audeering/wav2small"
    for period in (32, 73, 144):
        signal = (torch.arange(16000) % period).float() / 256
        packed = reference(signal, root / "weights.bin")
        if official:
            original = checkpoint_reference(signal, root / "model.safetensors")
            torch.testing.assert_close(torch.tensor(packed), torch.tensor(original),
                                       atol=1e-5, rtol=0)
            print(original)
        else:
            print(packed)
