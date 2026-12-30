#!/usr/bin/env python3
"""Generate docs/agents/developer/api-reference.md from the agent runtime and gateway source.

    python3 scripts/docs/agent_routes.py           write the document
    python3 scripts/docs/agent_routes.py --check   fail (exit 1) when the committed document is stale

Sources, all read as text (nothing is compiled or run):

* agent-runtime/src/app.rs, `public_router`: every `.route("<path>", <method chain>)`. Routes registered
  before the `.route_layer(... api_auth)` call sit behind the auth middleware; the routes registered
  after it are served without the bearer token.
* agent-runtime/src/egress.rs, `broker_router`: the routes the agent's sandbox calls.
* agent-runtime/src/authz.rs, `user_route`: the allowlist of routes a user token (`kut1.`) may reach.
  The match arms are parsed and evaluated here against every route, so the table follows the code.
* backend/sentrad/src/api/agent_gateway.rs, `classify`: the console gateway allowlist.

Descriptions come from scripts/docs/agent_routes.descriptions.json ("METHOD /path" -> text). They are
written by hand; a route without one is counted at the top of the document, never a failure.
Standard library only.
"""
from __future__ import annotations

import json
import re
import sys
from collections import OrderedDict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
APP_RS = ROOT / "agent-runtime/src/app.rs"
EGRESS_RS = ROOT / "agent-runtime/src/egress.rs"
AUTHZ_RS = ROOT / "agent-runtime/src/authz.rs"
GATEWAY_RS = ROOT / "backend/sentrad/src/api/agent_gateway.rs"
DESCRIPTIONS = ROOT / "scripts/docs/agent_routes.descriptions.json"
OUT = ROOT / "docs/agents/developer/api-reference.md"

METHODS = ("get", "post", "put", "delete", "patch")
SAMPLE_UUID = "8bb0203c-1798-4884-8602-b80ca2c02fe9"


class GenError(Exception):
    pass


# ---------------------------------------------------------------------------------------------
# Small Rust text helpers
# ---------------------------------------------------------------------------------------------

def strip_comments(src: str) -> str:
    """Drop `//` comments (not inside a string literal) so they cannot confuse the scanners."""
    out = []
    for line in src.split("\n"):
        in_str = False
        i = 0
        cut = len(line)
        while i < len(line):
            c = line[i]
            if in_str:
                if c == "\\":
                    i += 1
                elif c == '"':
                    in_str = False
            else:
                if c == '"':
                    in_str = True
                elif c == "/" and line[i : i + 2] == "//":
                    cut = i
                    break
            i += 1
        out.append(line[:cut])
    return "\n".join(out)


def balanced(text: str, start: int, open_ch: str = "(", close_ch: str = ")") -> int:
    """Index of the bracket closing the one at `start`. String literals are skipped."""
    depth = 0
    i = start
    n = len(text)
    while i < n:
        c = text[i]
        if c == '"':
            i += 1
            while i < n and text[i] != '"':
                if text[i] == "\\":
                    i += 1
                i += 1
        elif c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise GenError(f"unbalanced {open_ch} at offset {start}")


def split_top(text: str, sep: str) -> list[str]:
    """Split on `sep` at bracket depth 0, outside string literals."""
    parts, depth, cur, i, n = [], 0, [], 0, len(text)
    while i < n:
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                if text[j] == "\\":
                    j += 1
                j += 1
            cur.append(text[i : j + 1])
            i = j + 1
            continue
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        if depth == 0 and text.startswith(sep, i):
            parts.append("".join(cur))
            cur = []
            i += len(sep)
            continue
        cur.append(c)
        i += 1
    parts.append("".join(cur))
    return parts


def function_body(src: str, signature_re: str) -> str:
    m = re.search(signature_re, src)
    if not m:
        raise GenError(f"function not found: {signature_re}")
    brace = src.index("{", m.end())
    return src[brace : balanced(src, brace, "{", "}") + 1]


# ---------------------------------------------------------------------------------------------
# Route registrations (`.route("path", chain)`)
# ---------------------------------------------------------------------------------------------

