---
title: Environment variables
sidebar_position: 1
---

<!-- GENERATED FILE. Do not edit. Run `python3 scripts/docs/agent_env.py` to regenerate. -->

# Environment variables

This page is generated from the source. Do not edit it by hand: change the code (or `scripts/docs/agent_env.descriptions.json` for the groups and descriptions) and regenerate.

```sh
python3 scripts/docs/agent_env.py          # write this page
python3 scripts/docs/agent_env.py --check  # exit 1 if this page is out of date
```

129 variables for the agent runtime and 9 for the console daemon (`sentrad`). Most settings loaded at start treat a blank value as unset. The default is the value the code uses when the variable is absent; `unset` means the feature is off or the value is derived elsewhere, as the description says.

Before the Sentra rename the variables were called `ZYVOR_FABRIC_*` (runtime) and `ZYVOR_FABRICD_*` (daemon). Both programs copy each old name to its new name (`SENTRA_*`, `SENTRAD_*`) at start unless the new one is already set, so an existing service file keeps working. The tables below use the new names, except where a variable keeps its own `ZYVOR_AGENT_*` name.

## Agent runtime

Read by `sentra-agent-runtime`. The credentials file can also name further variables (`env` in each credential descriptor); those hold secrets such as provider API keys and are not listed here because their names are the operator's choice.

### Required

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_API_TOKEN` | unset | Bearer token for the operator API. The runtime refuses to start without it unless ZYVOR_AGENT_ALLOW_NO_AUTH is set. When ZYVOR_AGENT_USER_TOKEN_SECRET is unset, the key that signs user tokens is derived from this token. |

### Networking

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_EGRESS_ADVERTISE_HOST` | unset | Host address the sandbox uses to reach the egress broker. When unset the runtime asks FluxVM for the sandbox's default gateway. Set it explicitly when that gateway is not the right address. |
| `ZYVOR_AGENT_EGRESS_LISTEN` | `0.0.0.0:18082` | Address of the egress broker, the one port the sandbox can reach. Firewall it so only sandbox networks can connect. |
| `ZYVOR_AGENT_FLUXVM_URL` | `http://127.0.0.1:7788` | Base URL of the FluxVM API that runs the sandboxes. |
| `ZYVOR_AGENT_LISTEN` | `127.0.0.1:9096` | Address of the public operator API. |
| `ZYVOR_AGENT_PROXY_CONNECT_PORTS` | `443` | Comma-separated ports a CONNECT tunnel may target. |
| `ZYVOR_AGENT_PROXY_LISTEN` | `0.0.0.0:18083` | Address of the HTTPS CONNECT proxy for browsers in the sandbox. The value `off` (any case) disables the proxy. |

