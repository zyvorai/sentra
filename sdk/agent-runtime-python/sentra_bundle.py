# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Streaming, single-disk .sentra format. Only import trusted operator images."""
import hashlib
import hmac
import json
import os
import re
import shutil
import struct
import tempfile
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate(spec):
    require(isinstance(spec, dict) and set(spec) == {
        "version", "cpus", "memoryMiB", "network", "ports", "gpu"
    }, "invalid Sentrafile fields")
    for key, low, high in (("version", 1, 1), ("cpus", 1, 64), ("memoryMiB", 256, 262144)):
        require(type(spec[key]) is int and low <= spec[key] <= high, "invalid " + key)
    require(spec["network"] in ("off", "restricted") and spec["gpu"] in ("off", "virgl"),
            "invalid network or GPU mode")
    ports = spec["ports"]
    require(isinstance(ports, list) and len(ports) <= 32 and
            all(type(p) is int and 1 <= p <= 65535 for p in ports)
            and len(set(ports)) == len(ports), "invalid TCP allowlist")
    require(not ports or spec["network"] == "restricted", "ports require restricted networking")
    return spec


def load_spec(path):
    with open(path, "rb") as f:
        data = f.read(4097)
    require(len(data) <= 4096, "oversized Sentrafile")
    return validate(json.loads(data))


def check_disk(path):
    with open(path, "rb") as src:
        check_disk_header(src.read(104))


def check_disk_header(header):
    require(len(header) == 104 and header[:4] == b'QFI\xfb', "expected qcow2")
    version, offset, length = struct.unpack_from(">IQI", header, 4)
    require(version in (2, 3) and offset == length == 0, "expected standalone disk")
    if version == 3:
        flags = struct.unpack_from(">Q", header, 72)[0]
        require(not flags & 4, "external data files unsupported")


def pack(root, output):
    from sentra_file_policy import protected
    require(not protected(root), "cannot export a machine with a workspace policy")
    spec = load_spec(root / "Sentrafile")
    disk = root / "disk.qcow2"
    check_disk(disk)
    header = json.dumps({"spec": spec, "bytes": disk.stat().st_size},
                        separators=(",", ":")).encode() + b"\n"
    digest = hashlib.sha256()
    with disk.open("rb") as src, open(output, "xb", opener=lambda p, f: os.open(p, f, 0o600)) as dst:
        try:
            digest.update(header)
            dst.write(header)
            while chunk := src.read(1 << 20):
                digest.update(chunk)
                dst.write(chunk)
            dst.flush()
            os.fsync(dst.fileno())
        except BaseException:
            Path(output).unlink(missing_ok=True)
            raise
    return digest.hexdigest()


def unpack(stream, destination, expected, max_bytes=128 << 30):
    require(isinstance(expected, str) and re.fullmatch("[0-9a-f]{64}", expected),
            "supply trusted SHA-256")
    destination = Path(destination).absolute()
    require(not destination.exists(), "destination exists")
    header = stream.readline(4097)
    require(len(header) <= 4096 and header.endswith(b"\n"), "invalid bundle header")
    meta = json.loads(header)
    require(isinstance(meta, dict) and set(meta) == {"spec", "bytes"}, "invalid bundle")
    spec = validate(meta["spec"])
    size = meta["bytes"]
    require(type(size) is int and 104 <= size <= max_bytes, "invalid disk size")
    digest = hashlib.sha256(header)
    temp = Path(tempfile.mkdtemp(dir=destination.parent))
    try:
        disk = temp / "disk.qcow2"
        with disk.open("xb") as dst:
            while size:
                chunk = stream.read(min(size, 1 << 20))
                require(chunk, "truncated bundle")
                size -= len(chunk)
                digest.update(chunk)
                dst.write(chunk)
        require(not stream.read(1) and hmac.compare_digest(digest.hexdigest(), expected),
                "bundle integrity failure")
        check_disk(disk)
        (temp / "Sentrafile").write_text(json.dumps(spec))
        require(not destination.exists(), "destination exists")
        temp.rename(destination)
    finally:
        if temp.exists():
            shutil.rmtree(temp)
