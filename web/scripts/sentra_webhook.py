#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Check a local file or explicitly submit it to a Sentra runtime webhook."""

import argparse
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

MAX_BYTES = 64 * 1024 * 1024
HOOK = re.compile(r"/v1/triggers/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/hook")


def validate(config, path):
    if not isinstance(config, dict) or config.get("format") != "sentra-webhook/1":
        raise ValueError("Expected a Sentra webhook configuration.")
    hook = config.get("hook")
    if not isinstance(hook, str) or not HOOK.fullmatch(hook):
        raise ValueError("Invalid trigger path.")
    limit = config.get("max_bytes")
    if type(limit) is not int or not 0 < limit <= MAX_BYTES:
        raise ValueError("Invalid file limit.")
    extensions = config.get("accepts")
    if not isinstance(extensions, list) or not all(isinstance(x, str) for x in extensions):
        raise ValueError("Invalid extension list.")
    if not path.is_file():
        raise ValueError("Choose a regular file.")
    name = path.name
    if not re.fullmatch(r"[ -~]{1,128}", name) or name.strip() != name or "\\" in name:
        raise ValueError("Use a printable ASCII filename of at most 128 characters without outer spaces or backslashes.")
    if "." not in name or name.rsplit(".", 1)[1].lower() not in extensions:
        raise ValueError("Unsupported filename extension.")
    size = path.stat().st_size
    if not 0 < size <= limit:
        raise ValueError("File is empty or exceeds the use case limit.")
    return hook, size


def endpoint(origin):
    if not origin or any(c.isspace() or ord(c) < 32 for c in origin):
        raise ValueError("Set SENTRA_RUNTIME_ORIGIN to the runtime HTTPS origin.")
    parts = urlsplit(origin)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.path not in ("", "/") or parts.query or parts.fragment
            or "\\" in origin or parts.port == 0):
        raise ValueError("Expected an HTTPS origin without credentials, path, query or fragment.")
    return parts.hostname, parts.port or 443


def deliver(origin, secret, hook, name, body):
    host, port = endpoint(origin)
    if not re.fullmatch("[0-9a-f]{64}", secret):
        raise ValueError("Set SENTRA_WEBHOOK_SECRET to the one-time secret.")
    # The runtime uses the text of the secret as its HMAC key.
    signature = hmac.digest(secret.encode("ascii"), body, "sha256").hex()
    connection = http.client.HTTPSConnection(host, port, timeout=120)
    try:
        connection.request("POST", hook, body=body, headers={
            "Content-Type": "application/octet-stream",
            "X-Zyvor-Filename": name,
            "X-Zyvor-Signature": "sha256=" + signature,
        })
        return connection.getresponse().status
    finally:
        connection.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("file", type=Path)
    parser.add_argument("--send", action="store_true", help="Submit once using the runtime origin and secret from the environment")
    args = parser.parse_args(argv)
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        hook, size = validate(config, args.file)
        if not args.send:
            print(f"Local check passed for {size} bytes. No request sent.")
            return 0
        with args.file.open("rb") as stream:
            body = stream.read(size + 1)
        if len(body) != size:
            raise ValueError("File size changed. Check the file again.")
        status = deliver(os.getenv("SENTRA_RUNTIME_ORIGIN", ""), os.getenv("SENTRA_WEBHOOK_SECRET", ""),
                         hook, args.file.name, body)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2
    except (OSError, http.client.HTTPException):
        print("File or connection error. Check trigger activity before retrying.", file=sys.stderr)
        return 1
    print(f"Runtime returned HTTP {status}.")
    if not 200 <= status < 300:
        print("Check trigger activity before retrying. No automatic retry.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