### Security and policy

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_ALLOW_NO_AUTH` | unset | Lets the runtime start with no API token, in which case every caller is the operator. Any non-blank value turns it on, including 0; the README writes it as 1. Use it only when something else restricts access, such as a loopback bind. |
| `ZYVOR_AGENT_CONFINE` | unset | Set to 1 to force `confinement: strict` for every agent, whatever its manifest says. |
| `ZYVOR_AGENT_DATA_POLICY_FILE` | unset | Path to a JSON file that labels guest paths and content by sensitivity and refuses applying, publishing, sending or storing what is protected. Read at every decision; if it is set but unreadable or invalid, applies, publications, brokered requests and host model calls are refused and session events are held. Unset turns the check off. See [Data sensitivity](runtime-reference.md#data-sensitivity). |
| `ZYVOR_AGENT_EGRESS_BIND_SOURCE` | unset | Set to 1 to refuse an egress capability presented from any address other than the one FluxVM gave the session's sandbox. Always on when ZYVOR_AGENT_FORK is 1. |
| `ZYVOR_AGENT_EXTRA_CA_FILE` | unset | Comma-separated PEM files of extra root certificates the broker trusts for upstream TLS, for private CAs. |
| `ZYVOR_AGENT_FLUXVM_TOKEN` | unset | Bearer token sent to the FluxVM API. |
| `ZYVOR_AGENT_GIT_REMOTES_FILE` | unset | Path to a JSON file naming the Git remotes applied changesets may be published to, and which agents may use each. Unset turns publishing off. See [Publishing to Git](../developer/integrations.md#publishing-to-git). |
| `ZYVOR_AGENT_GUARD_TOKEN` | unset | Optional bearer token for the guard. Startup is refused unless the guard URL is https or a loopback host. |
| `ZYVOR_AGENT_GUARD_URL` | unset | URL (http or https) of an operator-run service that may refuse any brokered request. Unset means no guard. |
| `ZYVOR_AGENT_IDENTITY_ISSUER` | unset | Public https URL, with no trailing slash, that other services know this runtime by. With a recording key it lets an agent get an ES256 identity token whose `iss` is this URL. Unset leaves only the EdDSA token. |
| `ZYVOR_AGENT_IDENTITY_KEY_GENERATION` | `0` | Which ES256 key generation signs new identity tokens. Raise it to rotate. |
| `ZYVOR_AGENT_IDENTITY_PREVIOUS_GENERATIONS` | unset | Comma-separated older key generations still listed in the key set, so tokens issued before a rotation keep checking until they expire. |
| `ZYVOR_AGENT_KEEP_MODE` | unset | Reading it logs a warning. Deprecated spelling of `ZYVOR_AGENT_MERION_MODE`; the new name wins when both are set. |
| `ZYVOR_AGENT_MERION_MODE` | unset | Set to 1 for Merion fail-closed mode: policy signers are required, unsigned policy and unsigned deployments are refused, and the security profile defaults to `measured`. |
| `ZYVOR_AGENT_MITM_CA_DIR` | unset | Directory holding the TLS interception CA (`ca.pem`, `ca.key`), created on first use. Unset turns TLS interception off. |
| `ZYVOR_AGENT_POLICY_REQUIRE_SIGNATURE` | unset | `1` or `0`. Ignored when Merion mode is on, where a signature is always required. Otherwise, when unset, a signature is required exactly when trusted signers are configured. |
| `ZYVOR_AGENT_POLICY_TRUSTED_SIGNERS` | unset | Comma-separated hex Ed25519 public keys (32 bytes each) that may sign `merion.policy.yaml` and deployments. Required when Merion mode is on. |
| `ZYVOR_AGENT_RECORDING_KEY` | unset | 32-byte Ed25519 seed as 64 hex characters. It signs session recordings, evidence packs and agent identity tokens; those features are off without it. A malformed value stops the start. |
| `ZYVOR_AGENT_RECOVER_KEY_A` | unset | First of two keys needed for dual-key host recovery of a session. Both must be set and presented; confidential profiles never accept recovery. |
| `ZYVOR_AGENT_RECOVER_KEY_B` | unset | Second of the two host-recovery keys. See ZYVOR_AGENT_RECOVER_KEY_A. |
| `ZYVOR_AGENT_REQUIRE_DEVICE_SIGNATURE` | unset | Set to 1 to require that every decision made with a user token is signed by an enrolled phone. |
| `ZYVOR_AGENT_SECURITY_PROFILE` | unset | FluxVM security profile passed to sandbox create. Unset means FluxVM's own default, except in Merion mode where it is `measured`. |
| `ZYVOR_AGENT_SENTINEL_API_KEY` | unset | Optional bearer token sent to the sentinel reviewer. |
| `ZYVOR_AGENT_SENTINEL_CAN_ALLOW` | unset | Set to 1 to let a sentinel `allow` verdict release a single request. Any other value treats `allow` as `escalate`. It never creates a session grant. |
| `ZYVOR_AGENT_SENTINEL_MODEL` | unset | Model name for the sentinel reviewer. Required when ZYVOR_AGENT_SENTINEL_URL is set. |
| `ZYVOR_AGENT_SENTINEL_URL` | unset | Base URL of the reviewer model for `egress_mode: "sentinel"`; `/chat/completions` is appended. Unset means sentinel agents fall back to asking an operator. |
| `ZYVOR_AGENT_SKILL_SCOPES_FILE` | unset | Path to a JSON policy naming which skill scopes each agent `skill_scope` may mount. An optional `reach` map limits a skill scope to sealed, scoped or wide agents. |
| `ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS` | unset | Comma-separated hex Ed25519 public keys (32 bytes each) whose holders may sign skills. When set, an unsigned or unverified skill is refused at publish, deploy and session start. |
| `ZYVOR_AGENT_USER_TOKEN_SECRET` | unset | Secret that signs user tokens. When unset the signing key is derived from ZYVOR_AGENT_API_TOKEN, so a shard needs no extra setting. Set it to rotate user tokens independently of the operator token. |
| `ZYVOR_AGENT_VAULT_UNWRAP_REQUIRED` | unset | Set to 1 to require an `X-Merion-Unwrap-Token` header when a credential is resolved. This is a software gate; the secrets still come from the host environment. |
| `ZYVOR_AGENT_VAULT_USER_HELD` | unset | Set to 1 to label the secret backend `user-held-pending`. This is a label only; the secrets are still host environment material. |

### Storage

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_EVENT_RETENTION_DAYS` | unset | Delete the event log of sessions that ended this many days ago. Unset or 0 keeps it. |
| `ZYVOR_AGENT_MEMORY_PROPOSAL_RETENTION_DAYS` | unset | Drop memory proposals nobody reviewed after this many days. Unset or 0 keeps them. |
| `ZYVOR_AGENT_RECEIPT_RETENTION_DAYS` | unset | Forget action receipts this many days old. Unset or 0 keeps them. A forgotten receipt no longer answers a repeat of its idempotency key, so keep this longer than any agent retries. |
| `ZYVOR_AGENT_SNAPSHOT_DIR` | `/var/lib/fluxvm/agent-snapshots` | Directory for FluxVM hibernation snapshots. It cannot be under /home, because FluxVM's unit mounts /home read-only. |
| `ZYVOR_AGENT_STATE_DIR` | `/var/lib/sentra-agent` | Directory for deployments, sessions and event state. |
| `ZYVOR_AGENT_SUGGESTION_RETENTION_DAYS` | unset | Forget suggestions: undecided ones after this many days, decided ones this many days after the decision. Unset or 0 keeps them. A forgotten dismissal can be proposed again. |
| `ZYVOR_AGENT_THREAD_RETENTION_DAYS` | unset | Forget conversation threads idle this many days. Unset or 0 keeps them until the user forgets them; the maximum is 3650. |

