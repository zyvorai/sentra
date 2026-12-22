# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Pin and distribute single-bundle Sentra templates as OCI 1.1 artifacts."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path

from sentra_bundle import check_disk_header, require, validate
from sentra_recovery import _publish

MANIFEST = "application/vnd.oci.image.manifest.v1+json"
ARTIFACT = "application/vnd.zyvor.sentra.template.v1"
BUNDLE = "application/vnd.zyvor.sentra.bundle.v1"
EMPTY = "application/vnd.oci.empty.v1+json"
MAX_DISK = 128 << 30


def _json(obj):
    return json.dumps(obj, separators=(",", ":"), sort_keys=True).encode()


def _sha(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _pin(value):
    require(isinstance(value, str) and re.fullmatch("sha256:[0-9a-f]{64}", value),
            "expected sha256:<64 lowercase hex digits>")
    return value[7:]


def _repo(value):
    host, sep, path = value.partition("/")
    require(sep and len(value) <= 255 and re.fullmatch(
        r"[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?", host) and
        ("." in host or ":" in host or host == "localhost") and
        all(re.fullmatch("[a-z0-9]+([._-][a-z0-9]+)*", part) for part in path.split("/")),
        "expected explicit registry/repository without tag or credentials")
    return value


def _descriptor(kind, raw):
    return dict(mediaType=kind, digest=_sha(raw), size=len(raw))


def _manifest(bundle, size):
    _pin(bundle)
    require(type(size) is int and 104 < size <= MAX_DISK + 4096, "invalid bundle size")
    return dict(schemaVersion=2, mediaType=MANIFEST, artifactType=ARTIFACT,
                config=_descriptor(EMPTY, b"{}"),
                layers=[dict(mediaType=BUNDLE, digest=bundle, size=size)])


def _parse(raw, pin):
    require(len(raw) <= 16384 and _sha(raw) == pin, "manifest digest mismatch")
    obj = json.loads(raw)
    require(isinstance(obj, dict) and isinstance(obj.get("layers"), list)
            and len(obj["layers"]) == 1 and isinstance(obj["layers"][0], dict),
            "expected one Sentra bundle")
    layer = obj["layers"][0]
    expected = _manifest(layer.get("digest"), layer.get("size"))
    require(_json(obj) == _json(expected), "unsupported template manifest")
    return layer


def _copy(src, output, digest, size):
    """Validate and optionally stage a bundle in one pass without extracting files."""
    _pin(digest)
    head = src.readline(4097)
    require(len(head) <= 4096 and head.endswith(b"\n"), "bad bundle header")
    meta = json.loads(head)
    require(isinstance(meta, dict) and set(meta) == {"spec", "bytes"}
            and type(meta["bytes"]) is int and 104 <= meta["bytes"] <= MAX_DISK
            and meta["bytes"] + len(head) == size, "inconsistent bundle size")
    validate(meta["spec"])
    prefix = src.read(104)
    check_disk_header(prefix)
    sha = hashlib.sha256(head + prefix)
    if output:
        output.write(head + prefix)
    remaining = meta["bytes"] - 104
    while remaining:
        chunk = src.read(min(remaining, 1 << 20))
        require(chunk, "incomplete bundle")
        sha.update(chunk)
        if output:
            output.write(chunk)
        remaining -= len(chunk)
    require(not src.read(1) and sha.hexdigest() == _pin(digest), "bundle integrity failure")


def _receipt(raw, layer):
    return dict(manifest=_sha(raw), bundle=_pin(layer["digest"]), bytes=layer["size"])


def _local(store, ref, digest, blobs=None):
    folder = store.path(ref)
    require((folder / "sha256").read_text() == digest, "template pin mismatch")
    with (folder / "image.sentra").open("rb") as src:
        manifest = _manifest("sha256:" + digest, os.fstat(src.fileno()).st_size)
        layer = manifest["layers"][0]
        if blobs is None:
            _copy(src, None, layer["digest"], layer["size"])
        else:
            with (blobs / digest).open("xb") as dst:
                _copy(src, dst, layer["digest"], layer["size"])
    return _json(manifest), layer


def verify(store, ref, digest):
    return _receipt(*_local(store, ref, digest))


def export_layout(store, ref, digest, directory):
    target = Path(directory).absolute()
    require(not os.path.lexists(target) and not target.resolve().is_relative_to(store.root.resolve()),
            "choose a new layout outside the catalog")
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        stage = Path(tmp) / "layout"
        blobs = stage / "blobs" / "sha256"
        blobs.mkdir(parents=True)
        stage.chmod(0o700)
        raw, layer = _local(store, ref, digest, blobs)
        (blobs / _pin(_sha(b"{}"))).write_bytes(b"{}")
        (blobs / _pin(_sha(raw))).write_bytes(raw)
        entry = _descriptor(MANIFEST, raw)
        entry["annotations"] = {"org.opencontainers.image.ref.name": "template"}
        (stage / "index.json").write_bytes(_json(dict(schemaVersion=2, manifests=[entry])))
        (stage / "oci-layout").write_bytes(_json(dict(imageLayoutVersion="1.0.0")))
        _publish(stage, target)
    return _receipt(raw, layer)


def _install(store, ref, pin, fetch):
    dest = store.path(ref)
    require(not os.path.lexists(dest), "local version already exists")
    _pin(pin)
    with fetch("manifest", pin) as stream:
        raw = stream.read(16385)
        layer = _parse(raw, pin)
    with tempfile.TemporaryDirectory(dir=store.root) as tmp:
        stage = Path(tmp) / "version"
        stage.mkdir(mode=0o700)
        with fetch("blob", layer["digest"]) as src, (stage / "image.sentra").open("xb") as dst:
            _copy(src, dst, layer["digest"], layer["size"])
        (stage / "sha256").write_text(_pin(layer["digest"]))
        _publish(stage, dest)
    return _receipt(raw, layer)


def import_layout(store, ref, directory, pin):
    blobs = Path(directory) / "blobs" / "sha256"

    def fetch(kind, digest):
        path = blobs / _pin(digest)
        require(path.is_file() and not path.is_symlink(), "missing or invalid layout blob")
        return path.open("rb")

    return _install(store, ref, pin, fetch)


@contextmanager
def _fetch(repo, kind, pin):
    with subprocess.Popen(["oras", kind, "fetch", "--output", "-", repo + "@" + pin],
                          stdout=subprocess.PIPE, stdin=subprocess.DEVNULL) as proc:
        try:
            yield proc.stdout
            require(proc.wait(timeout=30) == 0, "registry fetch failed")
        finally:
            if proc.poll() is None:
                proc.kill()


def pull(store, ref, repo, pin):
    _repo(repo)
    return _install(store, ref, pin, lambda kind, digest: _fetch(repo, kind, digest))


def push(store, ref, digest, repo, tag):
    _repo(repo)
    require(re.fullmatch("[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", tag), "invalid registry tag")
    with tempfile.TemporaryDirectory() as tmp:
        receipt = export_layout(store, ref, digest, Path(tmp) / "layout")
        subprocess.run(["oras", "cp", "--from-oci-layout", "layout:template", repo + ":" + tag],
                       cwd=tmp, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)
    with _fetch(repo, "manifest", receipt["manifest"]) as stream:
        _parse(stream.read(16385), receipt["manifest"])
    return dict(receipt, reference=repo + "@" + receipt["manifest"])
