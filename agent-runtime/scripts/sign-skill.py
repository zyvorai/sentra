#!/usr/bin/env python3
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Sign a skill folder and print the signed body for POST /v1/skills.

    openssl genpkey -algorithm ed25519 -out author.pem          # once; keep it private
    sign-skill.py --key author.pem --print-public-key           # for ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS
    sign-skill.py --key author.pem --name notes ./notes > notes.json

The digest is computed here, from the files on disk, so the signer never signs something a server
told it to. Needs OpenSSL 3 (set OPENSSL to its path; the macOS system openssl cannot do this).
Standard library only.
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def digest(name, scope, files):
    """The runtime's content digest. `files` is [(path, bytes, executable)]."""
    h = hashlib.sha256()
    for part in (name, scope or ""):
        h.update(part.encode() + b"\x1f")
    for path, data, executable in sorted(files, key=lambda f: f[0].encode()):
        h.update(path.encode() + bytes([0, int(executable)]) + len(data).to_bytes(8, "big") + data)
    return h.hexdigest()


def payload(content_digest, description):
    described = hashlib.sha256((description or "").encode()).hexdigest()
    return f"zyvor-skill-v1\n{content_digest}\n{described}".encode()


def openssl(*args):
    run = subprocess.run([os.environ.get("OPENSSL", "openssl"), *args], capture_output=True)
    if run.returncode:
        sys.exit(f"openssl failed: {run.stderr.decode(errors='replace').strip()}")
    return run.stdout


def public_key(key):
    # An Ed25519 SubjectPublicKeyInfo ends with the 32 raw key bytes.
    return openssl("pkey", "-in", key, "-pubout", "-outform", "DER")[-32:].hex()


def read_folder(folder, key):
    files = []
    for path in sorted(folder.rglob("*")):
        if path.is_symlink():
            sys.exit(f"{path}: symlinks are not allowed in a skill")
        if not path.is_file() or path == folder / "SKILL.sig":
            continue
        if path.samefile(key):
            sys.exit("the private key is inside the skill folder; move it out")
        files.append((path.relative_to(folder).as_posix(), path.read_bytes(), os.access(path, os.X_OK)))
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("folder", nargs="?", type=Path)
    parser.add_argument("--key", required=True, help="Ed25519 private key, PEM")
    parser.add_argument("--name")
    parser.add_argument("--scope")
    parser.add_argument("--description")
    parser.add_argument("--print-public-key", action="store_true")
    args = parser.parse_args()
    if args.print_public_key:
        print(public_key(args.key))
        return
    if not args.folder or not args.name:
        parser.error("a skill folder and --name are required")
    files = read_folder(args.folder, args.key)
    with tempfile.TemporaryDirectory() as tmp:
        message = Path(tmp) / "payload"
        message.write_bytes(payload(digest(args.name, args.scope, files), args.description))
        signature = openssl("pkeyutl", "-sign", "-inkey", args.key, "-rawin", "-in", str(message))
    body = {
        "name": args.name,
        "files": [
            {"path": p, "content_base64": base64.b64encode(d).decode(), "executable": x}
            for p, d, x in files
        ],
        "signature": {"public_key": public_key(args.key), "signature": signature.hex()},
    }
    if args.scope:
        body["scope"] = args.scope
    if args.description:
        body["description"] = args.description
    json.dump(body, sys.stdout)
    print()


if __name__ == "__main__":
    main()