### Model and credentials

| Variable | Default | Description |
|---|---|---|
| `FABRIC_AI_API_KEY` | unset | Old name of `SENTRA_AI_API_KEY`, still read when the new one is unset. |
| `SENTRA_AI_API_KEY` | unset | Optional bearer key sent for credentials of kind `fabric` when the inference endpoint requires one. Empty means no Authorization header. Read before `FABRIC_AI_API_KEY`. |
| `ZYVOR_AGENT_CREDENTIALS_FILE` | unset | Path to the JSON file of credential descriptors that agents may be granted. |
| `ZYVOR_AGENT_JUDGE_API_KEY` | unset | Optional bearer token sent to the judge. |
| `ZYVOR_AGENT_JUDGE_MODEL` | unset | Model name for the judge. Required when ZYVOR_AGENT_JUDGE_URL is set. |
| `ZYVOR_AGENT_JUDGE_TEMPERATURE` | `0` | Sampling temperature sent with each grade: a number from 0 to 2, or `omit` to send none. Unset means 0. Use `omit` for models that refuse a fixed temperature. |
| `ZYVOR_AGENT_JUDGE_URL` | unset | OpenAI-compatible base URL of the model that grades `judge` eval checks; `/chat/completions` is appended. Unset means a judge check fails with a reason. |
| `ZYVOR_AGENT_MODEL_CACHE_SECS` | unset | Seconds a use-case model reply may be reused for the same user, agent, endpoint and text. Unset or 0 turns the cache off; values above 86400 are capped at 86400. |
| `ZYVOR_AGENT_MODEL_CHAINS_FILE` | unset | Path to the operator-written JSON file of fallback chains for the model step. |
| `ZYVOR_AGENT_MODEL_HOSTS` | unset | Comma-separated hosts, beyond the Anthropic, OpenAI and Gemini APIs, whose model calls are metered, budgeted and checked by `input_pii` (a model gateway or a regional endpoint). |
| `ZYVOR_AGENT_MODEL_PRICES_FILE` | unset | Path to the operator-written JSON file of model prices and per-agent budgets. Without it a model call has no cost figure and cost-based alert rules are skipped. |