def parse_chain(chain: str) -> list[tuple[str, str]]:
    """`get(a).post(crate::m::b).layer(..)` -> [("GET", "a"), ("POST", "m::b")]."""
    out = []
    i, n = 0, len(chain)
    while i < n:
        m = re.compile(r"[\s.]*((?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*)\s*\(").match(chain, i)
        if not m:
            if chain[i:].strip():
                raise GenError(f"cannot parse method chain near: {chain[i:i+60]!r}")
            break
        ident = m.group(1).split("::")[-1]
        open_at = m.end() - 1
        close = balanced(chain, open_at)
        arg = chain[open_at + 1 : close].strip()
        if ident in METHODS:
            if re.fullmatch(r"[A-Za-z0-9_:]+", arg):
                segs = arg.split("::")
                handler = "::".join(segs[-2:]) if len(segs) > 1 else segs[0]
                if handler.startswith("crate::"):
                    handler = handler[len("crate::") :]
            else:
                handler = "(inline closure)"
            out.append((ident.upper(), handler))
        i = close + 1
    if not out:
        raise GenError(f"no method in chain: {chain!r}")
    return out


def parse_routes(text: str) -> list[dict]:
    """Every `.route("path", chain)` in `text`, in source order."""
    text = strip_comments(text)
    routes = []
    for m in re.finditer(r"\.route\(", text):
        open_at = m.end() - 1
        close = balanced(text, open_at)
        args = split_top(text[open_at + 1 : close], ",")
        path_m = re.fullmatch(r'\s*"([^"]+)"\s*', args[0])
        if not path_m:
            raise GenError(f"route path is not a string literal: {args[0]!r}")
        chain = ",".join(args[1:]).strip().rstrip(",")
        for method, handler in parse_chain(chain):
            routes.append({"path": path_m.group(1), "method": method, "handler": handler})
        routes[-1]["_registration_end"] = True
    return routes


def count_registrations(routes: list[dict]) -> int:
    return sum(1 for r in routes if r.get("_registration_end"))


def parse_app(text: str) -> tuple[list[dict], list[dict]]:
    """(protected, unauthenticated) routes of `public_router`."""
    body = function_body(text, r"pub fn public_router\([^)]*\)\s*->\s*Router\s*")
    marker = body.find(".route_layer(middleware::from_fn_with_state(state.clone(), api_auth))")
    if marker < 0:
        raise GenError("public_router: the api_auth route_layer call was not found")
    head, tail = body[:marker], body[marker:]
    if "let protected = Router::new()" not in head or ".merge(protected)" not in tail:
        raise GenError("public_router: layout changed (expected `let protected = ...` then `.merge(protected)`)")
    protected = parse_routes(head)
    open_ = parse_routes(tail)
    return protected, open_


def parse_broker(text: str) -> list[dict]:
    body = function_body(text, r"pub fn broker_router\([^)]*\)\s*->\s*axum::Router\s*")
    return parse_routes(body)


# ---------------------------------------------------------------------------------------------
# authz::user_route, parsed and evaluated
# ---------------------------------------------------------------------------------------------

def parse_pattern(pat: str) -> list:
    """`["v1", "sessions", sid, ..]` -> [("lit", {"v1"}), ("lit", {"sessions"}), ("bind", "sid"), ("rest",)]."""
    pat = pat.strip()
    if not (pat.startswith("[") and pat.endswith("]")):
        raise GenError(f"unsupported pattern: {pat!r}")
    elems = []
    for el in split_top(pat[1:-1], ","):
        el = el.strip()
        if not el:
            continue
        if el == "..":
            elems.append(("rest",))
        elif el == "_":
            elems.append(("any",))
        elif re.fullmatch(r"[a-z_][a-z0-9_]*", el):
            elems.append(("bind", el))
        else:
            lits = [x.strip() for x in el.split("|")]
            if not all(re.fullmatch(r'"[^"]*"', x) for x in lits):
                raise GenError(f"unsupported pattern element: {el!r}")
            elems.append(("lit", {x[1:-1] for x in lits}))
    return elems


def match_pattern(elems: list, parts: list[str]):
    binds: dict[str, str] = {}
    i = 0
    for k, el in enumerate(elems):
        if el[0] == "rest":
            return binds
        if i >= len(parts):
            return None
        if el[0] == "lit" and parts[i] not in el[1]:
            return None
        if el[0] == "bind":
            binds[el[1]] = parts[i]
        i += 1
    return binds if i == len(parts) else None


def is_uuid(s: str) -> bool:
    return re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", s) is not None


