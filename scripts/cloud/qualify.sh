#!/usr/bin/env bash
# Copyright 2026 Zyvor AI Labs · https://zyvor.dev
# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
#
# Qualify Sentra on THIS cloud instance. Run it on the node after scripts/cloud/bootstrap-node.sh (or any userland install). It
# produces evidence you can attach to docs/cloud/ and the claims table:
#   1. readiness         scripts/lib/cloud-check.sh: provider, /dev/kvm, vmx/svm, disk, time        (must pass)
#   2. services          FluxVM /readyz, agent runtime /healthz, console answers, runtime refuses a missing token
#   3. microVM agent run deploys examples/agent-runtime/ops-agent.ts and runs ONE session in a FluxVM sandbox to `completed`
#   4. audit chain       GET /v1/audit on the runtime reports chain_ok: true (and `sentractl audit verify` when SENTRA_TOKEN is set)
#
#   scripts/cloud/qualify.sh [--template NAME] [--out DIR] [--timeout SECS] [--skip-agent] [--keep] [--dry-run]
#
# Needs: curl, python3, node (22+) and the SDK dependencies (`cd sdk/agent-runtime && npm install`) for step 3, and a FluxVM template
# that has Node.js baked in (docs/tutorials/11-agent-runtime-quickstart.md step 1; default name node22-agent).
# It creates NO cloud resources and needs no cloud credentials. It creates one agent (qualify-<id>) and one session, and removes
# both unless --keep. Exit: 0 all passed, 1 a check failed, 2 usage.
#
# Settings (defaults match scripts/sentra-userland.sh): SENTRA_HOME (~/sentra-run), SENTRA_RUNTIME_PORT (9096), SENTRA_PORT (9195),
# SENTRA_FLUXVM_URL (http://127.0.0.1:7788).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
TEMPLATE="node22-agent" OUT="" TIMEOUT=240 SKIP_AGENT=0 KEEP=0 DRY=0
while [ $# -gt 0 ]; do
    case "$1" in
        --template) TEMPLATE="${2:-}"; shift 2 ;;
        --out) OUT="${2:-}"; shift 2 ;;
        --timeout) TIMEOUT="${2:-}"; shift 2 ;;
        --skip-agent) SKIP_AGENT=1; shift ;;
        --keep) KEEP=1; shift ;;
        --dry-run) DRY=1; shift ;;
        -h|--help) sed -n '4,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || { echo "--timeout must be a number of seconds" >&2; exit 2; }
