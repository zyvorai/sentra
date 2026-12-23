# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Publish selected workspace edits via a host's authenticated GitHub CLI."""
import base64
import json
import re
import subprocess
from urllib.parse import quote

from sentra_bundle import require
from sentra_harness import _digest
from sentra_review import _guest, _selection, review
from sentra_file_policy import authorize
from sentra_workspace import digest


def _api(path, body=None):
    cmd = ["gh", "api", "--hostname", "github.com", path]
    if body is not None:
        cmd += ["--method", "POST", "--input", "-"]
    result = subprocess.run(cmd, input=json.dumps(body).encode() if body is not None else None,
                            capture_output=True, timeout=45)
    require(result.returncode == 0, "GitHub operation unconfirmed, inspect before retry")
    return json.loads(result.stdout)


def publish(machine, directory, files, *, repo, base, branch, title, description, expect=None):
    """Compare with the remote base before creating a new branch and draft PR."""
    require(re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+", repo) and ".." not in repo
            and not repo.endswith("."), "invalid repository")
    for name in (base, branch):
        require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_/-]{0,100}", name)
                and "//" not in name and not name.endswith("/"), "invalid branch")
    require(branch.startswith("sentra/") and base != branch, "use a fresh sentra/ branch")
    require(0 < len(title.strip()) <= 200 and len(description) <= 20000, "invalid PR details")
    files = _selection(files)
    authorize(machine, files, "publish")
    root = "repos/" + repo
    ref = root + "/git/ref/heads/" + quote(base, safe="")
    parent = _api(ref)["object"]["sha"]
    require(re.fullmatch("[0-9a-f]{40}", parent), "invalid base")
    manifest = review(machine, directory, files, preview=True)
    require(manifest["changed"], "nothing to publish")
    meta = dict(repo=repo, base=base, parent=parent, branch=branch, title=title,
                description=description, workspace=manifest["review"])
    pin = _digest(meta)
    if expect is None:
        return dict(meta, review=pin, patch=manifest["patch"])
    require(pin == expect, "publication changed")
    tree = _api(root + "/git/commits/" + parent)["tree"]["sha"]
    entries = []
    cache = {}
    for row in manifest["files"]:
        if row["state"] == "unchanged":
            continue
        path = row["path"]
        current = tree
        node = None
        components = path.split("/")
        for i, part in enumerate(components):
            if current not in cache:
                listing = _api(root + "/git/trees/" + current)
                require(not listing["truncated"], "incomplete remote tree")
                cache[current] = {item["path"]: item for item in listing["tree"]}
            node = cache[current].get(part)
            if node is None:
                break
            if i < len(components)-1:
                require(node["type"] == "tree", "remote parent is not a directory")
            current = node["sha"]
        mode = "100644"
        if node is None:
            require(row["host"] is None, "missing remote file")
        else:
            mode = node["mode"]
            require(mode in ("100644", "100755") and node["size"] <= 65536, "unexpected remote entry")
            blob = _api(root + "/git/blobs/" + node["sha"])
            require(blob["encoding"] == "base64" and digest(base64.b64decode(blob["content"])) == row["host"],
                    "remote content differs")
        content = _guest(machine, path)
        require(digest(content) == row["guest"], "guest changed")
        entries.append(dict(path=path, type="blob", mode=mode, content=content.decode()))
    new_tree = _api(root + "/git/trees", dict(base_tree=tree, tree=entries))["sha"]
    commit = _api(root + "/git/commits", dict(message=title, parents=[parent], tree=new_tree))["sha"]
    require(_api(ref)["object"]["sha"] == parent, "base moved")
    _api(root + "/git/refs", dict(ref="refs/heads/" + branch, sha=commit))
    pull = _api(root + "/pulls", dict(title=title, head=branch, base=base, body=description, draft=True))
    require(pull["head"]["sha"] == commit and pull["base"]["sha"] == parent, "inspect changed PR base or head")
    return dict(meta, review=pin, commit=commit, url=pull["html_url"])
