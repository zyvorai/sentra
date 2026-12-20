#!/usr/bin/env python3
"""Mirror the repository's entry documents into docs/ so the website publishes them.

    python3 scripts/docs/sync_entry_docs.py           write the mirrors
    python3 scripts/docs/sync_entry_docs.py --check   fail (exit 1) when a committed mirror is stale

The website (website/) builds the docs/ folder only, so links from published pages to files that live
outside it (the root README, QUICKSTART.md, agent-runtime/README.md) used to be dead or pointed at GitHub.
Each mirror is a generated copy of one source file, or of one section of it. Do not edit a mirror: change
the source and run this script.

Links are rewritten so that they work from the mirror:

* a link to a Markdown file or image that is under docs/ becomes a relative link inside docs/;
* a link to another mirrored source becomes a link to its mirror;
* a link to anything else in the repository (code, scripts, a directory, or a docs file the website
  leaves out) becomes a GitHub URL on the main branch.

Standard library only.
"""
from __future__ import annotations

import posixpath
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
GITHUB = "https://github.com/zyvorai/sentra"

# Files under docs/ that website/docusaurus.config.ts leaves out of the build.
EXCLUDED_DOCS = {"docs/merion/README.md"}

# (source, section heading or None for the whole file, destination, front matter title, sidebar position, H1 or None)
MIRRORS = [
    ("README.md", "## Get started", "docs/start-here.md", "Start here: install and deploy", 1,
     "Start here: install and deploy"),
    ("QUICKSTART.md", None, "docs/quickstart.md", "Quick start for developers", 2, None),
    ("agent-runtime/README.md", None, "docs/agents/runtime-readme.md", "Agent runtime overview", 9, None),
]

FENCE = re.compile(r"^\s*(```|~~~)")
LINK = re.compile(r"(!?\[[^\]\n]*\]\()\s*<?([^)\s>]+)>?((?:\s+\"[^\"]*\")?\s*\))")
ANCHOR_TAG = re.compile(r"^\s*<a id=\"[^\"]*\"></a>\s*$")


def mirror_dests() -> dict[str, str]:
    """Source path -> mirror path, for sources that are mirrored whole (links to them go to the mirror)."""
    return {src: dest for src, section, dest, *_ in MIRRORS if section is None}


def rewrite_target(target: str, src: str, dest: str) -> str:
    if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("#"):
        return target
    path, _, frag = target.partition("#")
    frag = "#" + frag if frag else ""
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(src), path))
    if resolved.startswith(".."):
        return target
    whole = mirror_dests()
    if resolved in whole:
        return posixpath.relpath(whole[resolved], posixpath.dirname(dest)) + frag
    full = ROOT / resolved
    if resolved.startswith("docs/") and full.is_file() and resolved not in EXCLUDED_DOCS:
        return posixpath.relpath(resolved, posixpath.dirname(dest)) + frag
    if not full.exists():
        raise SystemExit(f"sync_entry_docs.py: {src} links to {target}, which does not exist")
    kind = "tree" if full.is_dir() else "blob"
    return f"{GITHUB}/{kind}/main/{resolved.rstrip('/')}{frag}"


def rewrite_links(lines: list[str], src: str, dest: str) -> list[str]:
    out, fenced = [], False
    for line in lines:
        if FENCE.match(line):
            fenced = not fenced
        elif not fenced:
            line = LINK.sub(lambda m: m.group(1) + rewrite_target(m.group(2), src, dest) + m.group(3), line)
        out.append(line)
    return out


def section(lines: list[str], heading: str) -> list[str]:
    level = len(heading) - len(heading.lstrip("#"))
    out, inside, fenced = [], False, False
    for line in lines:
        if FENCE.match(line):
            fenced = not fenced
        is_heading = not fenced and re.match(r"^#{1,%d} " % level, line)
        if inside and is_heading:
            break
        if line == heading:
            inside = True
            continue
        if inside:
            out.append(line)
    if not out:
        raise SystemExit(f"sync_entry_docs.py: heading {heading!r} not found")
    while out and (not out[-1].strip() or out[-1].strip() == "---"):
        out.pop()
    while out and not out[0].strip():
        out.pop(0)
    return out


def build(src: str, heading: str | None, dest: str, title: str, position: int, h1: str | None) -> str:
    lines = (ROOT / src).read_text().split("\n")
    if heading:
        lines = section(lines, heading)
    lines = [ln for ln in lines if not ANCHOR_TAG.match(ln)]
    lines = rewrite_links(lines, src, dest)
    body = "\n".join(lines).strip("\n")
    head = [
        "---",
        f"title: \"{title}\"",
        f"sidebar_position: {position}",
        "---",
        "",
        f"<!-- GENERATED FILE. Do not edit. Source: {src}"
        + (f" ({heading.lstrip('# ')})" if heading else "")
        + ". Run `python3 scripts/docs/sync_entry_docs.py` to regenerate. -->",
        "",
    ]
    if h1:
        head += [f"# {h1}", ""]
    return "\n".join(head) + body + "\n"


def main(argv: list[str]) -> int:
    stale = []
    for m in MIRRORS:
        text = build(*m)
        out = ROOT / m[2]
        if "--check" in argv:
            if not out.exists() or out.read_text() != text:
                stale.append(m[2])
        else:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(text)
            print(f"wrote {m[2]}")
    if stale:
        print("out of date: " + ", ".join(stale) + "; run: python3 scripts/docs/sync_entry_docs.py", file=sys.stderr)
        return 1
    if "--check" in argv:
        print("entry-doc mirrors are up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