def translate_guard(guard: str) -> str:
    """Turn the Rust guard of a `user_route` arm into a Python expression over `m` and `b`."""
    g = " ".join(guard.split())
    g = re.sub(r"\s+\.", ".", g)
    g = re.sub(r"matches!\(\s*\*method\s*,\s*([A-Za-z:| ]+?)\s*\)",
               lambda mm: "(m in {%s})" % ",".join(
                   repr(x.strip().split("::")[-1].upper()) for x in mm.group(1).split("|")), g)
    g = re.sub(r"\*method == Method::([A-Z]+)", lambda mm: f"(m == {mm.group(1)!r})", g)
    g = re.sub(r"(\w+)\.bytes\(\)\.all\(\|b\| b\.is_ascii_lowercase\(\) \|\| b\.is_ascii_digit\(\) \|\| b == b'-'\)",
               r"_slug(b['\1'])", g)
    g = re.sub(r"(\w+)\.len\(\) <= (\d+)", r"(len(b['\1']) <= \2)", g)
    g = re.sub(r"!(\w+)\.is_empty\(\)", r"(len(b['\1']) > 0)", g)
    g = re.sub(r"id\((\w+)\)\.is_some\(\)", r"_uuid(b['\1'])", g)
    g = re.sub(r"(\w+)\.parse::<u64>\(\)\.is_ok\(\)", r"b['\1'].isdigit()", g)
    g = re.sub(r"\bread\b", "(m == 'GET')", g)
    g = re.sub(r"\bwrite\b", "(m in {'POST','DELETE'})", g)
    g = g.replace("&&", " and ").replace("||", " or ")
    leftover = re.sub(r"b\['\w+'\]|'[A-Z]+'|\d+|\.isdigit\(\)", "", g)
    leftover = re.sub(r"\b(m|and|or|in|len|_slug|_uuid)\b", "", leftover)
    if re.search(r"[A-Za-z_]", leftover):
        raise GenError(f"authz guard not understood: {guard!r} -> {g!r}")
    return g


def parse_user_route(text: str) -> list[dict]:
    body = function_body(text, r"pub fn user_route\([^)]*\)\s*->\s*UserRoute\s*")
    body = strip_comments(body)
    start = body.index("match parts.as_slice() {")
    open_at = body.index("{", start)
    close = balanced(body, open_at, "{", "}")
    inner = body[open_at + 1 : close]
    arms = []
    i, n = 0, len(inner)
    while True:
        while i < n and inner[i] in " \n\t,":
            i += 1
        if i >= n:
            break
        if inner[i] == "_":
            j = inner.index("=>", i)
            pats, guard = None, None
        else:
            # patterns joined with `|`, then an optional `if` guard, then `=>`
            j = i
            depth = 0
            while True:
                c = inner[j]
                if c == '"':
                    j = inner.index('"', j + 1)
                elif c in "([{":
                    depth += 1
                elif c in ")]}":
                    depth -= 1
                elif depth == 0 and inner.startswith("=>", j):
                    break
                j += 1
            head = inner[i:j].strip()
            guard_m = None
            depth = 0
            for k in range(len(head)):
                if head[k] in "([{":
                    depth += 1
                elif head[k] in ")]}":
                    depth -= 1
                elif depth == 0 and re.match(r"\bif\b", head[k:]) and (k == 0 or head[k - 1].isspace()):
                    guard_m = k
                    break
            pat_text = head if guard_m is None else head[:guard_m]
            guard = None if guard_m is None else head[guard_m + 2 :].strip()
            pats = [parse_pattern(p) for p in split_top(pat_text.strip(), "|")]
        k = inner.index("=>", j if pats is None else j) + 2
        while inner[k] in " \n\t":
            k += 1
        # the arm result: a block, or an expression up to the next depth-0 comma
        if inner[k] == "{":
            e = balanced(inner, k, "{", "}") + 1
            result = inner[k:e]
        else:
            depth, e = 0, k
            while e < n:
                c = inner[e]
                if c == '"':
                    e = inner.index('"', e + 1)
                elif c in "([{":
                    depth += 1
                elif c in ")]}":
                    depth -= 1
                elif c == "," and depth == 0:
                    break
                e += 1
            result = inner[k:e]
        arms.append({"patterns": pats, "guard": translate_guard(guard) if guard else None, "result": result})
        i = e + 1 if e < n else n
    if not arms or arms[-1]["patterns"] is not None:
        raise GenError("authz: the last arm of user_route is no longer the `_` fallback")
    return arms


