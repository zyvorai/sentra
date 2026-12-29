---
title: Outbound integrations
sidebar_position: 4
---

# Outbound integrations: webhooks, telemetry and SIEM export

This page covers what the runtime sends out. Everything here is set in the runtime's environment (`secrets/runtime.env` in the [install guide](../operator/install.md)); the full variable list is in [Environment variables](../operator/environment.md). Restart the runtime after a change.

## Approval webhook

```bash
ZYVOR_AGENT_APPROVAL_WEBHOOK=https://hooks.example.com/sentra
ZYVOR_AGENT_APPROVAL_WEBHOOK_SECRET=<long random string>
```

Every new approval is POSTed to the URL. The runtime refuses to start if the URL is set without the secret. The request carries `x-zyvor-event: approval.requested`, an `x-zyvor-signature: sha256=<hmac>` header, and a JSON body whose `approval` object holds `id`, `agent`, `kind`, `subject`, `planned_action` and `created_at`. The same URL also receives run and alert events.

## Run webhook

```bash
ZYVOR_AGENT_RUN_WEBHOOK=https://hooks.example.com/runs
ZYVOR_AGENT_RUN_WEBHOOK_SECRET=<long random string>
```

The URL must be `https`, or `http` on loopback. Without the secret the run webhook is off. Events seen: `run.started` and `run.finished`, each with `agent`, `agent_version`, `session_id` and a timestamp. Events are written to disk and retried for up to a day.

## Verify a signature

Both webhooks sign the exact request body with HMAC-SHA256 and send `sha256=<hex>`. In Python:

```python
import hmac, hashlib

def valid(body: bytes, header: str, secret: bytes) -> bool:
    mac = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(mac, header)
```

Compute it over the raw bytes you received, before any JSON parsing.

## OpenTelemetry

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.com
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer abc
OTEL_SERVICE_NAME=sentra-agents     # default: zyvor-merion-runtime
```

The endpoint must be `https` or loopback `http`, and only `http/json` is supported. The runtime posts logs to `<endpoint>/v1/logs` with the service name as a resource attribute.

## SIEM export (OCSF)

`GET /v1/export/audit?format=ocsf` returns the audit journal as newline-delimited JSON shaped like OCSF API Activity (class 6003), one event per journal row. It needs both the operator token and an export token:

```bash
TOK=$(curl -s -X POST -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H 'content-type: application/json' \
  $URL/v1/export-tokens -d '{"scope":"audit:read:1h","ttl_seconds":600}' | jq -r .token)
curl -sD- -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" -H "X-Merion-Export-Token: $TOK" \
  "$URL/v1/export/audit?format=ocsf&limit=500" -o audit.ndjson
```

Each event holds the row's hash in `metadata.uid`. The response header `x-merion-audit-chain` says `ok` or `broken`. Seen:

| Call | Result |
|---|---|
| operator token and export token | 200, content type `application/x-ndjson`, `x-merion-audit-chain: ok` |
| operator token only | 403 |
| export token only, in either header | 401 |

Scopes start with `audit:` or `trajectory:`, or are `pack`. A `trajectory:` token also allows the audit export (see `export_tokens.rs`). The mapping to OCSF was not run through the OCSF schema validator, and the journal file stays the source of truth.

## Chat, phone, model gateways, vault, MCP and A2A

These exist and are documented elsewhere, but have **not** been run against a real service in this documentation pass:

| Integration | Where it is described |
|---|---|
| Slack, Teams, Telegram, WhatsApp approvals | `docs/merion/design/chatops-approvals.md` (its own page says it has not been run against a real Slack workspace or Teams tenant; Teams is link-only) |
| Phone signing and push relays | `docs/merion/mobile/README.md` |
| Model fallback chains, budgets | `docs/merion/MODELS.md` |
| HashiCorp Vault credential sources | `docs/merion/vault/README.md`, `docs/merion/design/credential-sources.md` |
| MCP servers and the runtime as an MCP server | `docs/merion/design/mcp-gateway.md` |
| A2A server and remote agents | `docs/merion/design/a2a.md` |

## Publishing to Git

An applied changeset can be pushed to a new branch, with a draft pull request. Git runs on the host; the remote and its token are never given to the sandbox.

Set `ZYVOR_AGENT_GIT_REMOTES_FILE` to a file such as:

```json
{"remotes": [{
  "name": "app",
  "url": "https://github.com/acme/app.git",
  "base": "main",
  "guest_root": "/workspace/app",
  "agents": ["coder"],
  "token_env": "APP_GIT_TOKEN",
  "pull_request": {"api_url": "https://api.github.com", "repo": "acme/app"}
}]}
```

`guest_root` is the directory in the sandbox that corresponds to the repository root. Only agents listed in `agents` may publish. `token_env` names a host environment variable; without it the host's own Git configuration (for example an SSH key) is used, and no pull request can be opened. Leave out `pull_request` to only push.

After a changeset has been approved and applied, and while the session is still running, the operator asks to publish it:

```bash
curl -X POST "$URL/v1/sessions/$SESSION/changesets/$CHANGESET/publish" \
  -H "Authorization: Bearer $ZYVOR_AGENT_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"remote": "app", "title": "Fix the date parser", "description": "Why the change is needed."}'