### Notifications

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS` | unset | Seconds before a still-pending broker-held approval of a running session is closed as denied (`decided_by` `policy:auto-deny`). Accepts 60 to 604800 and must be greater than the escalate delay. Nothing is ever auto-approved. |
| `ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS` | unset | Seconds before a pending approval is announced to a second approver. Accepts 60 to 604800; any other set value stops the start. |
| `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK` | unset | https URL (http only for loopback) of the second approver's signed `approval.escalated` webhook. Requires ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET. |
| `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET` | unset | HMAC secret for the escalation webhook. Required when ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK is set. |
| `ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS` | unset | Seconds a pending approval waits before one `approval.reminder` event and chat line. Accepts 60 to 604800; any other value leaves reminders off. |
| `ZYVOR_AGENT_APPROVAL_WEBHOOK` | unset | URL that every new approval is POSTed to, signed with `x-zyvor-signature: sha256=<HMAC>`. Also receives run and alert events. Requires ZYVOR_AGENT_APPROVAL_WEBHOOK_SECRET. |
| `ZYVOR_AGENT_APPROVAL_WEBHOOK_SECRET` | unset | HMAC secret for the approval webhook. Required when ZYVOR_AGENT_APPROVAL_WEBHOOK is set; the start fails without it. |
| `ZYVOR_AGENT_CONSOLE_URL` | unset | Base URL of the console. When set, chat messages about an approval link to `<base>/merion/cockpit#approval-<id>`. Must be https, or http for loopback. |
| `ZYVOR_AGENT_ESCALATE_SLACK_WEBHOOK` | unset | Slack incoming-webhook URL that receives a plain line when an approval is escalated. Never buttons. |
| `ZYVOR_AGENT_ESCALATE_TEAMS_WEBHOOK` | unset | Teams webhook URL that receives a plain line when an approval is escalated. |
| `ZYVOR_AGENT_ESCALATE_TELEGRAM_CHAT_ID` | unset | Telegram chat id that receives a plain line when an approval is escalated, sent by the same bot as ZYVOR_AGENT_TELEGRAM_BOT_TOKEN. |
| `ZYVOR_AGENT_PUSH_NOTICE_TEXT` | unset | Set to 1 to allow the person's own text in push notices. |
| `ZYVOR_AGENT_PUSH_RELAYS` | unset | JSON object of push kind to relay URL (https, or http for loopback). A relay run by the vendor turns the signed message into a push on the person's phone. |
| `ZYVOR_AGENT_PUSH_RELAY_SECRET` | unset | Secret that signs what push relays receive. When unset the approval webhook secret is used; with neither, no notice is sent. |
| `ZYVOR_AGENT_RUN_WEBHOOK` | unset | https URL (http only for loopback) that receives signed run events such as `run.finished`. Needs ZYVOR_AGENT_RUN_WEBHOOK_SECRET. Events are spooled to disk and retried for up to a day. |
| `ZYVOR_AGENT_RUN_WEBHOOK_SECRET` | unset | HMAC secret for the run webhook. Without it the run webhook is off. |
| `ZYVOR_AGENT_SLACK_SIGNING_SECRET` | unset | Slack app signing secret, used to verify button clicks posted to `/v1/chatops/slack/interact`. |
| `ZYVOR_AGENT_SLACK_USERS` | unset | JSON object mapping Slack user ids to Merion user ids, for deciding approvals from Slack. |
| `ZYVOR_AGENT_SLACK_WEBHOOK` | unset | Slack incoming-webhook URL that receives new approvals. |
| `ZYVOR_AGENT_TEAMS_WEBHOOK` | unset | Teams webhook URL that receives new approvals. |
| `ZYVOR_AGENT_TELEGRAM_API` | `https://api.telegram.org` | Base URL of the Telegram Bot API, for a mirror or a test server. |
| `ZYVOR_AGENT_TELEGRAM_BOT_TOKEN` | unset | Telegram bot token used to send approval messages. |
| `ZYVOR_AGENT_TELEGRAM_CHAT_ID` | unset | Telegram chat id that receives new approvals. Digits with an optional leading minus. |
| `ZYVOR_AGENT_TELEGRAM_USERS` | unset | JSON object mapping Telegram user ids (as strings) to Merion user ids. |
| `ZYVOR_AGENT_TELEGRAM_WEBHOOK_SECRET` | unset | Secret token set with Telegram `setWebhook`; it authenticates calls to `/v1/chatops/telegram/webhook`. |
| `ZYVOR_AGENT_WHATSAPP_API` | `https://graph.facebook.com/v21.0` | Base URL of the WhatsApp Cloud API, for a mirror or a test server. |
| `ZYVOR_AGENT_WHATSAPP_APP_SECRET` | unset | Meta app secret, used to verify the HMAC on calls to `/v1/chatops/whatsapp/webhook`. |
| `ZYVOR_AGENT_WHATSAPP_PHONE_ID` | unset | WhatsApp phone number id the messages are sent from. Digits only. |
| `ZYVOR_AGENT_WHATSAPP_TO` | unset | WhatsApp number (digits, no plus) that receives new approvals. |
| `ZYVOR_AGENT_WHATSAPP_TOKEN` | unset | WhatsApp Cloud API access token used to send approval messages. |
| `ZYVOR_AGENT_WHATSAPP_USERS` | unset | JSON object mapping WhatsApp numbers (digits) to Merion user ids. |
| `ZYVOR_AGENT_WHATSAPP_VERIFY_TOKEN` | unset | Token Meta presents in the one-time handshake when the webhook is registered. |