def classify_result(result: str, method: str) -> tuple[str, str | None]:
    """(kind, scope) for one arm result. kind is Denied | Open | <owned kind>."""
    kinds = re.findall(r"UserRoute::(Open|Session|Approval|OwnUser|Thread|Goal|Artifacts)\(", result)
    scopes = sorted(set(re.findall(r"Scope::(Read|Run|Approve)", result)))
    if not kinds:
        if "UserRoute::Denied" in result:
            return "Denied", None
        raise GenError(f"authz arm result not understood: {result!r}")
    kind = kinds[0]
    if len(set(kinds)) != 1:
        raise GenError(f"authz arm mixes kinds: {result!r}")
    if len(scopes) == 1:
        return kind, scopes[0]
    if scopes == ["Read", "Run"]:
        # `if read => ..(Scope::Read), if write => ..(Scope::Run)` (sessions, threads): GET reads, the rest run.
        return kind, "Read" if method == "GET" else "Run"
    raise GenError(f"authz arm has scopes {scopes}: {result!r}")


def sample_path(path: str) -> str:
    def sub(m: re.Match) -> str:
        name = m.group(1)
        if name == "seq":
            return "1"
        if name in ("name", "server", "remote", "key", "tool", "drive", "leaf", "verb", "version"):
            return "samplename"
        return SAMPLE_UUID
    return re.sub(r"\{([^}]+)\}", sub, path)


def user_access(arms: list[dict], method: str, path: str) -> tuple[str, str | None]:
    parts = sample_path(path).strip("/").split("/")
    for arm in arms:
        if arm["patterns"] is None:
            return "Denied", None
        for pat in arm["patterns"]:
            binds = match_pattern(pat, parts)
            if binds is None:
                continue
            if arm["guard"]:
                env = {"m": method, "b": binds, "_uuid": is_uuid,
                       "_slug": lambda s: all(c.islower() and c.isascii() or c.isdigit() or c == "-" for c in s)}
                if not eval(arm["guard"], {"__builtins__": {"len": len}}, env):  # noqa: S307 (translated, checked text)
                    continue
            return classify_result(arm["result"], method)
    raise GenError("authz: no arm matched (missing `_` fallback)")


def user_cell(kind: str, scope: str | None) -> str:
    if kind == "Denied":
        return "operator only"
    own = "" if kind == "Open" else " (own only)"
    return f"also user token, scope `{scope.lower()}`{own}"


# ---------------------------------------------------------------------------------------------
# Routes that need no bearer token. The credential each one uses is what its handler's doc comment
# says; the generator fails when a new unauthenticated route appears so this table is updated.
# ---------------------------------------------------------------------------------------------

NO_BEARER = {
    ("GET", "/healthz"): "none (liveness probe)",
    ("GET", "/.well-known/openid-configuration"): "none (public discovery document)",
    ("GET", "/.well-known/jwks.json"): "none (public keys)",
    ("POST", "/v1/hooks/{id}"): "signed: HMAC of the body is the credential",
    ("POST", "/v1/triggers/{id}/hook"): "signed: `x-zyvor-signature` header with the trigger's secret",
    ("POST", "/v1/chatops/slack/interact"): "signed: Slack request signature",
    ("POST", "/v1/chatops/telegram/webhook"): "Telegram secret token",
    ("GET", "/v1/chatops/whatsapp/webhook"): "WhatsApp verify token (one-time handshake)",
    ("POST", "/v1/chatops/whatsapp/webhook"): "signed: Meta HMAC of the body",
    ("GET", "/merion/cockpit"): "none for the HTML page; its API calls need the token",
    ("GET", "/merion/browser"): "none for the HTML page; its API calls need the token",
    ("GET", "/keep/cockpit"): "none for the HTML page; its API calls need the token",
    ("GET", "/keep/browser"): "none for the HTML page; its API calls need the token",
}


# ---------------------------------------------------------------------------------------------
# Gateway `classify`
# ---------------------------------------------------------------------------------------------

