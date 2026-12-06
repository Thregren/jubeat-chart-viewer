"""Generate verified Brotli copies of the active content-addressed indexes."""
import ctypes as c
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile

LIMIT = 32 * 1024 * 1024
encoder = c.CDLL("libbrotlienc.so.1")
decoder = c.CDLL("libbrotlidec.so.1")


def compress(raw):
    size = c.c_size_t(len(raw) + 65536)
    output = c.create_string_buffer(size.value)
    if not encoder.BrotliEncoderCompress(
            10, 22, 0, c.c_size_t(len(raw)), raw, c.byref(size), output):
        raise ValueError("Brotli compression failed")
    return output.raw[:size.value]


def matches(data, raw):
    size = c.c_size_t(len(raw))
    output = c.create_string_buffer(size.value)
    result = decoder.BrotliDecoderDecompress(
        c.c_size_t(len(data)), data, c.byref(size), output)
    return result == 1 and size.value == len(raw) and output.raw == raw


def update(site, cache):
    paths = json.loads((site / "data/library.json").read_bytes())["versionIndexes"]
    if not isinstance(paths, list) or len(paths) > 256:
        raise ValueError("Invalid index manifest")
    folder = cache / "data/versions"
    folder.mkdir(parents=True, exist_ok=True)
    written = 0
    for name in paths:
        match = re.fullmatch(r"data/versions/[\w.-]+\.([a-f0-9]{20})\.json", name)
        if not match:
            continue
        source = site / name
        target = folder / (source.name + ".br")
        if source.is_symlink() or not source.is_file() or source.stat().st_size > LIMIT:
            target.unlink(missing_ok=True)
            raise ValueError("Invalid source: " + name)
        raw = source.read_bytes()
        if hashlib.sha256(raw).hexdigest()[:20] != match[1]:
            target.unlink(missing_ok=True)
            raise ValueError("Index hash mismatch: " + name)
        if target.exists():
            if matches(target.read_bytes(), raw):
                continue
            target.unlink()
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as handle:
            tmp = Path(handle.name)
            try:
                handle.write(compress(raw))
                handle.flush()
                os.fsync(handle.fileno())
                if not matches(tmp.read_bytes(), raw) or source.read_bytes() != raw:
                    raise ValueError("Verification failed: " + name)
                tmp.chmod(0o644)
                tmp.replace(target)
                written += 1
            finally:
                tmp.unlink(missing_ok=True)
    print(f"Processed {len(paths)} indexes, wrote {written}")


if __name__ == "__main__":
    update(Path(sys.argv[1]), Path(sys.argv[2]))