### Limits and timing

| Variable | Default | Description |
|---|---|---|
| `ZYVOR_AGENT_APPROVAL_SIGN_TTL_SECONDS` | `3600` | Seconds a phone has to sign a decision after the approval opened. Clamped to 60 to 86400. |
| `ZYVOR_AGENT_EVIDENCE_EVERY_HOURS` | `24` | Hours between scheduled evidence packs. 0 turns the schedule off. |
| `ZYVOR_AGENT_EVIDENCE_KEEP_DAYS` | `90` | Scheduled evidence packs older than this many days are deleted. 0 keeps them all. |
| `ZYVOR_AGENT_EXPIRY_SCAN_INTERVAL_MS` | `1000` | Interval of the runtime's session time-to-live scan. Not faster than 250 ms. |
| `ZYVOR_AGENT_FLUXVM_READ_TIMEOUT_SECS` | `30` | Seconds a plain read (GET) to FluxVM may take. Values are clamped to 1 to 600; an unset or unparsable value gives the default. |
| `ZYVOR_AGENT_GOAL_RETRY_BASE_SECS` | `15` | First retry delay of a failed goal step; it doubles each time up to ten minutes. |
| `ZYVOR_AGENT_GOAL_TICK_MS` | `5000` | How often the goal worker looks at autorun goals. Not faster than 200 ms. |
| `ZYVOR_AGENT_GUARD_TIMEOUT_SECS` | `3` | Seconds the guard may take, from 1 to 60. A value outside that range stops the start. |
| `ZYVOR_AGENT_GUEST_START_TIMEOUT_SECS` | `30` | Seconds to wait for the guest agent of a freshly created sandbox to accept commands before the start fails. |
| `ZYVOR_AGENT_IDLE_SCAN_INTERVAL_MS` | `1000` | Interval of the scan that auto-hibernates safe waiting sessions. Not faster than 250 ms. |
| `ZYVOR_AGENT_JUDGE_MAX_CALLS_PER_DAY` | `2000` | Judge calls allowed in any 24 hours; 0 means no cap. The count is in memory, so a restart resets it. |
| `ZYVOR_AGENT_JUDGE_TIMEOUT_SECS` | `30` | Seconds one grade may take. |
| `ZYVOR_AGENT_MAX_MEMORY_MIB` | unset | Ceiling for a manifest's `resources.memory_mib`; a manifest above it is rejected at deploy. Unset means FluxVM's own limits decide. |
| `ZYVOR_AGENT_MAX_VCPUS` | unset | Ceiling for a manifest's `resources.vcpus`; a manifest above it is rejected at deploy. Unset means FluxVM's own limits decide. |
| `ZYVOR_AGENT_SANDBOX_CREATE_CONCURRENCY` | `4` | How many sandboxes may be created at once. Values are clamped to 1 to 64; an unset or unparsable value gives the default. Running sandboxes are not affected. |
| `ZYVOR_AGENT_SENTINEL_TIMEOUT_SECS` | `15` | Seconds one sentinel review may take. |
| `ZYVOR_AGENT_SYNC_INTERVAL_MS` | `300` | Interval of the guest event sync. The loops that use it never run faster than 50 ms or 250 ms. |
| `ZYVOR_AGENT_USER_MAX_ARTIFACTS` | unset | Most artifacts one user may keep. Unset or 0 means no limit; over it the user gets HTTP 429. |
| `ZYVOR_AGENT_USER_MAX_MODEL_CALLS_PER_DAY` | unset | Most model-step calls one user may make in 24 hours. Unset or 0 means no limit; over it the user gets HTTP 429. |
| `ZYVOR_AGENT_USER_MAX_RUNS_PER_DAY` | unset | Most sessions (use-case runs included) one user may start in 24 hours. Unset or 0 means no limit; over it the user gets HTTP 429. |
| `ZYVOR_AGENT_WARM_POOL_CLAIM_STALE_SECS` | `300` | Seconds after which an abandoned durable warm-pool claim is cleaned up, for example after a crash. |
| `ZYVOR_AGENT_WARM_POOL_MAX_CREATE_PER_TICK` | `2` | Most standby sandboxes created per agent in one warm-pool pass. |
| `ZYVOR_AGENT_WARM_POOL_RECONCILE_INTERVAL_MS` | `2000` | Interval of the warm-pool health and replenishment pass. |