def parse_gateway(text: str) -> list[dict]:
    text = strip_comments(text)
    body = function_body(text, r"pub\(crate\) fn classify\([^)]*\)\s*->\s*Option<Rule>\s*")
    start = body.index("match (segs.as_slice(), m) {")
    open_at = body.index("{", start)
    close = balanced(body, open_at, "{", "}")
    inner = body[open_at + 1 : close]
    rows = []
    i, n = 0, len(inner)
    while True:
        while i < n and inner[i] in " \n\t,":
            i += 1
        if i >= n or inner[i] == "_":
            break
        if inner[i] != "(":
            raise GenError(f"gateway: unexpected text {inner[i:i+40]!r}")
        pe = balanced(inner, i)
        tup = split_top(inner[i + 1 : pe], ",")
        # the tuple pattern is `([segments], "METHOD" | ..)`; a comma inside [] is at depth 1, so two parts
        if len(tup) != 2:
            raise GenError(f"gateway: tuple pattern not understood: {inner[i:pe+1]!r}")
        seg_text, meth_text = tup[0].strip(), tup[1].strip()
        methods = [x.strip().strip('"') for x in meth_text.split("|")]
        j = pe + 1
        guard_end = inner.index("=>", j)
        # result
        k = guard_end + 2
        while inner[k] in " \n\t":
            k += 1
        if inner[k] == "{":
            e = balanced(inner, k, "{", "}") + 1
        else:
            depth, e = 0, k
            while e < n:
                c = inner[e]
                if c == '"':
                    e = inner.index('"', e + 1)
                elif c in "([{":
                    depth += 1
                elif c in ")]}":
                    depth -= 1
                elif c == "," and depth == 0:
                    break
                e += 1
        result = inner[k:e]
        i = e + 1 if e < n else n
        # expand `x @ (a | b)` bindings
        elems = split_top(seg_text.strip()[1:-1], ",")
        variants = [[]]
        for el in elems:
            el = el.strip()
            at = re.fullmatch(r"(\w+)\s*@\s*\((.*)\)", el, re.S)
            if at:
                lits = [x.strip().strip('"') for x in at.group(2).split("|")]
                variants = [v + [(at.group(1), lit)] for v in variants for lit in lits]
            elif el.startswith('"'):
                variants = [v + [(None, el.strip('"'))] for v in variants]
            elif re.fullmatch(r"\w+", el):
                variants = [v + [(el, "{" + el + "}")] for v in variants]
            else:
                raise GenError(f"gateway: segment not understood: {el!r}")
        up_m = re.search(r'(?:rule|personal)\(\s*(?:format!\(\s*"([^"]+)"|"([^"]+)"\.into\(\))', result)
        acc_m = re.search(r"Access::(Read|Write|Admin)", result)
        if not up_m or not acc_m:
            raise GenError(f"gateway: rule not understood: {result[:120]!r}")
        notes = []
        if "per_user: true" in result:
            notes.append("per user")
        own = re.search(r"owned: Owned::(\w+)", result)
        if own:
            notes.append(f"{own.group(1).lower()} ownership checked")
        flt = re.search(r"filter: Filter::(\w+)", result)
        if flt:
            notes.append(f"list filtered ({flt.group(1)})")
        if "personal(" in result:
            notes.append("called as the user, not the operator")
        if "scope_agent: true" in result:
            notes.append("agent scoped to tenant")
        for variant in variants:
            lit_map = {name: lit for name, lit in variant if name and not lit.startswith("{")}
            segs = [lit for _, lit in variant]
            path = "/".join(segs)
            template = up_m.group(1) or up_m.group(2)
            upstream = re.sub(r"\{(\w+)\}", lambda mm: lit_map.get(mm.group(1), mm.group(0)), template)
            for method in methods:
                rows.append({"method": method, "path": path, "upstream": upstream,
                             "access": acc_m.group(1), "notes": "; ".join(notes)})
    return rows


# ---------------------------------------------------------------------------------------------
# Document
# ---------------------------------------------------------------------------------------------

def group_of(path: str) -> str:
    parts = [p for p in path.strip("/").split("/") if p]
    if not parts:
        return "(root)"
    if parts[0] == "v1" and len(parts) > 1:
        return parts[1]
    return parts[0]


def load_descriptions() -> dict[str, str]:
    if not DESCRIPTIONS.exists():
        return {}
    data = json.loads(DESCRIPTIONS.read_text())
    if not isinstance(data, dict):
        raise GenError(f"{DESCRIPTIONS.name} must be a JSON object")
    return data