[[ "$TEMPLATE" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "--template has unexpected characters" >&2; exit 2; }

SDK="${QUALIFY_SDK_DIR:-$REPO/sdk/agent-runtime}"   # test hook
H="${SENTRA_HOME:-$HOME/sentra-run}"
RT_URL="http://127.0.0.1:${SENTRA_RUNTIME_PORT:-9096}"
CONSOLE="${QUALIFY_CONSOLE_URL:-https://127.0.0.1:${SENTRA_PORT:-9195}}"   # QUALIFY_CONSOLE_URL: test hook
FLUX="${SENTRA_FLUXVM_URL:-http://127.0.0.1:7788}"
ID="$(od -An -N3 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"; ID="${ID:-$$}"
AGENT="qualify-$ID"
OUT="${OUT:-$PWD/sentra-qualify-$(date -u +%Y%m%dT%H%M%SZ)}"

if [ "$DRY" = 1 ]; then
    cat <<PLAN
would run, on this machine:
  1. scripts/lib/cloud-check.sh check --json            (must exit 0)
  2. curl $FLUX/readyz ; curl $RT_URL/healthz ; curl -k $CONSOLE/ ; $RT_URL/v1/agents without a token must be 401
  3. node sdk/agent-runtime/src/cli.js deploy examples/agent-runtime/ops-agent.ts --name $AGENT --template $TEMPLATE
     POST $RT_URL/v1/sessions, poll until completed (timeout ${TIMEOUT}s), then cancel and purge the session and agent
  4. GET $RT_URL/v1/audit (chain_ok must be true); sentractl audit verify when SENTRA_TOKEN is set
  5. write evidence to $OUT
The runtime token is read from $H/secrets/runtime_token and never printed or written to the evidence.
PLAN
    exit 0
fi

mkdir -p "$OUT"
RESULTS=()
pass() { RESULTS+=("PASS|$1|$2"); printf '[ ok ] %-22s %s\n' "$1" "$2"; }
fail() { RESULTS+=("FAIL|$1|$2"); printf '[FAIL] %-22s %s\n' "$1" "$2"; }
skip() { RESULTS+=("SKIP|$1|$2"); printf '[skip] %-22s %s\n' "$1" "$2"; }
http() { curl -sk --connect-timeout 3 -m 10 -o /dev/null -w '%{http_code}' "$@" 2>/dev/null; }

# ---- 1. readiness ---------------------------------------------------------------------------------------------------
LIB="$REPO/scripts/lib/cloud-check.sh"
if [ -f "$LIB" ]; then
    if bash "$LIB" check --json >"$OUT/cloud-check.json" 2>"$OUT/cloud-check.err"; then
        pass readiness "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); i=d["info"]; print(d["provider"], i["instance_type"], "bare_metal=%s" % d["bare_metal"])' "$OUT/cloud-check.json" 2>/dev/null)"
    else
        fail readiness "see $OUT/cloud-check.json (run: bash $LIB check)"
    fi
else
    fail readiness "$LIB not found"
fi

# ---- 2. services ----------------------------------------------------------------------------------------------------
[ "$(http "$FLUX/readyz")" = 200 ] && pass fluxvm "$FLUX/readyz 200" || fail fluxvm "$FLUX/readyz did not answer 200 (systemctl status fluxvm)"
[ "$(http "$RT_URL/healthz")" = 200 ] && pass runtime "$RT_URL/healthz 200" || fail runtime "$RT_URL/healthz did not answer 200 (sentra-userland.sh status)"
code="$(http "$CONSOLE/")"; case "$code" in 2*|3*) pass console "$CONSOLE answers $code" ;; *) fail console "$CONSOLE answered '$code'" ;; esac
[ "$(http "$RT_URL/v1/agents")" = 401 ] && pass runtime_auth "no token is refused (401)" || fail runtime_auth "$RT_URL/v1/agents without a token did not answer 401"