### Optional features

| Variable | Default | Description |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL for OTLP export of logs and traces. Must be https, or http on loopback; anything else leaves export off. Unset means no export. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Comma-separated `key=value` headers sent with each OTLP export request. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | unset | Only `http/json` is supported; any other value turns OTLP export off. |
| `OTEL_SERVICE_NAME` | `zyvor-merion-runtime` | Service name reported in OTLP data. |
| `RUST_LOG` | unset | Log filter, in the `tracing` env-filter syntax, for example `info` or `sentra_agent_runtime=debug`. |
| `ZYVOR_AGENT_A2A_URL` | unset | Public base URL of this runtime for A2A. Unset turns the A2A server off. A trailing slash is removed. |
| `ZYVOR_AGENT_CHANGESET_POLICY_DRYRUN_FILE` | unset | Path to a changeset auto-approval policy file. For each changeset the runtime journals whether the policy would have approved it; it never decides anything. The file is read on every call. |
| `ZYVOR_AGENT_EVIDENCE_DIR` | unset | Directory where scheduled evidence packs are written. Off when unset, and also off without a recording key. |
| `ZYVOR_AGENT_FORK` | unset | Set to 1 to turn on `POST /v1/sessions/{id}/fork`. Off by default because FluxVM fork is verified on one host only. It also turns on ZYVOR_AGENT_EGRESS_BIND_SOURCE. |
| `ZYVOR_AGENT_NET_WATCH_SECS` | unset | Seconds between reads of the host's network drop counters for running confined sessions, written to the journal as `net.drop` and `net.coverage` rows. At least 5. Unset or 0 turns it off. Record only, and not yet verified against a real FluxVM host. |
| `ZYVOR_AGENT_OTLP_GENAI` | `on` | Send model and MCP tool calls as GenAI spans. On unless set to 0. |
| `ZYVOR_AGENT_OTLP_INCLUDE_SUBJECT` | unset | Set to 1 to include the subject of each journal row in OTLP data. Off otherwise. |
| `ZYVOR_AGENT_PLANNER_AGENT` | unset | Name of the agent that proposes plans for goals. A request may name another; when this is unset the request must name one. |
| `ZYVOR_AGENT_SECOND_OPINION` | unset | Set to 1 to ask the judge model for advice on each new approval. Advice only; it never approves or denies. Needs a judge (ZYVOR_AGENT_JUDGE_URL) and counts against its daily cap. |
| `ZYVOR_AGENT_TEMPLATE_BASE` | `https://codeload.github.com` | Host that template and skill library archives are fetched from; replace it to use a mirror. Only used when ZYVOR_AGENT_TEMPLATE_FETCH is 1. |
| `ZYVOR_AGENT_TEMPLATE_FETCH` | unset | Set to 1 to turn on `POST /v1/templates/deploy` and skill library imports, which download a commit from a public repository. Off by default. |
| `ZYVOR_AGENT_WATCH_ROOT` | unset | Directory that folder triggers live under. Unset turns folder triggers off. |
| `ZYVOR_DEMO_TEMPLATE` | `node22-agent` | FluxVM template used for built-in demo sessions. |

