"""Pack audEERING's Wav2Small2.0 checkpoint. Standard library only."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import struct
import urllib.request

URL = "https://huggingface.co/audeering/wav2small/resolve/main/model.safetensors"
EXPECTED = "86ccef83ce942ff34299a44684e9b69bf37021dd4b69325c0dcb3decb0df2f4d"
ROOT = Path(__file__).resolve().parent


def pack(raw):
    if hashlib.sha256(raw).hexdigest() != EXPECTED:
        raise ValueError("unexpected checkpoint digest")
    size, = struct.unpack_from("<Q", raw)
    header = json.loads(raw[8:8+size])

    def get(name, *shape):
        tensor = header[name]
        start, end = tensor["data_offsets"]
        if tensor["shape"] != list(shape) or tensor["dtype"] != "F32":
            raise ValueError(f"unexpected tensor {name}: {tensor}")
        return struct.unpack(f"<{math.prod(shape)}f", raw[8+size+start:8+size+end])

    values = []
    for part in ("real", "imag"):
        values.extend(get(f"vgg7.spectrogram_extractor.conv_{part}.weight", 33, 1, 64))
    values.extend(get("vgg7.logmel_extractor.melW", 33, 26))
    for layer in range(1, 8):
        prefix = f"vgg7.l{layer}."
        values.extend(get(prefix + "conv.weight", 13, 1 if layer == 1 else 13, 3, 3))
        gamma, beta, mean, var = [
            get(prefix + "norm." + name, 13)
            for name in ("weight", "bias", "running_mean", "running_var")
        ]
        scale = [g / math.sqrt(v + 1e-5) for g, v in zip(gamma, var)]
        values.extend(scale)
        values.extend(b - m*s for b, m, s in zip(beta, mean, scale))
    for name in ("lin", "sof"):
        values.extend(get(f"vgg7.{name}.weight", 13, 13, 1, 1))
        values.extend(get(f"vgg7.{name}.bias", 13))
    values.extend(get("adv.weight", 3, 338))
    values.extend(get("adv.bias", 3))
    return values


def save(values, source):
    if len(values) != 15888 or not all(map(math.isfinite, values)):
        raise ValueError(f"invalid coefficients ({len(values)})")
    data = struct.pack(f"<{len(values)}f", *values)
    meta = dict(source=source, sha256=hashlib.sha256(data).hexdigest())
    if source == "audeering/wav2small":
        meta.update(url=URL, checkpointSha256=EXPECTED, license="CC-BY-NC-SA-4.0")
    (ROOT / "weights.bin").write_bytes(data)
    (ROOT / "manifest.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(meta)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--download", action="store_true")
    group.add_argument("--checkpoint", type=Path)
    args = parser.parse_args()
    if args.download:
        with urllib.request.urlopen(URL, timeout=45) as response:
            raw = response.read(100_000)
    else:
        raw = args.checkpoint.read_bytes()
    save(pack(raw), "audeering/wav2small")