def esc(s: str) -> str:
    return s.replace("|", "\\|")


def build(app_text: str, egress_text: str, authz_text: str, gateway_text: str, descriptions: dict[str, str]) -> str:
    protected, open_routes = parse_app(app_text)
    broker = parse_broker(egress_text)
    arms = parse_user_route(authz_text)
    gateway = parse_gateway(gateway_text)

    for r in open_routes:
        if (r["method"], r["path"]) not in NO_BEARER:
            raise GenError(
                f"new route without bearer auth: {r['method']} {r['path']}; "
                "add it to NO_BEARER in agent_routes.py with the credential it uses")
    seen_open = {(r["method"], r["path"]) for r in open_routes}
    for key in NO_BEARER:
        if key not in seen_open:
            raise GenError(f"NO_BEARER lists a route that is no longer registered: {key}")

    rows = []
    for r in protected:
        kind, scope = user_access(arms, r["method"], r["path"])
        rows.append({**r, "auth": "operator token", "user": user_cell(kind, scope)})
    for r in open_routes:
        rows.append({**r, "auth": NO_BEARER[(r["method"], r["path"])], "user": "not applicable"})
    all_keys = {f"{r['method']} {r['path']}" for r in rows} | {f"{r['method']} {r['path']}" for r in broker}
    unknown = sorted(set(descriptions) - all_keys)
    if unknown:
        raise GenError("descriptions for routes that do not exist: " + ", ".join(unknown))

    def desc(method: str, path: str) -> str:
        return esc(descriptions.get(f"{method} {path}", ""))

    method_order = {"GET": 0, "POST": 1, "PUT": 2, "PATCH": 3, "DELETE": 4}

    def sort_key(r):
        return (r["path"], method_order.get(r["method"], 9))

    undescribed = sum(1 for r in rows + broker if f"{r['method']} {r['path']}" not in descriptions)
    total = len(rows) + len(broker)

    L = []
    L.append("---")
    L.append("title: Agent runtime API reference")
    L.append("sidebar_position: 1")
    L.append("---")
    L.append("")
    L.append("<!-- GENERATED FILE. Do not edit. Run `python3 scripts/docs/agent_routes.py` to regenerate. -->")
    L.append("")
    L.append("# Agent runtime API reference")
    L.append("")
    L.append("This page is generated from the source. Do not edit it by hand: change the code (or "
             "`scripts/docs/agent_routes.descriptions.json` for the one-line descriptions) and regenerate.")
    L.append("")
    L.append("```sh")
    L.append("python3 scripts/docs/agent_routes.py          # write this page")
    L.append("python3 scripts/docs/agent_routes.py --check  # exit 1 if this page is out of date")
    L.append("```")
    L.append("")
    L.append(f"{total} routes in all: {len(rows)} on the runtime API, {len(broker)} on the broker port, "
             f"and {len(gateway)} in the console gateway table. "
             f"Not yet described: {undescribed} of {total} runtime and broker routes.")
    L.append("")
    L.append("## How callers are told apart")
    L.append("")
    L.append("- **Operator token.** The bearer token set in `ZYVOR_AGENT_API_TOKEN`. It may call every route in the "
             "first table. When the runtime is started with `ZYVOR_AGENT_ALLOW_NO_AUTH` and no token, every caller is "
             "the operator.")
    L.append("- **User token.** A token that starts with `kut1.`, minted with `POST /v1/user-tokens`. It may call only "
             "the routes the **Callers** column marks as reachable with one; every other route answers 403. The column "
             "is derived from `user_route` in `agent-runtime/src/authz.rs` (its match arms are parsed and evaluated for "
             "each route when this page is generated). `own only` means the runtime also checks that the object "
             "(session, thread, goal, approval, artifact or user) belongs to the token's user, and answers 404 "
             "otherwise. The scope is what the token must carry: `read`, `run` or `approve`.")
    L.append("- **No bearer token.** The routes in the last table of the runtime section are registered outside the "
             "auth middleware. Each one has its own credential, shown in the **Auth** column.")
    L.append("")
    L.append("## Runtime API")
    L.append("")
    L.append("Served on `ZYVOR_AGENT_LISTEN` (default `127.0.0.1:9096`).")
    L.append("")

    groups: OrderedDict[str, list[dict]] = OrderedDict()
    for r in sorted((r for r in rows if r["auth"] == "operator token"), key=sort_key):
        groups.setdefault(group_of(r["path"]), []).append(r)
    for g in sorted(groups):
        L.append(f"### {g}")
        L.append("")
        L.append("| Method | Path | Handler | Callers | Description |")
        L.append("|---|---|---|---|---|")
        for r in groups[g]:
            L.append(f"| {r['method']} | `{r['path']}` | `{r['handler']}` | {r['user']} | {desc(r['method'], r['path'])} |")
        L.append("")
    L.append("### Routes without a bearer token")
    L.append("")
    L.append("| Method | Path | Handler | Auth | Description |")
    L.append("|---|---|---|---|---|")
    for r in sorted((r for r in rows if r["auth"] != "operator token"), key=sort_key):
        L.append(f"| {r['method']} | `{r['path']}` | `{r['handler']}` | {r['auth']} | {desc(r['method'], r['path'])} |")
    L.append("")
    L.append("## Broker routes (called by the agent's sandbox)")
    L.append("")
    L.append("These routes are on the egress broker port (`ZYVOR_AGENT_EGRESS_LISTEN`, default `0.0.0.0:18082`), "
             "which is the only port the sandbox can reach. They are not for end users or operators. Each call "
             "carries the session's egress capability, not the operator token, and the operator routes above are "
             "not served on this port.")
    L.append("")
    L.append("| Method | Path | Handler | Description |")
    L.append("|---|---|---|---|")
    for r in sorted(broker, key=sort_key):
        L.append(f"| {r['method']} | `{r['path']}` | `{r['handler']}` | {desc(r['method'], r['path'])} |")
    L.append("")
    L.append("## Console gateway")
    L.append("")
    L.append("The console daemon (`sentrad`) forwards a fixed set of runtime routes at `/api/agent/<rest>` "
             "(also under `/api/v1/agent/<rest>`). Only the routes below are forwarded; anything else answers 404. "
             "The table is parsed from `classify` in `backend/sentrad/src/api/agent_gateway.rs`. The gateway calls the "
             "runtime with the operator token, so the access level is checked in the gateway, against the console "
             "user's role: `Read` is any signed-in user, `Write` needs a role that can write, `Admin` needs the admin "
             "role. Sessions and approvals are served by a separate module (`agent_runtime.rs`) and are not in this "
             "table.")
    L.append("")
    L.append("| Method | Gateway path | Upstream runtime path | Access | Scoping |")
    L.append("|---|---|---|---|---|")
    for r in sorted(gateway, key=lambda r: (r["path"], method_order.get(r["method"], 9))):
        L.append(f"| {r['method']} | `/api/agent/{r['path']}` | `{r['upstream']}` | {r['access']} | {r['notes']} |")
    L.append("")
    return "\n".join(L)


