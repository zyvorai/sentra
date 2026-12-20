#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Tests scripts/cloud/qualify.sh against a mock FluxVM + agent runtime (local python server), a stub `node`, and the cloud-check fixtures.
# No FluxVM, no cloud, no root. Shows the script passes when everything answers, and fails (exit 1) when the session fails, the
# chain is broken or a service is down. It does NOT prove a real microVM ran.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
FX="$REPO/tests/fixtures/cloud"; Q="$REPO/scripts/cloud/qualify.sh"
T="$(mktemp -d)"; trap '[ -n "${MOCK:-}" ] && kill "$MOCK" 2>/dev/null; rm -rf "$T"' EXIT
fail=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fail=1; }

cat >"$T/mock.py" <<'PY'
import http.server, json, os, sys
MODE = os.environ.get("MOCK_MODE", "good")
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body=""):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def authed(self): return self.headers.get("Authorization") == "Bearer testtoken"
    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/readyz": return self.send(200 if MODE != "fluxdown" else 503, "ok")
        if p == "/healthz": return self.send(200, "ok")
        if p == "/": return self.send(200, "<html>")
        if not self.authed(): return self.send(401)
        if p == "/v1/agents": return self.send(200, "[]")
        if p.startswith("/v1/sessions/") and p.endswith("/events"): return self.send(200, "event\n")
        if p.startswith("/v1/sessions/"):
            return self.send(200, json.dumps({"id": "s1", "status": "failed" if MODE == "sessionfail" else "completed", "error": "boom"}))
        if p == "/v1/audit": return self.send(200, json.dumps({"chain": {"chain_ok": MODE != "broken", "entries": 4}}))
        self.send(404)
    def do_POST(self):
        if not self.authed(): return self.send(401)
        if self.path == "/v1/sessions": return self.send(200, json.dumps({"id": "s1", "status": "creating"}))
        self.send(200, "{}")
    def do_DELETE(self): self.send(200, "{}")
s = http.server.HTTPServer(("127.0.0.1", 0), H); print(s.server_address[1], flush=True); s.serve_forever()
PY
mkdir -p "$T/bin" "$T/home/secrets" "$T/sdk/node_modules" "$T/root/proc" "$T/root/dev" "$T/root/sys/class/dmi" "$T/root/sys/module/kvm" "$T/root/sys/module/kvm_intel" "$T/root/run/chrony"
echo testtoken >"$T/home/secrets/runtime_token"
cp -R "$FX/aws/dmi" "$T/root/sys/class/dmi/id"; printf 'flags : fpu hypervisor vmx\n' >"$T/root/proc/cpuinfo"; : >"$T/root/dev/kvm"; : >"$T/root/run/chrony/chronyd.pid"
printf '#!/bin/sh\necho "Deployed qualify@abc123 sha256:deadbeef"\n[ "${STUB_NODE_FAIL:-0}" = 1 ] && exit 1\nexit 0\n' >"$T/bin/node"; chmod +x "$T/bin/node"

run() { # mode [extra args]
    local mode="$1"; shift
    MOCK_MODE="$mode" python3 "$T/mock.py" >"$T/port" & MOCK=$!
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.3; done
    local port; port="$(cat "$T/port")"; : >"$T/port"
    PATH="$T/bin:$PATH" SENTRA_HOME="$T/home" SENTRA_CLOUD_ROOT="$T/root" SENTRA_CLOUD_IMDS_BASE="http://127.0.0.1:9" \
        SENTRA_RUNTIME_PORT="$port" QUALIFY_CONSOLE_URL="http://127.0.0.1:$port" SENTRA_FLUXVM_URL="http://127.0.0.1:$port" QUALIFY_SDK_DIR="$T/sdk" QUALIFY_POLL=0 \
        bash "$Q" --out "$T/out-$mode" --timeout 10 "$@" 2>&1
    local rc=$?; kill "$MOCK" 2>/dev/null; wait "$MOCK" 2>/dev/null; return $rc
}

out="$(run good)"; rc=$?
[ "$rc" = 0 ] && ok "all good exits 0" || { bad "all good exit $rc"; echo "$out"; }
case "$out" in *QUALIFIED*) ok "says QUALIFIED" ;; *) bad "no QUALIFIED line" ;; esac
grep -q testtoken "$T"/out-good/* 2>/dev/null && bad "token leaked into evidence" || ok "token not in evidence"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d["failed"]==0 else 1)' "$T/out-good/summary.json" && ok "summary.json written" || bad "summary.json"
for m in sessionfail broken fluxdown; do
    out="$(run $m)"; rc=$?
    [ "$rc" = 1 ] && ok "$m exits 1" || bad "$m exit $rc"
done
out="$(run good --skip-agent)"; case "$out" in *"[skip] agent_run"*) ok "--skip-agent skips" ;; *) bad "--skip-agent" ;; esac
bash "$Q" --bogus >/dev/null 2>&1; [ "$?" = 2 ] && ok "unknown option exits 2" || bad "unknown option"
bash "$Q" --template 'x;y' >/dev/null 2>&1; [ "$?" = 2 ] && ok "hostile template refused" || bad "hostile template"
exit $fail