# ---- 3. one agent session in a microVM ------------------------------------------------------------------------------
TOKEN=""; [ -r "$H/secrets/runtime_token" ] && TOKEN="$(cat "$H/secrets/runtime_token")"
auth() { curl -sk --connect-timeout 3 -m 20 -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' "$@"; }
SID=""
cleanup() {
    [ "$KEEP" = 1 ] && { echo "kept agent $AGENT${SID:+ and session $SID}"; return; }
    if [ -n "$SID" ] && [ -n "$TOKEN" ]; then
        auth -X DELETE "$RT_URL/v1/sessions/$SID" >/dev/null 2>&1
        auth -X POST "$RT_URL/v1/sessions/$SID/purge" >/dev/null 2>&1
    fi
}
trap cleanup EXIT
trap 'echo; echo interrupted; exit 1' INT TERM

if [ "$SKIP_AGENT" = 1 ]; then
    skip agent_run "--skip-agent"
elif [ -z "$TOKEN" ]; then
    fail agent_run "no runtime token at $H/secrets/runtime_token (is SENTRA_HOME right?)"
elif ! command -v node >/dev/null 2>&1; then
    fail agent_run "node not found"
elif [ ! -d "$SDK/node_modules" ]; then
    fail agent_run "SDK dependencies missing: (cd $SDK && npm install)"
else
    dep="$(cd "$SDK" && SENTRA_AGENT_URL="$RT_URL" SENTRA_AGENT_TOKEN="$TOKEN" node src/cli.js deploy ../../examples/agent-runtime/ops-agent.ts --name "$AGENT" --template "$TEMPLATE" 2>&1)"; drc=$?
    printf '%s\n' "$dep" | sed "s/$TOKEN/<token>/g" >"$OUT/deploy.txt"
    if [ "$drc" != 0 ]; then
        fail agent_run "deploy failed (template '$TEMPLATE' exists? see $OUT/deploy.txt)"
    else
        resp="$(auth -X POST "$RT_URL/v1/sessions" -d "{\"agent\":\"$AGENT\",\"input\":{}}")"
        SID="$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id",""))' 2>/dev/null)"
        if [ -z "$SID" ]; then
            fail agent_run "session not created: $resp"
        else
            status=""; t0=$SECONDS
            while [ $((SECONDS - t0)) -lt "$TIMEOUT" ]; do
                s="$(auth "$RT_URL/v1/sessions/$SID")"; printf '%s\n' "$s" >"$OUT/session.json"
                status="$(printf '%s' "$s" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' 2>/dev/null)"
                case "$status" in completed|failed) break ;; esac
                sleep "${QUALIFY_POLL:-3}"
            done
            auth "$RT_URL/v1/sessions/$SID/events" -m 20 >"$OUT/events.txt" 2>/dev/null
            case "$status" in
                completed) pass agent_run "session $SID completed in $((SECONDS - t0))s in a FluxVM sandbox" ;;
                failed) fail agent_run "session failed: $(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("error",""))' "$OUT/session.json" 2>/dev/null) (events: $OUT/events.txt)" ;;
                *) fail agent_run "session still '$status' after ${TIMEOUT}s" ;;
            esac
        fi
    fi
fi

# ---- 4. audit chain -------------------------------------------------------------------------------------------------
if [ -n "$TOKEN" ]; then
    a="$(auth "$RT_URL/v1/audit?limit=5")"; printf '%s\n' "$a" >"$OUT/audit.json"
    ok_chain="$(printf '%s' "$a" | python3 -c 'import json,sys; c=json.load(sys.stdin).get("chain",{}); print("%s %s" % (c.get("chain_ok"), c.get("entries")))' 2>/dev/null)"
    case "$ok_chain" in
        "True "*) pass audit_chain "chain_ok true, ${ok_chain#True } entries (0 entries means nothing was recorded yet, not a proof)" ;;
        *) fail audit_chain "chain not ok: '$ok_chain' ($OUT/audit.json)" ;;
    esac
else
    fail audit_chain "no runtime token"
fi
if [ -n "${SENTRA_TOKEN:-}" ] && command -v sentractl >/dev/null 2>&1; then
    if sentractl audit verify >"$OUT/sentrad-audit-verify.txt" 2>&1; then pass sentrad_audit "sentractl audit verify ok"; else fail sentrad_audit "sentractl audit verify failed ($OUT/sentrad-audit-verify.txt)"; fi
else
    skip sentrad_audit "set SENTRA_TOKEN and install sentractl to verify the gateway's own chain"
fi

# ---- summary --------------------------------------------------------------------------------------------------------
nf=0; for r in "${RESULTS[@]}"; do [[ "$r" == FAIL\|* ]] && nf=$((nf + 1)); done
{ printf '{"results":['; sep=""; for r in "${RESULTS[@]}"; do IFS='|' read -r s n d <<<"$r"; printf '%s{"status":"%s","check":"%s","detail":%s}' "$sep" "$s" "$n" "$(printf '%s' "$d" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"; sep=","; done; printf '],"failed":%s}\n' "$nf"; } >"$OUT/summary.json"
echo; echo "evidence: $OUT"
if [ "$nf" = 0 ]; then echo "QUALIFIED: all checks passed on this instance. Record it in docs/cloud/ with the date, provider and instance type."; exit 0; fi
echo "NOT qualified: $nf check(s) failed."; exit 1
