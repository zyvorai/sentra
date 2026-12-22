# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""One explicitly selected relative file at a time, on either side of QGA."""
import base64
import hashlib
import json
import os
import secrets
import stat
import sys
from contextlib import ExitStack
from pathlib import Path

LIMIT = 65536


def check(condition):
    if not condition:
        raise ValueError("unsafe, oversized or changed workspace file")


def parts(name):
    check(isinstance(name, str) and len(name.encode()) <= 512)
    items = name.split("/")
    check(1 <= len(items) <= 16 and all(s and s not in (".", "..") and
          not s.startswith(".") and s.isprintable() and "\\" not in s for s in items))
    return items


def digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None


def access(root, name, content=None, expected=None, *, edit=False):
    *parents, leaf = parts(name)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        parent = os.open(root, flags)
        stack.callback(os.close, parent)
        for folder in parents:
            if content is not None and not edit:
                try:
                    os.mkdir(folder, 0o700, dir_fd=parent)
                except FileExistsError:
                    pass
            try:
                parent = os.open(folder, flags, dir_fd=parent)
            except FileNotFoundError:
                return None
            stack.callback(os.close, parent)
        try:
            fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        except FileNotFoundError:
            data = None
        else:
            with os.fdopen(fd, "rb") as src:
                info = os.fstat(fd)
                check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
                if edit:
                    check(stat.S_IMODE(info.st_mode) == 0o600 and info.st_uid == os.geteuid())
                data = src.read(LIMIT + 1)
                check(len(data) <= LIMIT)
        if content is None:
            return data
        check(len(content) <= LIMIT and digest(data) == expected)
        if edit:
            check(data is not None)
        tmp = ".sentra-" + secrets.token_hex(12)
        fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, "wb") as dst:
                dst.write(content)
                dst.flush()
                os.fsync(dst.fileno())
            if expected is None:
                os.link(tmp, leaf, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
            else:
                os.replace(tmp, leaf, src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            try:
                os.unlink(tmp, dir_fd=parent)
            except FileNotFoundError:
                pass
        return content


def browse(root, name):
    """One bounded page of visible workspace entries. Never follow links."""
    folders = parts(name) if name else []
    with ExitStack() as stack:
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(root, flags)
        stack.callback(os.close, fd)
        for folder in folders:
            fd = os.open(folder, flags, dir_fd=fd)
            stack.callback(os.close, fd)
        items = []
        with os.scandir(fd) as entries:
            for index, entry in enumerate(entries):
                check(index < 4096)
                try:
                    parts("/".join([*folders, entry.name]))
                    info = entry.stat(follow_symlinks=False)
                except (ValueError, FileNotFoundError):
                    continue
                if stat.S_ISDIR(info.st_mode) and len(folders) < 15:
                    items.append([entry.name, "dir"])
                elif stat.S_ISREG(info.st_mode) and info.st_size <= LIMIT and info.st_nlink == 1:
                    items.append([entry.name, "file"])
                check(len(items) <= 256)
        return sorted(items, key=lambda pair: (pair[1], pair[0]))


def guest(root, request):
    op, name = request["op"], request["name"]
    if op == "list":
        return browse(root, name)
    parts(name)
    if op in ("put", "edit"):
        if op == "put":
            root.mkdir(mode=0o700, exist_ok=True)
        blob = base64.b64decode(request["data"], validate=True)
        return digest(access(root, name, blob, request["expected"], edit=op == "edit"))
    data = access(root, name) if root.exists() else None
    if op == "get" and data is not None:
        return base64.b64encode(data).decode()
    return digest(data)


if __name__ == "__main__":
    print(json.dumps(guest(Path("/var/lib/sentra-workspace"), json.load(sys.stdin))))
