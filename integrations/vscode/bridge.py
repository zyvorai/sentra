# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""One fixed operation per isolated Python process. File bytes only travel on stdin/stdout."""
import base64
import json
import re
import sys

from sentra_machine import Machine
from sentra_projects import remote
from sentra_workspace import LIMIT, check, digest, parts


def handle(machine, request):
    op = request["op"]
    name = request.get("name", "")
    if op == "checkpoint":
        machine.checkpoint(name)
        return True
    if op == "list":
        if name:
            parts(name)
        items = remote(machine, "list", name)
        check(isinstance(items, list) and len(items) <= 256)
        for pair in items:
            check(isinstance(pair, list) and len(pair) == 2 and pair[1] in ("file", "dir"))
            check(len(parts(pair[0])) == 1)
            parts(name + "/" + pair[0] if name else pair[0])
        return items
    parts(name)
    check(op in ("read", "save"))
    value = remote(machine, "get", name)
    check(isinstance(value, str))
    data = base64.b64decode(value, validate=True)
    check(len(data) <= LIMIT and b"\0" not in data)
    original = digest(data)
    if op == "read":
        return dict(text=data.decode("utf-8"), revision=original)
    check(re.fullmatch("[a-f0-9]{64}", request["revision"]))
    if request["revision"] != original:
        return dict(conflict=True)
    content = request["text"].encode("utf-8")
    check(len(content) <= LIMIT and b"\0" not in content)
    if content != data:
        receipt = remote(machine, "edit", name, expected=original, data=base64.b64encode(content).decode())
        check(receipt == digest(content))
    return dict(revision=digest(content))


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.read(524289)
        check(len(raw) <= 524288)
        request = json.loads(raw)
        if sys.argv[1] == "--runtime":
            from sentra_operator import connect, operate
            result = operate(connect(request["url"], request["token"]), request["action"])
        else:
            result = handle(Machine(sys.argv[1]), request)
        print(json.dumps(result))
    except Exception:
        sys.exit("Sentra operation failed. Check the guest agent, file and machine state.")