def generate() -> tuple[str, dict]:
    app_text = APP_RS.read_text()
    text = build(app_text, EGRESS_RS.read_text(), AUTHZ_RS.read_text(), GATEWAY_RS.read_text(), load_descriptions())
    protected, open_routes = parse_app(app_text)
    stats = {
        "app_registrations": count_registrations(protected) + count_registrations(open_routes),
        "app_rows": len(protected) + len(open_routes),
        "broker_rows": len(parse_broker(EGRESS_RS.read_text())),
        "gateway_rows": len(parse_gateway(GATEWAY_RS.read_text())),
    }
    return text, stats


def main(argv: list[str]) -> int:
    check = "--check" in argv
    try:
        text, stats = generate()
    except GenError as e:
        print(f"agent_routes.py: {e}", file=sys.stderr)
        return 1
    if check:
        current = OUT.read_text() if OUT.exists() else None
        if current != text:
            print(f"{OUT.relative_to(ROOT)} is out of date; run: python3 scripts/docs/agent_routes.py", file=sys.stderr)
            return 1
        print(f"{OUT.relative_to(ROOT)} is up to date ({stats['app_rows']} runtime rows, "
              f"{stats['broker_rows']} broker rows, {stats['gateway_rows']} gateway rows)")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}: {stats['app_registrations']} registrations -> {stats['app_rows']} runtime rows, "
          f"{stats['broker_rows']} broker rows, {stats['gateway_rows']} gateway rows")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