```

This writes nothing to the remote. It commits the changed files in a temporary repository on the host and opens a `git-publish` approval whose preview is the diff. Approving it (`POST /v1/approvals/{id}`) pushes that exact commit to a new `sentra/...` branch and opens the draft pull request; the record's `planned_action.result` then holds the branch, commit and pull request address. Changeset auto-approval policies do not decide it. If the push or the pull request fails, the record carries `apply_error` and `POST /v1/approvals/{id}/retry-apply` tries again. The journal records `approval.git-publish`, `git.prepare` (when preparing fails), `git.push` and `git.pull_request`.

### Following up on a pull request

A remote can also answer failed checks and review comments on the pull requests Sentra opened there. It is off unless the remote has a `follow_up` block, and needs `pull_request` and `token_env`:

```json
"follow_up": {"max_attempts": 3}
```

Every two minutes the runtime looks at each such pull request:

1. **What it reacts to.** Failed check runs and commit statuses (once none is still running), and review comments, reviews and conversation comments whose author is the repository's owner, a member or a collaborator. Other people's comments are ignored.
2. **A new session.** The same agent, as the same user, gets the feedback as its input, along with the pull request's address, repository, branch and head commit. Job logs of GitHub Actions are cut to their last 8,000 bytes. Text that looks like it holds a secret is withheld. The host does not put the repository into the sandbox: the agent needs its own way to read the branch.
3. **Treated as untrusted.** Logs, check output and comments may carry instructions written for the agent. The session starts tainted by the Git host (and by whatever the first session had read), its writes are held whether or not the agent tracks taint, and no changeset policy approves its changes.
4. **The same two approvals.** When a person approves the session's changeset and it is applied, a `git-publish` approval appears with the diff. Approving it adds one commit to the pull request's branch. Nothing is pushed without that, and every push has its own.

The push is refused if the branch is not a `sentra/` branch, is the base or default branch, is protected (or the host will not say), has been changed by anyone else, or if the pull request is no longer open. It is never a rewrite. A closed pull request, someone else's push, or `max_attempts` (1 to 10, default 3) sessions end the follow-up for that pull request. One attempt runs at a time: the next starts after the fix is pushed, or the session ends without one.

The token needs to read pull requests, checks, commit statuses, actions (for job logs) and branches, and to write contents. Refusals and errors are journalled as `git.follow_up` and `git.follow_up.stopped`, and each new session as `git.follow_up.started`.

Send `base_commit` when the sandbox's copy was taken from a commit older than the tip of `base`; otherwise the files are committed on top of the tip, and the diff you approve shows any newer work they would overwrite.

In the console, an admin can do the same from the session's Merion view (`/app/merion/{session}`): **Publish to Git** lists the applied changesets and the remotes the agent may use, and the diff is shown on the pending approval. `GET /v1/sessions/{id}/changesets` (operator) returns that list; a remote appears with its name, base branch and repository only.

Limits: at most 64 files of up to 64 KiB each, UTF-8 text only, a diff of up to 200 KiB; symbolic links, submodules and anything under `.git` are refused, as are files that look like they hold a secret. Changes outside `guest_root` are left out and listed under `skipped`. The pull request API is GitHub's.

## What was checked

On 2026-12-18 on a lab host, with a local listener standing in for the receiver: approval, run and OTLP delivery; the run-webhook signatures recomputed and matched for both events; the OCSF export with the three token combinations in the table.

Not checked: any real receiver (Slack, Teams, a SIEM, an OpenTelemetry collector), the approval webhook's signature recomputed (its prefix was seen, the body is longer than the listener kept), OTLP traces for model and tool calls (only logs were seen), alert events, retries after a failed delivery, the OCSF schema, and every row of the last table.