## Console daemon (sentrad)

Read by `sentrad`. Only the `SENTRAD_*` variables are listed; the daemon reads further settings from its configuration file and a few unprefixed variables that this page does not cover.

### Networking

| Variable | Default | Description |
|---|---|---|
| `SENTRAD_LISTEN` | unset | Overrides `daemon.listen`. Without a config file the built-in default is `127.0.0.1:9095`. |
| `SENTRAD_PUBLIC_URL` | unset | Overrides `daemon.public_url`, the base URL clients use to reach the daemon. Surrounding spaces and a trailing slash are removed; a blank value is ignored. When unset the URL is derived from the listen address and TLS setting. |

### Security and policy

| Variable | Default | Description |
|---|---|---|
| `SENTRAD_ADMIN_PASSWORD` | unset | Password for the seeded admin account. It is used only when `auth.default_admin_password` is absent from the config file. When neither is set the daemon reuses `/var/lib/sentrad/.admin_password` if it exists, or generates a random password and writes it there. |
| `SENTRAD_AGENT_RUNTIME_TOKEN` | unset | Bearer token the daemon sends to the agent runtime (the value of the runtime's ZYVOR_AGENT_API_TOKEN). Takes precedence over `agent_runtime.token` in the config file. |
| `SENTRAD_ALLOW_INSECURE_JWT_SECRET` | unset | Set to `1` or `true` to allow a placeholder or short JWT secret. Development only; it logs a warning. |
| `SENTRAD_JWT_SECRET` | unset | Secret that signs console login tokens. It is used only when `auth.jwt_secret` is absent from the config file. When neither is set the daemon generates a secret and persists it at `/var/lib/sentrad/.jwt_secret`, so tokens survive restarts. Startup fails on a known placeholder or a short secret unless SENTRAD_ALLOW_INSECURE_JWT_SECRET is set. |

### Storage

| Variable | Default | Description |
|---|---|---|
| `SENTRAD_CONFIG` | unset | Path to the sentrad TOML file, tried before `/etc/sentrad/sentrad.toml`, `configs/sentrad.toml` and `sentrad.toml`. A file that cannot be read is skipped; with none found, built-in defaults apply. |
| `SENTRAD_LIBEXEC_DIR` | `/usr/libexec/sentrad` | Directory the daemon's schedulers look in for their helper scripts. A script that is not installed there is skipped. |

### Optional features

| Variable | Default | Description |
|---|---|---|
| `SENTRAD_LOG_LEVEL` | unset | Log filter for the daemon, for example `info` or `debug`. When unset, RUST_LOG is used, then `info`. Noisy transport crates are held at `warn` either way. |
