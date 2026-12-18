#!/usr/bin/env python3
"""Generate docs/agents/operator/environment.md from the environment variables the code reads.

    python3 scripts/docs/agent_env.py           write the document
    python3 scripts/docs/agent_env.py --check   fail (exit 1) when the committed document is stale

The variable names and the defaults come from the source. The group and the description of each
variable are hand-written in scripts/docs/agent_env.descriptions.json. The generator fails (exit 1)
when the code reads a variable that has no entry there, and when an entry names a variable the code
no longer reads, so the page cannot drift in either direction.

Two sections:

* runtime: every non-test source file in agent-runtime/src. A variable counts when its name appears as
  a whole string literal in code (comments and `#[cfg(test)]` modules are ignored) with a prefix the
  runtime uses (ZYVOR_AGENT_, ZYVOR_DEMO_, FABRIC_AI_, OTEL_), or as the first argument of an
  environment-reading call (`env::var`, `env_opt`, `env_or`, `env_parse`, `env_days`, `env_compat`,
  `env_url`, `env_secret`, ...). RUST_LOG is read implicitly by the tracing filter in main.rs.
* sentrad: every `"SENTRAD_*"` string literal in non-test code under backend/sentrad/src.

A default is taken from the code when the call carries one (`env_or("X", "d")`, `env_parse("X", "d")`,
`.unwrap_or_else(|_| "d".into())`). Otherwise an optional `default` field of the entry in the side
file is used (for defaults that live in a constant or a helper); otherwise it is `unset`.
Standard library only.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agent_routes import strip_comments  # noqa: E402  (same comment stripper as the route generator)

ROOT = Path(__file__).resolve().parents[2]
RUNTIME_SRC = ROOT / "agent-runtime/src"
SENTRAD_SRC = ROOT / "backend/sentrad/src"
DESCRIPTIONS = ROOT / "scripts/docs/agent_env.descriptions.json"
OUT = ROOT / "docs/agents/operator/environment.md"

GROUPS = [
    "Required",
    "Networking",
    "Security and policy",
    "Storage",
    "Model and credentials",
    "Notifications",
    "Limits and timing",
    "Optional features",
]

RUNTIME_PREFIXES = ("ZYVOR_AGENT_", "ZYVOR_DEMO_", "FABRIC_AI_", "OTEL_")
READ_CALLS = (
    r"env::var", r"env::var_os", r"env_opt", r"env_or", r"env_parse", r"env_days", r"env_compat",
    r"env_url", r"env_secret", r"user_map", r"telegram_chat_from", r"strict_seconds", r"get",
)
READ_RE = re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(READ_CALLS) + r")\(\s*\"([A-Z][A-Z0-9_]*[A-Z0-9])\"")
LITERAL_RE = re.compile(r"\"([A-Z][A-Z0-9_]*[A-Z0-9])\"")
# Files that hold only tests.
TEST_ONLY_FILES = {"tenancy_tests.rs"}


class GenError(Exception):
    pass


def non_test_code(text: str) -> str:
    """Source with comments removed and everything from the first `#[cfg(test)]` on dropped."""
    cut = text.find("#[cfg(test)]")
    if cut >= 0:
        text = text[:cut]
    return strip_comments(text)


def source_files(root: Path) -> list[Path]:
    return sorted(p for p in root.rglob("*.rs") if p.name not in TEST_ONLY_FILES)


def read_sources(root: Path) -> dict[str, str]:
    return {str(p.relative_to(ROOT)): non_test_code(p.read_text()) for p in source_files(root)}


def sets_child_env(text: str, start: int) -> bool:
    """`.env("NAME", ..)` on a child command sets a variable for it; the runtime does not read it."""
    return re.search(r"\.envs?\(\s*$", text[max(0, start - 20) : start]) is not None


def runtime_names(sources: dict[str, str]) -> dict[str, set[str]]:
    """name -> files that read it."""
    found: dict[str, set[str]] = {}
    for path, text in sources.items():
        for m in READ_RE.finditer(text):
            found.setdefault(m.group(1), set()).add(path)
        for m in LITERAL_RE.finditer(text):
            name = m.group(1)
            if name.startswith(RUNTIME_PREFIXES) and not sets_child_env(text, m.start()):
                found.setdefault(name, set()).add(path)
    main = sources.get("agent-runtime/src/main.rs", "")
    if "from_default_env()" in main:
        found.setdefault("RUST_LOG", set()).add("agent-runtime/src/main.rs")
    else:
        raise GenError("agent-runtime/src/main.rs no longer reads RUST_LOG through from_default_env(); update agent_env.py")
    return found


def sentrad_names(sources: dict[str, str]) -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for path, text in sources.items():
        for m in LITERAL_RE.finditer(text):
            if m.group(1).startswith("SENTRAD_") and not sets_child_env(text, m.start()):
                found.setdefault(m.group(1), set()).add(path)
    return found


def compat_aliases(sources: dict[str, str]) -> dict[str, str]:
    """old name -> new name, from `env_compat("NEW", "OLD")` calls."""
    out = {}
    for text in sources.values():
        for m in re.finditer(r"env_compat\(\s*\"([A-Z0-9_]+)\"\s*,\s*\"([A-Z0-9_]+)\"", text):
            out[m.group(2)] = m.group(1)
    return out


def code_default(name: str, sources: dict[str, str]) -> str | None:
    """The default the code carries at the call that reads `name`, or None."""
    q = re.escape(name)
    patterns = [
        r"env_(?:or|parse)\(\s*\"" + q + r"\"\s*,\s*\"([^\"]*)\"",
        r"var\(\s*\"" + q + r"\"\s*\)\s*\.unwrap_or_else\(\|_\|\s*\"([^\"]*)\"",
        r"get\(\s*\"" + q + r"\"\s*\)\s*\.unwrap_or_else\(\|\|\s*\"([^\"]*)\"",
        r"env_url\(\s*\"" + q + r"\"\s*\)\s*\.unwrap_or_else\(\|\|\s*\"([^\"]*)\"",
    ]
    for text in sources.values():
        for p in patterns:
            m = re.search(p, text)
            if m:
                return m.group(1)
    return None


def load_side() -> dict:
    data = json.loads(DESCRIPTIONS.read_text())
    for section in ("runtime", "sentrad"):
        if section not in data or not isinstance(data[section], dict):
            raise GenError(f"{DESCRIPTIONS.name}: missing section {section!r}")
        for name, entry in data[section].items():
            if entry.get("group") not in GROUPS:
                raise GenError(f"{DESCRIPTIONS.name}: {name} has unknown group {entry.get('group')!r}")
            if not entry.get("description", "").strip():
                raise GenError(f"{DESCRIPTIONS.name}: {name} has an empty description")
            if "—" in entry["description"]:
                raise GenError(f"{DESCRIPTIONS.name}: {name} description contains an em dash")
    return data


def compare(section: str, found: dict[str, set[str]], side: dict) -> None:
    missing = sorted(set(found) - set(side))
    stale = sorted(set(side) - set(found))
    problems = []
    if missing:
        problems.append(f"{section}: read by the code but not in {DESCRIPTIONS.name}: " + ", ".join(missing))
    if stale:
        problems.append(f"{section}: in {DESCRIPTIONS.name} but no longer read by the code: " + ", ".join(stale))
    if problems:
        raise GenError("\n".join(problems))


def esc(s: str) -> str:
    return s.replace("|", "\\|")


def section_rows(found: dict[str, set[str]], side: dict, sources: dict[str, str], aliases: dict[str, str]) -> list[tuple]:
    rows = []
    for name in found:
        entry = side[name]
        default = code_default(name, sources)
        if default is None:
            default = entry.get("default")
        shown = "unset" if default is None else (f"`{default}`" if default != "" else "empty")
        desc = entry["description"].strip()
        if name in aliases:
            desc += f" Deprecated spelling of `{aliases[name]}`; the new name wins when both are set."
        rows.append((entry["group"], name, shown, desc))
    return rows


def render_section(title: str, rows: list[tuple], intro: str) -> list[str]:
    L = [f"## {title}", ""]
    if intro:
        L += [intro, ""]
    for group in GROUPS:
        in_group = sorted(r for r in rows if r[0] == group)
        if not in_group:
            continue
        L += [f"### {group}", "", "| Variable | Default | Description |", "|---|---|---|"]
        for _, name, default, desc in in_group:
            L.append(f"| `{name}` | {default} | {esc(desc)} |")
        L.append("")
    return L


def build() -> str:
    side = load_side()
    rt_sources = read_sources(RUNTIME_SRC)
    sd_sources = read_sources(SENTRAD_SRC)
    rt_found = runtime_names(rt_sources)
    sd_found = sentrad_names(sd_sources)
    errors = []
    for section, found in (("runtime", rt_found), ("sentrad", sd_found)):
        try:
            compare(section, found, side[section])
        except GenError as e:
            errors.append(str(e))
    if errors:
        raise GenError("\n".join(errors))
    rt_rows = section_rows(rt_found, side["runtime"], rt_sources, compat_aliases(rt_sources))
    sd_rows = section_rows(sd_found, side["sentrad"], sd_sources, {})

    L = [
        "---",
        "title: Environment variables",
        "sidebar_position: 1",
        "---",
        "",
        "<!-- GENERATED FILE. Do not edit. Run `python3 scripts/docs/agent_env.py` to regenerate. -->",
        "",
        "# Environment variables",
        "",
        "This page is generated from the source. Do not edit it by hand: change the code (or "
        "`scripts/docs/agent_env.descriptions.json` for the groups and descriptions) and regenerate.",
        "",
        "```sh",
        "python3 scripts/docs/agent_env.py          # write this page",
        "python3 scripts/docs/agent_env.py --check  # exit 1 if this page is out of date",
        "```",
        "",
        f"{len(rt_rows)} variables for the agent runtime and {len(sd_rows)} for the console daemon (`sentrad`). "
        "Most settings loaded at start treat a blank value as unset. The default is the value the code uses "
        "when the variable is absent; `unset` means the feature is off or the value is derived elsewhere, as the "
        "description says.",
        "",
        "Before the Sentra rename the variables were called `ZYVOR_FABRIC_*` (runtime) and `ZYVOR_FABRICD_*` "
        "(daemon). Both programs copy each old name to its new name (`SENTRA_*`, `SENTRAD_*`) at start unless the "
        "new one is already set, so an existing service file keeps working. The tables below use the new names, "
        "except where a variable keeps its own `ZYVOR_AGENT_*` name.",
        "",
    ]
    L += render_section(
        "Agent runtime",
        rt_rows,
        "Read by `sentra-agent-runtime`. The credentials file can also name further variables "
        "(`env` in each credential descriptor); those hold secrets such as provider API keys and are not listed "
        "here because their names are the operator's choice.",
    )
    L += render_section(
        "Console daemon (sentrad)",
        sd_rows,
        "Read by `sentrad`. Only the `SENTRAD_*` variables are listed; the daemon reads further settings from "
        "its configuration file and a few unprefixed variables that this page does not cover.",
    )
    return "\n".join(L).rstrip("\n") + "\n"


def main(argv: list[str]) -> int:
    try:
        text = build()
    except GenError as e:
        print(f"agent_env.py: {e}", file=sys.stderr)
        return 1
    if "--check" in argv:
        current = OUT.read_text() if OUT.exists() else None
        if current != text:
            print(f"{OUT.relative_to(ROOT)} is out of date; run: python3 scripts/docs/agent_env.py", file=sys.stderr)
            return 1
        print(f"{OUT.relative_to(ROOT)} is up to date")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
