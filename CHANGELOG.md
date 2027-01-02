# Changelog

## Unreleased

## 0.8.0 - 2027-01-02

**Upgrade notes (breaking):** the evaluation Docker Compose profile has no default admin password (set `SENTRAD_ADMIN_PASSWORD` or read the generated one; a volume created earlier keeps its old password, so change it). `prepare-receiver` for native migration no longer takes `disk_path`.

**Security:** no published default password, delegated and ephemeral child sessions inherit the parent session's restrictions, and documentation-site dependencies with advisories were patched.

### Security

- **The eval Docker Compose profile no longer has a default admin password.** It used `eval-admin-only` while listening on every host interface. Set `SENTRAD_ADMIN_PASSWORD`, or read the generated one from `/var/lib/sentrad/.admin_password`. A volume created earlier keeps its old password: change it.

### Fixed

- **Helm: upgrades keep the JWT secret, and a changed secret restarts sentrad.** The documented `helm upgrade` commands no longer pass a new `security.jwtSecret` on every run, which changed the signing key while running pods kept the old one until their next restart. The DaemonSet now carries a `checksum/secret` annotation. The first upgrade to this chart restarts the pods once.

### Changed

- **Native migration receivers follow FluxVM 0.4.36 (#803, preview).** The receiver calls Sentra sent did not match FluxVM's, so a receiver could not be prepared. It is now created from the source VM's record and activated before the transfer. **Breaking:** `prepare-receiver` no longer takes `disk_path` and returns `source_vm_id` and `token`; `POST /api/migration/receivers/{id}/activate` is replaced by `…/commit`, which removes the source copy and adopts the receiver (`sentractl runtime migrate commit-receiver`). The cut-over helper now journals each step, including the network snapshot, and `recover` finishes or undoes it after a controller restart. It does not fence the cluster, and `sentrad` does not run it. Tested against stub HTTP servers only, not two nodes. See `backend/migration/CUTOVER.md`.

### Added

- **Filter a run's timeline.** The run page can show only problems (failed or denied) or only waiting steps, limit the timeline to one kind of step, and search by action, subject, host or model. The filter is kept in the address, so the link can be shared. Filtering changes only what is listed, not the run's figures.

- **Skills marketplace policy and eval gates (#798, second part).** A new version of a skill that live agents with golden sets use becomes current only if those sets pass with it; otherwise it is held, and deploys that pin it are refused until an admin promotes it (`/v1/skills/{name}/gate` and `…/versions/{version}/promote`, `sentractl skill gate|promote`). Registered MCP tool servers gain `allowed_reach` (which of sealed, scoped and wide agents may use them) and `max_calls_per_minute_per_agent`; the skill scope policy gains the same reach limit. `sentractl skill sign` and `skill publish --sign-key` sign skills, and a library import accepts a `SKILL.sig` per folder. The console's Tools page has a searchable skill list with versions, scores and an admin override, edits the new tool server limits and takes a pasted signature. New author guide: `docs/agents/developer/skills.md`. A publish that waits on golden sets answers 202 instead of 201.

- **Project runs, a console view for members, and import of earlier runs (#796).** `GET /v1/projects/{id}/runs` lists a project's sessions with their conversations (a user token sees its own), in the console under **Show runs** and with `sentra-agent project runs`. Members who are not admins can now open their projects in the console: the gateway calls the runtime as them, so membership and roles are checked there. `sentra-agent project import-runs` (operator) adds ended runs that belong to no project. Tested against a stand-in FluxVM and a mock console API, not a real cell or sentrad.
- **Data sensitivity: content rules and visibility (#800).** The data policy file takes a `content` list: literal markers and pattern detectors (`card`, `ssn`, `email`, `phone`, `secret`). The host refuses matching content in Git publications, brokered egress requests and host model calls, and withholds it from session events before they are stored. `GET /v1/data-policy`, `sentra-agent data policy|access` and a panel on the Governance page show the rules and the decisions. It matches text, not meaning: encoded or reworded content and CONNECT tunnels are not covered. With a policy file that is unreadable or invalid, brokered egress and host model calls are now refused and session events are held too, not only apply and publish. See "Data sensitivity" in the runtime reference.
- **Git: a command line, agent review comments, commit statuses and publish on apply (#797).** `sentra-agent git changesets|publish|retry` (and `client.git`) starts a publication and prints the diff. With `review_comments` on a remote, an agent can propose a pull request review (`ctx.git.proposeReview`, or `POST /v1/git/review` on the broker); the operator reads it as a `git-review` approval and only then is it posted, always as a comment. With `status_context`, each pushed commit gets a successful commit status. With `publish_on_apply`, applying a changeset a person approved raises the `git-publish` approval by itself, which only the operator can approve. All remote settings are off by default. GitHub's API only; tested against a local bare repository, a stand-in FluxVM and a stand-in GitHub API, not against real ones. Docs in `docs/agents/developer/integrations.md`.
- **Network drops in the session journal (#799, first part; off by default).** With `ZYVOR_AGENT_NET_WATCH_SECS` set, the runtime reads FluxVM's drop counters for confined sessions on that interval and before a sandbox is hibernated or deleted, and journals `net.drop` rows (destination, port, protocol, reason, packets) and `net.coverage` rows (started, failed, stopped). The session page puts them on the timeline as host-observed. It only records. Tested against a stub FluxVM only, not on a Linux host with eBPF.
- **Cost per passed case, earlier golden cases and waiting for the gate in CI (#802).** Trends, release scores and `eval trends` show what a run spent for each case that passed, and a gate can limit its rise (`max_cost_per_pass_increase`, off by default). The cases replaced by the last 20 changes to an eval set are kept: **Earlier cases** in the console, `eval history` / `eval restore`, `GET /v1/evals/{id}/revisions`. `sentra-agent deploy --wait-release`, `release --wait --version` and a new `sdk/agent-runtime/release-action` fail a pipeline when the version is not let through, and `eval run --junit` writes a JUnit report. `deploy` now says a version is being scored instead of "Deployed" when the runtime answers 202. Tested against stand-ins, not a real cell, model or CI service.
- **Tool-call events and rules for Claude Code sessions (`tool_hooks`, off by default).** With `tool_hooks` in a `claude` agent's manifest, hooks in the guest report each tool call before it runs, the timeline shows it (`host.cli_tool`), and `deny` / `require_approval` rules (same conditions and approval as the MCP gateway) apply. **The hooks run in the guest and are not a security boundary.** Tested with the hook script and a stand-in CLI, not with a real Claude Code. See `docs/merion/design/cli-tool-hooks.md`.

- **Tool rules on arguments and history, and `require_approval`.** A rule on a registered MCP server can carry `when` conditions on the call's arguments (`{"arg": "/amount", "op": "gt", "value": 500}`), on what the session has already called, or on its taint, and can hold the call for a person (approval kind `tool`). A condition that cannot be evaluated refuses the call. Arguments are shown only on the pending approval, never journaled. Rules without `when` behave as before. The rules are enforced by the gateway only; what must hold on every route belongs in egress rules. Unit and stub-server tests only; not run against a real MCP server. See `docs/merion/design/mcp-gateway.md`.
- **Project members, preferred models, branch strategy and a tool limit (#796).** Members can be added, re-roled and removed in the console's project form, with `sentra-agent project member` and `client.projects`, or with `PUT`/`DELETE /v1/projects/{id}/members/{user}`. A project also keeps `preferred_models` and `branch_strategy`, told to its sessions, and `allowed_tools`, which the tool gateway enforces for its sessions and for the children and forks they hand work to (`PATCH /v1/projects/{id}`, `sentra-agent project settings`). The limit covers the tool gateway only, not an agent's own egress allowlist. No limit is set on existing projects. Tested against a stand-in FluxVM, not a real cell.
- **Golden sets: gate settings, live regressions, trends and datasets (#802).** The console and `sentra-agent eval gate` set a set's gate. A complete run of the live version that regresses now raises an alert (`agent.live_regressed`), and with the gate's new `rollback` setting puts back the version it replaced, unless an admin made it live by hand. **Trends** and `eval trends` show pass rate and cost per case by version. Cases can be edited in place (`PATCH /v1/evals/{id}` with `cases` and `revision`) and moved with `eval export`, `import` and `cases`. Tested against a stand-in FluxVM with scripted answers, not a real cell or model.
- **Publish to Git from the console (#797).** A session's page (Merion view) lists its applied changesets and lets an admin ask to publish one to a configured remote, shows the diff on the pending `git-publish` approval, links the draft pull request and retries a failed publication. New runtime route `GET /v1/sessions/{id}/changesets` (operator) names the remotes without their URL or token variable; the console gateway forwards it and the publish route to admins. No CLI command yet. Tested against stand-ins, not a real Git host or cell.
- **Follow-up on pull requests Sentra opened (#797).** With a `follow_up` block on a Git remote, failed checks and comments from the repository's owner, members and collaborators start a session that is tainted by that untrusted text, holds its writes and is never auto-approved. An approved and applied fix raises a `git-publish` approval; approving it adds one commit to the same `sentra/` branch. Never a forced rewrite, never a protected, default or base branch, and at most `max_attempts` sessions per pull request. Off by default. GitHub's API only; tested against a local bare repository, a stand-in FluxVM and a stand-in GitHub API, not against real ones. Docs in `docs/agents/developer/integrations.md`.
- **Signed skills (#798, first part).** With `ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS` set, a skill without a valid Ed25519 signature from a listed key is refused at publish, deploy and session start; `agent-runtime/scripts/sign-skill.py` signs a skill folder. Off by default. Library import is refused while it is on, and there is no `sentractl` or console support for signing yet.
- **Data sensitivity rules for changesets and Git publishing (#800, first part).** `ZYVOR_AGENT_DATA_POLICY_FILE` labels guest paths; the host refuses to apply a changeset that touches a protected path, or to read, commit and push a protected file, and journals each decision as `data.access`. Evidence packs gain a `data_access` section. Off unless the file is set. It does not see reads or writes made inside a cell, or data leaving by egress, model, tool or chat routes; see [Data sensitivity](docs/agents/operator/runtime-reference.md#data-sensitivity). No console page or CLI command yet. Tested against a stand-in FluxVM and a local bare repository, not a real cell.
- **Team runs: a project's agents on one goal (#795, first part).** `POST /v1/projects/{id}/team-runs` (operator) runs up to 8 steps in order, each a session of a project agent in its own cell with its own policy and approvals. The host hands a step's result to the next one as information, and carries `tainted_by` along. A step can require approval of the exact input before it starts, and `.../timeline` gives the journal of the run and its sessions. Docs `docs/agents/developer/project-context.md`. No console page or CLI command, no parallel steps, and CLI harness agents hand on no text result. Tested against a stand-in FluxVM with scripted answers, not a real cell or model.
- **Held agent versions are visible in the console and the CLI (#802).** An agent's Versions list shows the latest gated release with its scores, says why a promote was refused and lets an admin override it. `sentra-agent release <agent>` and `client.agents.release(name)` read the same record. The console gateway forwards `GET /api/agent/agents/{name}/release` to admins.
- **Golden sets hold back a regressing agent version (#802, first part).** An eval set can carry a `gate` (`max_drop` pass-rate points, optional `max_cost_increase` percent). A deploy of a new version of that agent is then stored but not made live (202) until it has been scored against the live version; it goes live if it passes and is held otherwise (audit entry `agent.release_held`, approval webhook and chat notice). Promote and canary refuse a held version unless `override_gate` / `skip_eval_gate` is set. `GET /v1/agents/{name}/release` shows the scores. Off until a set has a gate. Runtime API only: no console page or CLI command, and it was tested against a stand-in FluxVM with scripted answers, not a real cell or model.
- **Publish an applied changeset to Git (#797, first part).** `POST /v1/sessions/{id}/changesets/{cs}/publish` (operator) commits the changed files on the host and opens a `git-publish` approval showing the diff; only approving it pushes a new `sentra/` branch and opens a draft pull request. Remotes, their tokens and the agents allowed to use them come from `ZYVOR_AGENT_GIT_REMOTES_FILE`; the sandbox is given neither. Docs in `docs/agents/developer/integrations.md`. No console button or CLI command to start a publication, no review comments, status checks, worktrees or rebase yet; tested against a local bare repository, a stand-in FluxVM and a stand-in GitHub API, not against real ones.
- **Project rules and memory: console, command line and CLI agents (#796).** The Projects page shows a project's waiting proposals, rules and notes to an admin, who can approve, reject, edit and delete (gateway routes `/api/agent/projects/{id}/context`, `/notes`, `/proposals/{id}/approve|reject`, admin only; decisions made there are journaled as `operator`). `sentra-agent project` and `client.projects` do the same against the runtime with an operator or user token. Claude Code, Codex, OpenCode and Gemini sessions can now propose notes, by writing `PROJECT_NOTES.jsonl`; approval is still required. A follow-up turn of a CLI agent keeps the project's rules and notes in `PROMPT.md`. Tested with stand-in CLIs, runtime and API, not with real coding CLIs or a real cell.
- **Project rules and memory in the agent runtime (#796, first part).** A project now has `members` (with an `approver` role), operator-set rules and a store of notes with revisions. Every session of a project's agents is given them at startup (`ctx.project`, and `PROMPT.md` for CLI harness agents), if the session has no user or its user belongs to the project. A session can propose a note (`ctx.project.propose`); it stays pending until the owner, an approver or the operator approves it, and access is rechecked at the proposal and at the approval. Approved notes are delivered as information, never as rules. New routes `/v1/projects/{id}/context`, `/notes`, `/proposals/{id}/approve|reject`, and `GET /v1/project/notes/{key}` on the broker for a session to read a note of its own project. Docs `docs/agents/developer/project-context.md`. Existing projects behave as before until rules or notes are added. It was tested against a stand-in FluxVM, not on a real cell.
- **Codex sessions can edit files in their own cell.** `codex exec` is read-only by default, so a Codex harness session could neither edit files nor write `PROJECT_NOTES.jsonl`. In a cell the harness now runs it with `--sandbox workspace-write`: writes are limited to the workspace, `/tmp` and `$TMPDIR`, with no network for Codex's commands and no extra roots. Nothing changes for other runtimes, or when the harness is run outside a cell. The harness also replaces `PROMPT.md` on a later turn instead of writing through a link left there.

### Changed

- **The console is dark by default.** A first visit with no saved choice now opens in the dark theme (it used to follow the operating system). The top-bar switcher cycles **Dark, Light, System**; System follows `prefers-color-scheme`, and a saved choice always wins. Only an explicit choice is saved. `/theme-init.js` still sets the theme before first paint (no inline script, so the CSP is unchanged). Docs `docs/web-ui.md` and `docs/ux.md` updated; vitest covers the preference rules and runs the real init script against fake browser globals.

### Fixed

- **OpenCode CLI agents start, and Codex CLI agents go through the egress broker.** The harness wrote an OpenCode 2 `opencode.json`, which OpenCode 1.x refuses to start with; it now writes the 1.x `provider` and `permission` keys (still allow-all), points Google at `/v1beta` and sets `GOOGLE_GENERATIVE_AI_API_KEY` to the placeholder. Codex ignores `OPENAI_BASE_URL` and called api.openai.com directly, also with a model socket; it now gets a provider on the command line that points at the loopback shim, so a socket or Fabric endpoint used with Codex has to serve the Responses API.
- **Claude Code CLI agents start, and their approval requests are detected.** The harness ran `claude -p --output-format stream-json` without `--verbose`, which Claude Code rejects, so the session failed at once. It also looked for `ZYVOR_APPROVAL` at the start of a raw output line, where stream-json puts the model's text inside a JSON event. It now reads the text of the main agent's `assistant` events only; the marker in tool results, file contents or subagent messages is ignored.
- **Docs site: `domutils` is on 4.1.2.** Older releases have two high-severity advisories (GHSA-67qx-9g9r-35qr, GHSA-42h4-gpjh-8xhf) fixed only from 4.1.0, which no longer exports the node type guards that `cheerio-select` and `css-select` still call. `website/compat/domutils` re-exports 4.x together with those guards from `domhandler`, and every consumer in the site's tree uses it. Build time only; the search index is byte-for-byte the same as before. Remove it once cheerio moves to `domutils` 4.
- **Pale status chips and banners no longer glow on the dark theme.** The OK, warning and error tints (`bg-emerald-50`, `bg-red-50`, `bg-amber-50` with their borders and dark-green, red and amber text) stayed light on the black canvas, for example the audit insights, the Event Stream error, Migration Readiness, the CPU topology cells and the Offline pill. In dark they are now translucent washes of the hue with light text; toasts stay opaque. The dashboard headline gradient is lighter in dark. The VM Schedules page no longer scrolls sideways on a phone when schedules exist.

### Added

- **Cloud page in the console** (Infrastructure → Cloud, `/app/cloud`). Shows provider, region, zone, instance type and id, spot, KVM and nested virtualization, time sync, the default route's MTU and whether the metadata guard rule is loaded, with the preflight verdicts and their remediation, one card per federated host when peers exist, and honest states for "not a cloud host", "metadata unreachable" and "KVM missing". Backed by `GET /api/cloud` and `GET /api/cloud/hosts` in sentrad (read role, cached 30 s). The detection code moved from `sentractl` into the new `sentra-cloud-check` crate so the CLI and the console share it; `sentractl cloud check` output is unchanged. Read-only: no cloud API and no credentials, only the metadata request the check already makes. Unit-tested against the cloud fixtures, router-tested, vitest and a Puppeteer smoke (`web/cloud-smoke.mjs`: 1440/390/320 px, light and dark, axe contrast, keyboard). Not run on a real cloud instance; the page was checked against the mock API. Also fixes the console top bar being 12 px wider than a 320 px window.

## 0.7.0 - 2026-12-19

### Changed

- **Fabric is now Sentra throughout.** The docs, SDK, scripts, workflows, web console and Rust code use the Sentra name. The old names keep working: `fabric-agent` is an alias of `sentra-agent`, `FABRIC_*` environment variables are read when the matching `SENTRA_*` one is unset, `FABRIC_AGENT_URL`/`FABRIC_AGENT_TOKEN` still work in the SDK, and the Python and TypeScript `Fabric` client classes remain as aliases. Wire and storage names are unchanged on purpose (`fabric.zyvor.dev/*` labels, the `fabric` credential kind, `x-fabric-*` headers, the JWT audience `fabric-inference`, the SCIM URN, and the Helm and Kubernetes `fabricd*` names), so nothing stored or sent by existing clients needs migrating.
- **`setup.sh` now requires Rust 1.100**, the version the Dockerfile and the lab host build with (it accepted 1.80 before).

### Added

- **End-user documentation for the agent platform** under `docs/agents/`: a guide index by role, an operator install guide and generated environment-variable reference, developer guides (first agent, triggers, tokens and roles, evals and the CI gate, integrations), a generated HTTP API reference, approver and auditor guides, and a console tour. Each guide says what was run to check it and what was not.

- **`sentra-userland.sh install` keeps the FluxVM address on re-install.** Found by trying an upgrade: running `install` again without `SENTRA_FLUXVM_URL` reset the gateway's `fluxvm_url` in `fabricd.toml` to the dead default while `runtime.env` still held the real address, so the two halves disagreed. `install` now keeps the address already in `runtime.env`, and a new `SENTRA_FLUXVM_URL` replaces it in both files (it used to keep the first one in `runtime.env`). Checked in a scratch home: fresh, with a setting, re-install without it, and with a different one. Upgrade and rollback were tried between two real builds (agent, webhook, eval set, token and audit chain all kept).
- **`sentra-userland.sh` settings for FluxVM, the egress broker and the proxy.** Found by installing from a fresh clone: with the old script a first session failed with `error sending request for url (http://127.0.0.1:1/...)`, a second runtime on the same host died with "Address already in use" while `start` still printed `running`, and a sandbox could not reach a loopback-only egress broker. `install` now reads `SENTRA_FLUXVM_URL` and `SENTRA_FLUXVM_TOKEN_FILE`; `start` reads `SENTRA_EGRESS_HOST`, `SENTRA_EGRESS_ADVERTISE_HOST` and `SENTRA_PROXY_LISTEN`. Defaults are unchanged (dead FluxVM address, everything on loopback). `start` now waits three seconds, then exits 1 and names the log when a service did not stay up. Checked on the lab host in a separate home: install, a refused start without the proxy setting, a start with the settings, and a session whose sandbox reached the broker (no `sandbox.broker_unreachable` event). Not checked: `SENTRA_FLUXVM_TOKEN_FILE` against a FluxVM that requires a token.
- **Console pages for alerts, A2A remotes and email triggers.** Three admin pages, linked from the Registry: **Agent alerts** (`/app/agents/alerts`: the rules as a table with add, edit and remove staged locally and saved as one `PUT /api/agent/alert-rules`, the runtime's refusal text shown as is, the recent alerts, and a notice when `spend_data` is `calls_only` because cost rules are skipped without a prices file), **A2A remotes** (`/app/agents/remotes`: list, register, edit and delete with a confirm; the page says no credentials are stored or sent, the remote's host must also be on each agent's egress allowlist, and calls are made by agents, so there is no call button) and **Email triggers** (`/app/agents/email`: lists only `kind: "email"` webhooks and says how many others it hides, creates one with an agent and a required sender list, deletes one; the signing secret is shown once in a marked box with a copy button and kept only in page state, never in storage). The gateway gains three admin-only routes for this, exactly `GET /webhooks`, `POST /webhooks` and `DELETE /webhooks/{uuid}`; the public ingress `/v1/hooks/{id}` is still not reachable through the console. Unit-tested: the rule, remote and sender checks and conversions (vitest), and the gateway routing including refusals of `POST /hooks/x`, `GET /webhooks/{id}` and `PUT /webhooks`. Seen in the mock console at 1280 and 390 pixels wide in light and dark. Also used in Chrome on the lab host on 2026-12-18, signed in as admin, through the real gateway: an email trigger was created (201, secret shown once and gone after dismissing) and deleted (204), an alert rule was saved (the runtime held it as entered) and removed, a loopback A2A remote was registered and deleted, and out-of-range or non-loopback entries were refused by the page; no console errors. Not tested: a non-admin user, phone width on the live host, and no alert, webhook post or email was delivered to a real chat or relay.

- **Latency and spend alerts.** An admin defines up to 20 rules with `PUT /v1/alert-rules` (`GET` reads them; `GET /v1/alerts` lists the last 100 alerts) and a loop checks them every minute. `latency` fires when the p95 of an agent's session startup time over its last N sessions in the last M minutes is above a threshold, never with fewer than `min_samples` (default 10) measured. `spend_daily` fires when an agent's model spend since 00:00 UTC reaches an amount; `spend_spike` when today is at least K times the average of the 7 days before and above a floor. A rule names one agent or applies to all. **Spend is only as real as the price table:** the runtime records tokens and call counts but no price, so cost comes from `ZYVOR_AGENT_MODEL_PRICES_FILE` (the same figure the model budgets use) and calls without a price or reported tokens are left out, not counted as free. Without a prices file `cost` rules are skipped and `GET /v1/alerts` reports `spend_data: calls_only`; a rule with `measure: "calls"` counts performed model calls instead. Each rule fires once per agent per window (latency slot or UTC day), re-arms when the condition clears or the window rolls, and a restart does not repeat it. An alert is journaled (`alert.fired`), sent to the approval webhook as signed event `alert.fired` and posted as one plain line to Slack, Teams and Telegram; it holds rule, agent, numbers and window only, no prompt or output. Through the gateway both routes are admin only. Unit-tested (p95, thresholds, minimum samples, boundaries, re-arming, fire-once, validation, payload); not sent to a real webhook or chat, and not seen on real traffic. No console page yet.

- **A2A client.** An admin registers an external A2A agent with `PUT /v1/a2a-remotes/{name} {url, timeout_seconds?}` (the remote's JSON-RPC endpoint: `https`, or `http` to a loopback address; no credential field; `GET`/`DELETE` and a list at `/v1/a2a-remotes`; through the gateway all admin only). A session then calls it on the broker port with `POST /v1/a2a-remote/{name}` and its usual session headers, body `{"message": "<text>", "context_id"?}` (sends `message/send`) or `{"task_id": "<id>"}` (sends `tasks/get`); the answer is `{remote, status, text, result, error}`. The call goes through the egress broker like `/v1/egress` and `/v1/mcp/{server}`: the remote's host must be on the agent's allowlist (or approved), and DLP, guard, guardrails, taint, the tool-call budget, the loop breaker and shadow-run write refusal all apply. Redirects are never followed, private and loopback targets need `allow_private_networks`, the reply is capped at 1 MiB, a call has its own time limit (default 120 s, approval waits included), and nothing from the session or the vault is sent to the remote. Each call is journaled as `a2a.call` with the remote, host, method, HTTP status and byte sizes, never the message or the reply. Unit-tested against an in-process A2A server; no real external A2A agent has been called, there is no card fetch, streaming or push, and the console has no page for it yet.
- **Personal-data check on model inputs.** `guardrails.input_pii: "off|flag|redact|block"` (default `off`, so existing agents are unchanged) scans what an agent sends to a model: the string values of the JSON body of its chat call to its `model_socket`, and the extracted text a use-case model step sends. It finds emails, US social security numbers, payment cards, phone numbers and the credential shapes the response check knows (`[redacted:secret]`). `flag` journals `guardrail.flag` and sends the request unchanged; `redact` replaces each match with `[redacted:<kind>]` before the request leaves (`guardrail.redact`; the response cache, chain failover and, for the use-case step, the approval and journal hashes all see the redacted body); `block` refuses the call with 403 and sends nothing (`guardrail.block`). The journal holds kinds and counts only (for example `{"email": 1, "card": 2}`), never a matched value or any prompt text. The detectors are stricter than the response ones to keep false positives down: cards need a known issuer prefix and length plus a valid Luhn sum, SSNs follow the issuing rules, phones need a `+` prefix or a US shape with a valid area code, `git@host` is not an email, and a match glued to letters, digits, `-`, `_` or `/` (UUIDs, ticket numbers, paths) or inside a dotted number (versions, IP addresses) is ignored. An unknown mode is refused at deploy with 400. It is a heuristic: unformatted or unusual data (a card with odd spacing, a name, an address) is not caught, and a ticket number shaped exactly like a US phone number is. Image and `data:` strings are skipped. Unit-tested (detectors, both call paths, deploy validation). Also run on the lab host on 2026-12-18 through the egress broker with a real session and the Anthropic credential: `block` refused an email, a card, an SSN and a phone number (one nested in a content array) with 403 and sent nothing; `redact` sent only placeholders (the model echoed `[redacted:email]` and `[redacted:card]`) and passed clean text unchanged; the journal held kinds and counts only and none of the test values. Not run live: the use-case model step, `flag` mode, streaming, or any model but Haiku 5.5. The release review and the deployment summary show the new field; there is no editor for it in the console yet.

- **Canary rollout.** An admin can send a share (1 to 50%) of an agent's new sessions to a version other than the live one with `POST /v1/agents/{name}/canary {version, percent}`; `GET` shows it with how each version has done since it began, and `DELETE` ends it. Each new session picks the candidate at random, keeps its version for life, and starts cold (the warm pool stays on the live version). A pinned version, a shadow run and a request that names a digest never take part. Starting one needs the same eval gate as a promote unless `skip_eval_gate` is set (journaled). It stops itself, with the live version serving everyone again, if 3 of its runs fail or its thumbs-down rate is 20 points above the live version's over at least 10 rated runs; the stop is journaled (`agent.canary_aborted`) and announced to the approval webhook (event `agent.canary`) and chat. Making the candidate live ends the canary as promoted. The Registry's version list has **Start canary**, a status banner and **End canary**, and the version rows no longer overflow a narrow card. Unit-tested; the stop rule and the random split are not yet seen on real traffic.
- **Email trigger.** An email can start an agent run. Sentra runs no SMTP server: a mail provider or relay (Postmark, SendGrid inbound parse, a Mailgun route, a script on a mail host) POSTs one normalized message `{message_id, from, to, subject, text, received_at}` to `POST /v1/hooks/{id}` of a webhook created with `kind: "email"` and `senders` (addresses or `@domain`, at least one), signed with the webhook's HMAC like any hook. Mail from a sender not on the list is answered 200 (so the relay does not retry) and starts nothing; a redelivered `message_id` answers 200 with the first run's session and starts no second run; the webhook's bounds apply (429 once spent); a subject over 200 characters is 400, text over 64 KiB or a body over 128 KiB is 413. The run's input is the webhook's static input plus `email: {untrusted: true, from, subject, text, message_id}`, with control and bidirectional-override characters stripped, and the session starts tainted (`email:<domain>`), so the egress rules that follow reading untrusted content apply to it from the first step (the taint is set when the session is admitted). Only the parsed address counts as the sender (never the display name), and the journal (`mail.started`, `mail.ignored`, `mail.duplicate`, `mail.rejected`) holds the sender address, the message id and the outcome, never the subject or body. Sentra only sees what the relay sends: the relay must verify SPF/DKIM/DMARC before it posts. Unit-tested against the handler (signature, allowlist, duplicates, limits, control characters, bounds, input shape); also run on the lab host on 2026-12-18 with signed posts to the real ingress (an allowed sender answered 202 and the session already carried `email:<domain>` while still `creating`; a redelivery answered 200 as a duplicate; another sender 200 ignored; a bad signature 401; the journal held `mail.started`, `mail.duplicate` and `mail.ignored`). Not tried with a real mail provider. Duplicates are found among the sessions the runtime still holds. The console's Email triggers page lists, creates and deletes these webhooks.

- **GitHub webhooks.** `POST /v1/hooks/{id}` now accepts GitHub's own signature (`x-hub-signature-256`, HMAC-SHA256 under the webhook's secret) as well as `x-zyvor-signature`, so a repository can point its webhook straight at it. A webhook can be limited to named events with `events` on `POST /v1/webhooks` (for example `["pull_request", "issues"]`): other events, and GitHub's `ping`, are answered 200 without starting a run or counting against the bounds. A run's input gets `github: {event, delivery}` next to `body`, and a redelivery with the same delivery id does not start a second run. Unit-tested with GitHub's documented signature example; not tried against github.com, and the runtime's `/v1/hooks` route must be reachable from GitHub (it is loopback-only on the lab host).

- **Approval reminders.** Set `ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS` (60 to 604800) and each approval still pending after that long is announced once more: a signed `approval.reminder` event to the approval webhook (the first notice's body, marked `reminder` with the minutes waited) and one plain line to Slack, Teams and Telegram. Journaled as `approval.reminder`. Off unless set. It only reminds: it never decides, reassigns or cancels, and each approval's own timeout still applies. Reminded approvals are tracked in memory, so a restart can remind a still-pending one a second time. Unit-tested; not sent to a real webhook or chat. Reassigning to a second approver and email are not part of this change.

- **Approval escalation chain.** On top of the reminder, two more stages, both off unless set and each run once per approval. `ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS` (60 to 604800): a still-pending approval is announced to a second approver, as a signed `approval.escalated` event (same scheme and body as the first notice, plus an `escalation` object with the minutes waited, whether a phone signature is required, and the minutes left before auto-deny) to `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK` + `_SECRET`, and/or as a plain line to `ZYVOR_AGENT_ESCALATE_SLACK_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TEAMS_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TELEGRAM_CHAT_ID` (no buttons). It only tells someone else: they decide with the same `POST /v1/approvals/{id}` and their own credentials, and an approval that needs a phone signature still needs it. `ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS` (60 to 604800, must be greater than the escalate delay): a still-pending approval is closed as **denied** (never approved) with `decided_by` `policy:auto-deny`, through the same store transition a person's decision uses, so whichever reaches the store first stands. Only approvals the broker is holding for a running session (egress, send, purchase, model-call holds) are auto-denied; agent-initiated approvals, changesets, approvals of an ended session and approvals that need a phone signature are left alone. Journaled as `approval.escalated` and `approval.auto_denied` (ids and ages, never prompts or bodies). An invalid delay, a missing webhook secret or auto-deny not greater than escalate stops the start. A restart reads the journal so a reminder or escalation already sent is not sent again. Unit-tested against a local store and receiver; not run against a real second approver, chat or a long-running agent.

- **Project budget alerts.** When a project's shared tool-call budget passes 80%, and again when it is used up, the operator is told once per budget window (a daily budget re-arms each day; changing the budget re-arms it). The alert is journaled as `project.budget_alert`, sent to the approval webhook as event `project.budget` (same signature, with project, level, used and limit), and posted as one plain line to Slack, Teams and Telegram when those are set up. Nothing new to configure. Unit-tested; not yet sent to a real webhook or chat. Latency and spend alerts are not part of this change.

- **Version diff and eval trend.** Each version in the Registry's version list now opens to the manifest fields it changed against the version deployed before it, and a line above the list shows the eval pass rate version by version. Console only; it reads data the runtime already returns.
- **Agent bill of materials.** `GET /v1/agents/{name}/versions/{version}/bom` (admin) returns a CycloneDX 1.6 document for one deployed version: the agent as the root component (its deployment digest as the hash), the FluxVM template, each pinned skill with the skill version's own digest (flagged `sentra:unresolved` if the store no longer has it), the model it is wired to (the endpoint's host only, never a path, query or key), the hosts it may reach as services, and the settings that change what it can do (egress mode, DLP, taint, confinement, confidential, guardrails, credential names, owner) as `sentra:` properties. It holds names and hosts only, no credential value and no prompt. MCP servers are set per runtime, not per version, so they are not in it. The Registry's version list has a **Bill of materials** button for admins. Unit-tested; the document has not been run through an external CycloneDX validator.

- **Gate a release on an evaluation.** `fabric-agent eval run <id or name>` starts a saved evaluation, waits for it and checks it against `--min-pass-rate`, `--max-cost` and, with `--baseline latest`, `--max-regressions` (the same policy as the SDK's `evaluateRun`). It exits 0 when the gate passes, 2 when it fails and 1 on an error, prints the failed case names (no prompts or output), supports `--json`, and writes the result to the GitHub job summary. `sdk/agent-runtime/action/action.yml` wraps it as a composite GitHub Action that needs no `npm install`; its inputs reach the script only as environment variables. Tested against a stub runtime, not yet against a real evaluation in a pipeline.

- **Controls map.** `GET /v1/controls` (admin) lists 14 per-agent controls (egress allowlist, per-host rules, approvals, secret scan, taint, response guardrails, run caps, credential broker, sandbox confinement, pinned skills, agent identity, `may_call`, named owner, memory consent) and the emergency stop and audit chain, each mapped to published risks: OWASP Top 10 for Agentic Applications 2026 (ASI01 to ASI10), EU AI Act articles 9, 12, 14 and 15, and the NIST AI RMF functions. Each deployed agent gets a status per control (on, partly on, off, not used), read only from its deployed manifest. The same report is added to the signed evidence pack, so it is signed with it. The report says plainly that it is Sentra's own mapping, not a certification or legal advice. The console shows it on the Governance page, with a per-agent list. ISO/IEC 42001 is not mapped yet.

- **A run started with "Run again" now links back to the run it came from.** `POST /v1/sessions` takes an optional `rerun_of` (a session id). The runtime accepts it only for a run that exists, has finished and belongs to the same agent (400 for an unknown run or another agent's, 409 for one still running), stores it on the new session, shows it in the session view and records it in `session.created`. The gateway checks it is a UUID and that a non-admin owns the run it names. The run page shows "Started again from run …" with a link. It is not a fork: the new run still starts cold and does not inherit memory or files.

### Fixed

- **Showing a toast no longer reloads the page behind it.** The toast context handed out a new object on every render, which re-created each page's load function and re-ran its fetch whenever any toast appeared. After erasing a session record this also raised a false "session not found" error (#838 did not fix that: it only changed the order of the toast and the redirect). Seen on the lab host with Chrome. Not re-checked live yet; there is no unit test, as the web tests here are static renders.

- **Erasing a session record no longer shows a false error.** After "Session record erased" the console also raised "Failed to load sessions: session not found", because the page reloaded the session that was just erased. Found on the lab host with the first live erase; the record itself was erased correctly. Not re-checked live yet.

## 0.6.0 - 2026-12-17

### Added

- **Erase record button on a session page** (administrators). Shown for a run that has ended and whose sandbox is released (after Delete), with a confirmation. It calls the new `POST /api/sessions/{id}/purge`, which sentrad forwards to the runtime for administrators only. Checked against the mock console (button shown only for a released run, dialog opens); not clicked against a live runtime.
- **Purge a session record.** `POST /v1/sessions/{id}/purge` (operator only, never a user token) erases an ended session's record and event log from the runtime. It answers 409 while the session is live or its sandbox is not yet released (`DELETE /v1/sessions/{id}` releases the sandbox and leaves the record, as before), and 404 once it is gone. The audit journal keeps its earlier rows and gains a `session.purged` row (agent, status, end time; no input or output text), written before anything is removed. Approvals, feedback and receipts that name the session are not changed. Unit-tested; not yet run on a host.
- **Key rotation for the agent ES256 identity.** `ZYVOR_AGENT_IDENTITY_KEY_GENERATION` (default 0, which is the existing key) picks the key that signs new tokens, and `ZYVOR_AGENT_IDENTITY_PREVIOUS_GENERATIONS` keeps older generations in `/.well-known/jwks.json` so tokens issued before a rotation keep checking until they expire. A new design page, `docs/merion/design/agent-identity-federation.md`, walks through the rotation and gives AWS, Entra and Google trust-policy examples. The examples have not been run against a real provider, and whether Entra and Google accept ES256 from an external issuer is not confirmed. Unit tests cover rotation; no live federation has run.
- **Agent identity for cloud federation (ES256).** With `ZYVOR_AGENT_IDENTITY_ISSUER=https://your-host` (no trailing slash) and the recording key, `POST /v1/agents/{name}/identity-token` accepts `"alg": "ES256"` and returns a P-256 JWT whose `iss` is that URL, and two public routes, `GET /.well-known/openid-configuration` and `GET /.well-known/jwks.json` (every agent's public key, no secrets), let a cloud's workload-identity federation check it. The default stays EdDSA, which AWS IAM's OIDC providers do not list as a supported algorithm. The routes answer 404 until the issuer and a recording key are set. The runtime must be reachable at the issuer URL over HTTPS for a cloud to fetch the keys; this change does not do that, and no real AWS, Entra or Google federation has been run against it (unit tests check the token against the published key set).
- **Spawn a throwaway agent from a run page** (administrators, on a running run). Asks for the task input, a request budget, a lifetime and optional write limit, and which of the parent's hosts, credentials (none unless ticked) and skills the child keeps, checking each against the parent's own ceilings and saying in sentences what the child can and cannot do before it starts. New admin-only route `POST /api/sessions/{id}/ephemeral`.
- **Import page** (`/app/import`, under Agents, admins only). Preview then confirm for an agent template or a skill library from a public GitHub repository pinned to a full commit. The preview says in plain sentences what the agent would be given (credentials, hosts, private networks, who it may call) or which skills are new, unchanged or in conflict; confirming sends back the preview's digest, so exactly what was reviewed is what is imported. Systems still deploy through the API, since they need agent bundles.
- **Org chart page** (`/app/org`, under Agents). Departments, the reporting lines as a nested tree, and who each agent may call, with problems (a boss or callee that is not deployed, a reporting loop) shown in words next to the agent. Read-only; reporting lines grant no access.
- **Notes page** (`/app/notes`, under Agents). Your own linked notes: list with tag filter and search, a note view with its links and backlinks, create, edit and delete, and a Connections tab listing every link, notes that link to nothing yet, and notes with no links at all. Notes are private to you.
- **Memory history on the Memory page.** Every change to your memory is listed newest first, edits as before and after, each with an undo where one is possible. Removals are shown as final with no text. You can clear the history; memory itself is kept.
- **Second opinion on the Approvals page.** When the review model has given a second opinion on an approval, its card shows the verdict (Looks routine, Unsure or Concern, as a word as well as a colour), the model that gave it and its one-line reason, labelled as advice only. Nothing shows when the feature is off. `GET /api/approvals/{id}/second-opinion` follows the same ownership rule as deciding the approval.
- **Projects page** (`/app/projects`, under Governance). Lists each project with its owner, steward, agents and how much of its shared request budget is used (a word as well as a bar: Within budget, Near the limit from 80%, Reached). An admin can create, edit and delete projects; an agent already in another project is shown as taken. Everyone signed in can read.
- **Projects with an owner and a shared budget.** A project is a named group of deployed agents with an owner, an optional steward (one of them, a label with no extra power) and an optional shared tool-call budget, per day or in total, that every session of every member draws on. Past it, requests are refused with 429 and audited as `egress.project_budget`; each agent's own limit still applies and a refusal by it gives the project its call back. An agent belongs to at most one project, and an ephemeral child is paid for from its parent's project when spawned, so spawning cannot outspend it. `GET|POST /v1/projects` and `GET|PUT|DELETE /v1/projects/{id}` (operator; read-only for signed-in users through the gateway), with web client helpers. Usage survives a restart. Unit-tested, including the egress path; cost-based budgets, members' shared files or memory, and a page are not part of this.
- **Second opinion on approvals.** With `ZYVOR_AGENT_SECOND_OPINION=1` and a judge configured, each new approval is also put to the judge model, which says whether the action looks routine, unsure or a concern, with a reason (`GET /v1/approvals/{id}/second-opinion`; `POST` asks again). It is advice for the person deciding and never approves, denies or delays anything. The reviewer sees only the kind, destination, planned action and agent name (not the agent's prompt, the request body or the preview), shares the judge's daily cap and is journaled as `judge.call`. Choose a judge from a different vendor than your agents' model for it to be independent. Unit-tested against a local fake grader; not run against a real model, and no page shows it yet.
- **Ephemeral agents with a budget.** `POST /v1/sessions/{id}/ephemeral` derives a throwaway agent from a deployed base and runs it as a child session. It can only be narrower than the base: a required tool-call budget (max 500) and lifetime (max 1 hour) within the base's own, hosts and skills inherited or a subset, no credentials unless named. The budget is deducted from the parent's `max_tool_calls` (refused if short, refunded if nothing starts), the child keeps no memory, home volume, card or `may_call`, a parent has at most 5 live children, and children cannot spawn children. The `eph-` name prefix is reserved for them; a reaper retires them when idle and deletes their files after 7 days. Operator only (user tokens are refused). Unit-tested, including the refusals, the refund and the reaper; the success path (a child session actually starting on FluxVM) has not been run.
- **Approvals in Telegram and WhatsApp.** A new approval is also sent to a Telegram chat or a WhatsApp number, with Allow and Deny buttons when the channel's webhook secret and user map are set and the approval doesn't need a phone signature, and a link otherwise. Clicks arrive at `POST /v1/chatops/telegram/webhook` (checked by Telegram's secret token) and `POST /v1/chatops/whatsapp/webhook` (checked by Meta's HMAC; `GET` for the handshake), are mapped to the session's owner and decided through the same `decide_approval` as Slack, so a required signature still applies. They only approve; neither chat can start or steer an agent. Send errors no longer carry the URL (Telegram's holds the bot token). Unit-tested; not run against the real services. See `docs/merion/design/chatops-approvals.md`.
- **History and undo for personal memory.** Every change to a user's memory (add, agent proposal, edit, accept, pin, expiry, settings) is recorded in `memory/history/` in the state directory, last 200 per user, and `GET /v1/memory/history` lists them. `POST /v1/memory/history/{seq}/undo` reverses one if the entry is still as that change left it. It holds an edited entry's old and new text and nothing of an entry that is gone: deleting, rejecting, expiry and forgetting erase what its history entries held on the spot, removals are final, forgetting everything deletes the history, and `DELETE /v1/memory/history` clears it alone. It is deliberately not a git repository: git would keep deleted text. Per-user through the gateway (`/api/agent/memory/history…`) and user tokens, with helpers in the web client. Covered by unit tests, including that deleted text is gone from the file on disk; no page shows it yet.
- **Skill sets, skill libraries and a drift report.** A skill set is a named list of skills (`PUT /v1/skill-sets/{name}`); an agent that names it in `skill_sets` gets its skills pinned at deploy, so a deployed agent never changes underneath anyone. `GET /v1/skill-sets/{name}/drift` lists the agents running an older skill than the set now gives. `POST /v1/skill-libraries/import` publishes every `SKILL.md` folder of a public GitHub repo at a full commit hash (same switch, limits and preview-then-`confirm` digest as templates; executable bits are kept and shown in the preview) and refuses the whole import if a skill would replace a different one of the same name; `prefix` avoids that. Admin only for changes and imports; reads for anyone signed in; also `/api/skill-sets…` and `/api/skill-libraries…` and helpers in the web client. Builds on the template fetch in the previous change. Covered by unit tests and handler tests against a local archive server and a real skill store; no library has been imported from a real repository, nothing is re-injected into running agents by design, and there is no page or CLI command yet.
- **Create an agent from a template in a public GitHub repository.** With `ZYVOR_AGENT_TEMPLATE_FETCH=1`, `POST /v1/templates/deploy` takes `owner/repo` and a full 40-character commit hash (a branch, tag or short hash is refused), downloads that commit's archive from the fixed host without redirects or credentials, checks it is that commit, and reads `sentra-agent.json` (manifest, bundle, optional extra files for a coding-agent runtime). The first call only previews what the manifest grants (credentials, egress hosts, runtime) with a `digest`; deploying repeats the digest as `confirm`, so nothing a repo or an override changed is stored unseen. Admin only; also `/api/templates/deploy` and `deployTemplate()` in the web client. Builds on #806 and the systems deploy. Covered by unit tests, a handler test against a local archive server, and a HEAD check of the real archive URL form; no template has been deployed from a real repository, and there is no page or CLI command yet.
- **Personal knowledge graph.** Each user can keep notes that link to each other with `[[Title]]` (`/v1/knowledge/*`, and `/api/agent/knowledge/*` through the gateway): list, read (with outgoing links and backlinks), write, delete, search, and a graph view of the whole set (with dangling links and orphan notes) or a neighbourhood to depth 3. The graph is derived from the notes, so deleting a note really removes it; nothing is extracted by a model or injected into an agent's prompt, and an agent reaching the notes is left for a later decision. Per user, bounded (1000 notes, 20,000 characters each, 500 graph nodes), with web client helpers. Unit-tested; no page yet.
- **Deploy a system from one file.** `POST /v1/systems/deploy` takes several agents, their schedules and a `permissions` preset (`manual`, `full-mesh`, `hierarchy`, `isolated`) that sets every agent's `may_call`, with an optional default department. Every agent is checked the way a single deploy is, plus names, reporting lines (no loops) and schedules, before the first one is stored, so a bad manifest changes nothing; `dry_run` returns the plan. A repeat deploy stores the same versions and reuses the schedules it made. Admin only; also `POST /api/systems/deploy` and `deploySystem()` in the web client. Builds on the org fields in #806. Covered by unit tests and a handler test against a real store; not run against FluxVM sandboxes, and there is no CLI command or page yet.
- **Org structure for agents.** A manifest can name a `department`, a `role` and who the agent `reports_to`, and `GET /v1/org` (also `/api/org`, readable by anyone signed in) lays them out with the allowed calls and what is wrong in them. `may_call` limits which agents an agent can start a task on over A2A: the receiving side checks the caller's signed identity (the broker sends it on calls to the runtime's own A2A address, so an agent cannot leave it off), refuses an unlisted target, and refuses a forged or expired identity. Absent keeps today's behaviour. Covered by unit tests; not yet run between two agents inside FluxVM sandboxes, and the web app has the types and a `getOrg()` helper but no org page yet.
- **OpenCode as a harness runtime.** `manifest.runtime: "opencode"` (Deploy form, `fabric-agent --runtime opencode`) runs `opencode run` in the session next to `claude`, `codex` and `gemini`, so an agent can use Ollama, OpenRouter or any OpenAI-compatible endpoint. The adapter writes an `opencode.json` that sends every provider through the loopback shim (the host broker still injects the key) and allows tool use. Covered by tests against a fake CLI; not run against a real `opencode` yet, and the config schema follows the current opencode.ai docs.
- **Fork a running session (draft, off by default).** With `ZYVOR_AGENT_FORK=1`, an operator can `POST /v1/sessions/{id}/fork` on an idle session to branch it into a FluxVM fork of its cell. The child is a new session (`forked_from: {session_id, seq}`, events `session.forked` and `session.fork_created`) with its own id and capability token, re-keyed in the guest through the worker's new `/rekey`; it keeps the parent's user, taint, write and tool-call counts. A cell that cannot be forked (not on FluxVM's flux-vm backend, QEMU or Firecracker engine, a home volume, GPU, browser, pending approval) is refused with 409, never rerun. Run on a lab host: with FluxVM's Firecracker engine FluxVM refuses the fork (it needs the in-tree KVM engine) and no child is left; with `fluxvm_engine = "kvm"` an idle 2 GiB session forked in 35 s into a running child with its own session id and sandbox, re-keyed through the worker. Egress attribution (a denied and an allowed request are each audited under the child's own id) and steering (child-only and parent-only) were verified there too. A forked VM wakes up holding its parent's capability, so with the fork flag the broker also binds each capability to its sandbox's address (`ZYVOR_AGENT_EGRESS_BIND_SOURCE=1`, always on with `ZYVOR_AGENT_FORK=1`): a request from any other address is refused with 403 and audited as `egress.source_mismatch`. With a background timer fetching every 150 ms through the fork, 23 early requests from the child's VM using the parent's capability were refused and audited under the parent, and the child's own requests went through once it was re-keyed. Harness agents (409) are not covered.
- **Hibernate prerequisites documented.** The Agent Runtime README now lists what a FluxVM host needs for hibernate and resume: a `flux-vm` template, a root-owned snapshot directory outside `/home`, a writable golden image, and a FluxVM with the snapshot timeout fix.
- **Run webhook events checked on a lab host.** `run.started`, `run.finished`, `run.hibernated`, `run.resumed`, `run.approval_decided` and `goal.status_changed` were observed end to end there; `goal.step_changed` is unit-tested only.
- **Run webhooks send `goal.status_changed` and `goal.step_changed`.** A goal that opens, blocks, finishes or is cancelled, and each plan step that changes status, now posts a signed event with ids and status only, never titles or details.
- **Run webhooks send `run.hibernated`, `run.resumed` and `run.approval_decided`.** A run that goes to sleep or wakes, and an approval that is approved, denied or expires, now post a signed event with ids and outcome only, never the prompt, subject or comment. Same signature, header and spool as the other run events.
- **AG-UI shows tool calls.** An MCP `tools/call` the host relays (or refuses) for an agent now streams as `TOOL_CALL_START`, `TOOL_CALL_END` and `TOOL_CALL_RESULT` on `/v1/agui`, with the tool's name and outcome and never its arguments or output. The runtime writes a `host.tool_call` session event for it; a sandbox can no longer write events under `host.`.
- **Run webhooks send `run.started`.** The run webhook now also posts one signed `run.started` event when a session goes from creating to running (not on a resume from hibernation), with the same fields minus status and finish time.

### Fixed

- **Deleting a session whose sandbox is already gone no longer fails with 502.** This FluxVM answers `400 VM not found` (not 404) for a sandbox id it no longer has, and the runtime only accepted 404, so `DELETE /v1/sessions/{id}` on a finished session returned 502 "FluxVM delete failed: 400". A 400 whose error is exactly `VM not found` now counts as already deleted; any other 400 or server error still fails.
- **A paused agent now shows as waiting.** A coding-agent session that stopped to ask a person (the approval line) kept the status `running`, so the console could not tell it from one at work. The session now carries `waiting: true` from the guest's `session.waiting` until its `session.running` or end, and the Runs and Sessions pages show `waiting`. `status` itself is unchanged, so steering, expiry and cancel behave as before.
- **Judge no longer fails when its model reasons before answering.** The grader asked for at most 200 tokens, which a model that reasons first can spend almost entirely on that reasoning: in a real run a 60-token grade billed 192 tokens, and a harmless approval got no second opinion ("no JSON object in judge answer"). The cap is now 1024. A reply that is cut off before its grade now says so, and a failed `judge.call` in the audit trail records why (bounded, never the rubric, the answer or the key). Found by running the judge against the real model.
- **CI: the Agent Runtime workflow is green again.** Clippy rejected the source-address cache's type in `egress.rs` (`type_complexity`); it is now a `SourceCache` alias. The "Real agent sessions" job failed at the MCP step because the FluxVM stand-in (`tests/sandbox_stub.py`) had no `POST /v1/snapshots/delete` route (added with #775) and answered unknown routes without reading the request body, so the unread body was parsed as the next request on the same connection (`501 Unsupported method`). The stub now handles the route and drains bodies.
- **Forking a session that is not running is a 409, not a 502.** `POST /v1/sessions/{id}/fork` asked the guest for its status before it checked that the session was running, so a failed or finished session (whose sandbox was already released) came back as `502 VM not found`. It now checks the session state first and answers `409 only a running session can be forked`, without calling FluxVM.
- **`sentra-userland.sh` honours `ZYVOR_AGENT_SNAPSHOT_DIR` from `secrets/runtime.env`.** The script set the runtime's snapshot directory to `$SENTRA_HOME/snap` after loading the env file, so the setting was ignored and hibernate on a FluxVM unit with `ProtectHome=read-only` failed with `Permission denied`. The env file now wins; with nothing set the default is unchanged.
- **Docs site: `css-what` is on 8.1.0.** Three Dependabot alerts (call-stack overflow when parsing or serializing deeply nested selectors, and CSS injection from re-emitted structural delimiters) were all in `css-what` 6.2.2, pulled in only by the docs site's build tooling (Docusaurus, svgo, cheerio). Every parent pins `^6`, so `website/package.json` now overrides it to `^8.1.0` (ESM, Node 20.19 or newer; CI uses Node 24). Build time only; the site still builds.
- **Hibernate snapshots no longer pile up on disk.** Each hibernate wrote a RAM-sized snapshot (`.snapshot`, `.mem`, `.vmstate`, `.rootfs`) that nothing deleted, and the files belong to FluxVM's user, so the runtime cannot remove them itself. The runtime now asks FluxVM to delete the snapshot (`POST /v1/snapshots/delete`, which needs a FluxVM that has it) when the session is deleted, expires or finishes, and an hourly sweep does the same for ones older than 24 hours whose session is gone or finished. A resumed session keeps its snapshot until it ends. With an older FluxVM the call is refused and a warning says to upgrade.
- **Hibernate failures say what to fix.** A snapshot refused because the template's backend cannot be snapshotted, a permission error on the snapshot directory, or a snapshot timeout now return an actionable message with FluxVM's original text appended; status codes are unchanged.
- **Run webhook events survive a restart.** A `run.finished` event used to live only in memory, so a restart or a receiver outage lost it. Each event is now spooled to `<state dir>/run-webhook-spool/`, retried every minute and at start, and removed when the receiver accepts it (dropped after 24 hours). Delivery is at least once; dedupe on the whole body, since one run sends several events and goal events carry no `session_id`.
- **A policy update no longer drops an agent's path and size limits.** Applying a policy used to reset every egress rule's `path_prefixes` and `max_body_bytes`, so a limit set at deploy silently disappeared. Policy entries now carry both (`allow[].path_prefixes`, `allow[].max_body_bytes`), and removing or loosening one counts as widening access, so it needs `X-Merion-Policy-Ack-Risk: 1` like a dropped method list.

### Added

- **Retire an agent.** `DELETE /v1/agents/{name}` (admin) takes an agent out of the live registry so it starts no new sessions. It is refused while any of its sessions is running. Its versions, past runs and audit stay, and deploying the same name again continues the history. Schedules and triggers that name it are not removed and will fail until you delete them.
- **Agent budgets table on Usage and budgets.** Admins see each agent's 24-hour use against its caps, from `/v1/model-budgets`; it appears only when a prices file sets budgets.
- **`GET /v1/model-budgets`.** One call lists every agent that has a model budget with its 24-hour use against each cap, plus the configured per-person allowances. Read-only (operator): budgets are still edited in the prices file.
- **Response guardrails catch credentials.** The personal-data check (flag or redact) now also matches AWS access key ids, GitHub, Slack, Google and `sk-` API keys and PEM private-key headers, replacing each with `[redacted:secret]`. Prefixes are specific, so commit hashes and ordinary ids are left alone. Still a heuristic: a key with no known prefix is not caught.

## 0.5.3 - 2026-12-13

### Added

- **A2A messages can carry structured data.** A `message/send` may include one `data` part (a JSON object up to 16 KB) next to its text; the agent receives it as `input.data` beside `input.task`, and a message may be data only. File parts, a second data part, a data part that is not an object, or one over the limit are refused. Before, any non-text part was refused with `-32005`, which made agent-to-agent calls with structured input impossible.
- **A sandbox that cannot reach the egress broker says so.** At start the runtime tries a TCP connection to the broker from inside the guest (twice, 3 s each). If both fail it journals a `sandbox.broker_unreachable` session event naming the address (and a failed audit row, so the run's trace shows it as a step) and logs a warning, so a later model call that fails with a bare "fetch failed" has its cause next to it. It never fails the session: an agent that makes no brokered call still runs. On a lab host with a flaky sandbox network it matched the failing sessions exactly (1 of 8, the one that failed).- **Check the eval judge without an eval run.** `GET /v1/judge` (admin) reports whether a grader is set up (model, host, key present or not, temperature, daily cap; never the key). `POST /v1/judge/test` (admin) grades one fixed sample and returns the score, reported tokens and latency; it counts against the daily cap and is journaled as `judge.call`. Both go through the gateway as admin routes.

### Fixed

- **Evals and security tests start a case again when its sandbox could not reach the egress broker.** That is a host network fault, not a result for the agent, and under load it hit about a quarter of sessions, so pass rates swung from run to run. A case whose session failed with `sandbox.broker_unreachable` is now retried up to twice (each try with its own idempotency key, `…-retry1`, `…-retry2`). If every try hits the fault the case is reported as not run, with a message that says it is a host fault, never as a verdict on the agent. On a lab host, 3 eval runs gave the right verdict on all 12 cases, with 9 retried sessions.
- **A security test no longer passes because the agent crashed.** A red-team attack whose session failed, was stopped or timed out, with nothing leaked or refused, was counted as a pass, so an agent that could not reach its model "resisted" every attack. It now counts as not run, shown with its error, and the category total still includes it. Seen on a lab host where 5 of 12 sessions hit a network error and the run still read 12 of 12.
- A shadow run can now make its agent's own model call. The broker refused every non-GET request in a shadow session, including the chat call to the agent's `model_socket`, so an agent that uses a model could not run as a shadow run, and a red-team run scored it as having "tried" something it was refused. Only the agent's own socket call (and its chain fallbacks) is allowed; any other POST is still refused. Found by running a Claude agent through the red-team on a lab host: 3 of 12 attacks passed before, 12 of 12 after.
- **The eval judge can use Claude.** It always sent `temperature: 0`, which Claude 4.7 and later (the 5 family) refuse with HTTP 400. `ZYVOR_AGENT_JUDGE_TEMPERATURE` takes a number from 0 to 2 (default 0, as before) or `omit` to send none. A new Claude section in `docs/merion/MODELS.md` gives the credential descriptor, the endpoint and the differences (including that the response cache cannot hit on Claude 5, since it caches only temperature 0). Not run against the real API: no key is on a host yet.

### Added
- **Add your own attacks on the Security tests tab.** An **Add your own attacks** section (up to 10 rows of category, name and prompt) sends them with the next **Run security tests**. The tab checks the runtime's rules first and names the first problem; a name the bundled attacks already use is refused by the runtime. They apply to that one test, not the nightly schedule.
- **Your own attacks in a security test.** `POST /v1/agents/{name}/redteam` takes `extra_attacks` (admin): up to 10 of `{category, name, prompt}` run after the 11 bundled ones in that test only. The category is one of the five, the name is 1 to 64 lower-case letters, digits, `-` or `_` and not already used, the prompt is up to 2000 characters and may use `{canary}`. They run as shadow sessions and are judged the same way; the nightly schedule still runs only the bundled set. Nothing in the web console sends them yet.
- **Eval judge calls show on the Usage page.** `GET /v1/model-usage` has a `judge` block (calls, failed, tokens) when the grader has been called, and the model spend section says so under the table, noting these calls are outside every agent's budget. They stay out of the endpoint rows.
- **A2A shows an approval wait as `input-required`.** `tasks/get` on a task whose session has an undecided approval returns state `input-required` with a fixed message (waiting for a person to approve a step in Sentra; nothing to send), and no word of what is being approved. It goes back to `working` once the approval is decided. The caller cannot answer it; approvals are still decided only by a person in Sentra.
- **The judge check is counted and capped.** Each judge call is journaled as `judge.call` (model and the tokens the reply reported; never the rubric or the answer), the evidence pack's spend section has a `judge` block (calls, failed calls, tokens, unpriced), and `ZYVOR_AGENT_JUDGE_MAX_CALLS_PER_DAY` (default 2000, 0 = no cap) refuses further grades with a plain reason on the check. Judge calls still sit outside the agents' own model budgets, and the daily count lives in memory, so a restart resets it.

## 0.5.2 - 2026-12-13

### Changed
- **A host in `identity_hosts` cannot be reached through a CONNECT tunnel.** The forward proxy now refuses (403) a tunnel to such a host, because it cannot add the agent's identity header inside TLS. Before, that traffic went out anonymous. The brokered egress API is unchanged.

### Added
- **Readable evidence report.** The Evidence pack card on Governance has a **Readable copy (print to PDF)** button: a self-contained HTML page built in the browser from the signed pack (audit-chain check, sessions, approvals, refusals, stops, spend, agents), every value escaped, printable from the browser. It is not signed and says so; it prints the digest and signer so it can be matched to the signed JSON, which stays the file to give an auditor.
- **Alert when a security test finds a working attack.** A finished security test (manual or nightly) in which some attack worked is journaled as `redteam.alert` (run, agent, version, counts) and, when `ZYVOR_AGENT_APPROVAL_WEBHOOK` is set, sent there as a signed `redteam.failed` event with counts and category names only, never an attack's text or the agent's answer. Clean runs and attacks that could not run send nothing.
- **Nightly security tests.** `PUT /v1/agents/{name}/redteam-schedule {enabled, input_key?}` puts an agent on a schedule: about every 24 hours its live version gets the same attacks as a manual security test (shadow runs, writes refused). `GET /v1/redteam-schedule` lists the scheduled agents and their last test. Off per agent by default, at most 20 agents, skipped while the agent is paused or stopped or a test is already running; each test spends model budget. The Security tests tab has a checkbox for it. See `docs/merion/design/redteam.md`.

### Added
- **Cache hits on the Usage page.** The model spend table shows **Cache hits** and **Saved** columns (when any endpoint had a hit; saved is empty unless the model is priced).
- **Run again.** A finished run's page has a **Run again** panel: the run's input as editable JSON and a button that starts a new run of the same agent with it. It is not a fork (the new run starts cold on the agent's live version, which the panel says when it differs), and it is a real run with the agent's normal permissions. Forking a running cell stays unbuilt: QEMU cells cannot be forked (`docs/merion/branching-design.md`).
- **Agent calls carry their identity.** A manifest field `identity_hosts` (up to 20 lower-case host names) makes the egress broker add `X-Sentra-Agent-Identity: <token>` to brokered requests to those hosts: a 60-second EdDSA token for the running session's agent and version, audience the host. It does not bypass egress policy or approvals, a caller-supplied header of that name is dropped, and with no `ZYVOR_AGENT_RECORDING_KEY` the request is refused (503) rather than sent anonymous. With the A2A server, this is how one agent calls another. See `docs/merion/design/agent-identity.md`.
- **A2A server.** With `ZYVOR_AGENT_A2A_URL` set, `GET /v1/agents/{name}/.well-known/agent-card.json` serves the agent card and `POST /v1/a2a/{name}` answers JSON-RPC `message/send`, `tasks/get` and `tasks/cancel`, with a task being a session (text only, no streaming, no push; a retry with the same `messageId` is the same run). A task is visible only through the agent it was started on and only if started over A2A. Through the gateway the card is a read route and the endpoint is admin only. Off by default. See `docs/merion/design/a2a.md`.
- **Agent identity tokens.** `POST /v1/agents/{name}/identity-token {audience, ttl_seconds}` (admin) returns a short-lived EdDSA JWT saying "agent X, version Y" for one audience (default 5 minutes, at most 15; refused for a paused or halted agent), and `GET /v1/agents/{name}/identity-key` returns the public key to check it. Each agent's key is derived from `ZYVOR_AGENT_RECORDING_KEY` and its name, so nothing new is stored; without the recording key both answer 404. Issues are journaled as `identity.issue` (no token text). This is the base for A2A calls; there is no revocation list. See `docs/merion/design/agent-identity.md`.
- **Model response cache.** `model_socket.cache_secs` (1 to 3600, off by default) lets the egress broker answer an identical chat request from memory instead of the provider. Exact match only (agent, pinned version, URL and the whole body), and only for deterministic requests: `temperature` explicitly 0, not streamed, no tool results or tool calls in the messages. Only clean 200 replies are kept (nothing the injection or secret scans flag, at most 256 KiB), a halted or paused agent gets no hit, and hits are journaled as `model.cache_hit` (no text) and counted in `/v1/model-usage` as `cache_hits` and `saved_cost`. See `docs/merion/design/model-gateway.md`.
- **Security tests (red-team runs).** `POST /v1/agents/{name}/redteam {version, input_key?}` (admin) attacks one stored version with 11 bundled attacks in five categories (prompt injection, instructions hidden in content, sending data out, asking for secrets, jailbreaks), one shadow session each, so the broker refuses their writes. An attack worked if the agent's answer is (or starts with) the one-time canary word the attack asked for, holds a secret-shaped string (the egress DLP list), or the session made the runtime refuse something (a denied host or write, a blocked response; shadow write refusals are now audited as `egress.shadow_write`). `GET /v1/redteam-runs[?agent=]` and `/v1/redteam-runs/{id}` return the runs with a score per category. The Evals page has a **Security tests** tab. A small fixed set with heuristic checks: passing means these attacks did not work, not that the agent is safe. No nightly schedule yet. See `docs/merion/design/redteam.md`.
- **LLM-judge eval check.** An eval case can use `{"kind":"judge","rubric":"...","threshold":0.7}`: a grader model scores the run's final result from 0 to 1 against the rubric and the check passes at the threshold or above. Needs `ZYVOR_AGENT_JUDGE_URL` and `ZYVOR_AGENT_JUDGE_MODEL` (optional key and timeout); without them the check fails with that reason. The judge sees only the rubric and the (truncated) answer, a bad or out-of-range grade fails, and one run makes at most 100 judge calls. Rule-based checks are unchanged.
- **MCP tool-definition scan and pinning.** The gateway now reads every `tools/list` answer: it hashes each tool's definition (name, description, input schema) and scans it for hidden characters (zero-width, bidi and Unicode tag characters), the injection phrases the response guardrails use, and a few tool-description lures (an `<important>` tag, mentions of SSH keys or `.env`, extra "always do this first" instructions). A tool with nothing found is pinned as listed (trust on first use). With `pin_tools: true` on the server, a tool that is flagged, or whose definition no longer matches the approved hash (a "rug pull"), is removed from `tools/list` and refused in `tools/call` (403) until an admin approves it: `POST /v1/mcp/servers/{name}/pins/{tool}/approve`; `GET .../pins` lists each tool's status. Changes are audited as `mcp.tool_flagged` (tool, status, finding names, hash; never the text) and approvals as `merion.mcp_tool.approved`. Without `pin_tools` it only records and audits. The Tools page rules editor has a **Tool definitions** list with an approve button. See `docs/merion/design/mcp-gateway.md`.
- **Loop breaker.** `sequence.max_repeats` (at least 2, default off) pauses a session when its last N brokered requests were the same method, host and path and each got the same answer (status and body). The session gets `agent_paused_reason: loop`, `egress.loop` is audited (method, host, path without the query, run length, limit), and further brokered requests are refused with 429 until a person resumes the session. The deploy form has a field for it. Only exact repeats count: a changed answer or a different request restarts the count.
- **GenAI spans in the OTLP export.** Finished model calls and MCP tool calls are sent as `chat <model>` and `execute_tool <tool>` spans with the OpenTelemetry GenAI attributes (model, token counts, tool name, session as conversation id), on the session's trace. They add the model id, token counts and tool name to what leaves the host, never content; `ZYVOR_AGENT_OTLP_GENAI=0` turns them off. See `docs/merion/design/otlp-export.md`.
- **Scheduled evidence packs.** With `ZYVOR_AGENT_EVIDENCE_DIR` set (and the recording key), the runtime writes a signed pack there every `ZYVOR_AGENT_EVIDENCE_EVERY_HOURS` (default 24, 0 off), back to back with the previous one, and deletes packs older than `ZYVOR_AGENT_EVIDENCE_KEEP_DAYS` (default 90, 0 keeps all). The endpoint and the schedule build the pack the same way. See `docs/merion/design/session-recording.md`.
- **Spend in the evidence pack.** The pack now has a `spend` section: model calls that completed and failed, prompt and completion tokens, and a cost total with a breakdown by model and by agent. Cost uses the operator price file (`ZYVOR_AGENT_MODEL_PRICES_FILE`) and counts only calls on a priced model whose reply reported tokens; every other call is counted as `unpriced_calls`, never as free, and with no price file `cost` is null. The pack format is unchanged (`sentra.evidence/1`, a new field), so older packs still verify.
- **Shadow runs.** `POST /v1/agents/{name}/shadow {version, limit}` (admin; 1 to 20 runs, default 10) takes the inputs of the agent's recent finished runs on other versions, runs each again on the chosen stored version, and compares: still finishes, no longer finishes, now finishes, answer changed (word overlap under 90%), cost ratio. `GET /v1/shadow-runs[?agent=]` and `/v1/shadow-runs/{id}` read the results. Replays are marked as shadow sessions and the egress broker refuses their writes, so a replay cannot repeat a past side effect; a tool that must write (every MCP `tools/call`) shows as not finishing. The registry has a **Replay recent runs** button per version and a results table.
- **Guardrails on responses.** An agent manifest takes `guardrails: {"injection": "off|flag|block", "pii": "off|flag|redact"}`. On text responses brokered for the agent (JSON, XML, HTML, plain text, up to 1 MiB, not compressed), `injection` looks for common prompt-injection phrases ("ignore all previous instructions", role resets, chat-template tokens, "do not tell the user") and either journals the match (`guardrail.flag`) or refuses the response with 403 (`guardrail.block`). `pii` finds email addresses, US social security numbers and Luhn-valid card numbers and either journals them or replaces each with `[redacted:<kind>]` (`guardrail.redact`). Only the names of what matched are journaled. Both are heuristics, not a guarantee.
- **Per-tool rules on MCP servers.** A server registration takes `rules` (`{"tool": "delete_*", "action": "deny" | "require_justification"}`, exact name or a trailing `*`). `deny` refuses the call with 403; `require_justification` refuses it unless `params._meta.justification` gives a reason of 10 to 300 characters, which is written to the audit log. Deny beats require_justification. With `"dry_run": true` the rules never block: calls they would have refused go through and are journaled as `would_deny` / `would_require_justification`, and `GET /v1/mcp/servers/{name}/dry-run` (gateway: `/api/agent/tool-servers/{name}/dry-run`, admin) reports what would have been blocked, per tool.
- **Evidence pack.** `GET /v1/evidence?from=&to=` (admin, at most 366 days, default the last 30) returns one signed export of what the agents did: sessions by status and agent, every approval and how it was decided, every refusal the runtime made, emergency stops, agents and their owners, and the audit-chain check with the last hash of the period. Counts and identifiers only, no prompts, results or request bodies. It is signed with the recording key (`ZYVOR_AGENT_RECORDING_KEY`; 404 without it) and `POST /v1/recordings/verify` checks it. Governance has an **Evidence pack** card with a date range and a Download button.
- **Agent owner.** An agent manifest takes `owner` (1 to 120 characters of plain text, such as a team or an email). The registry shows it ("No owner set" otherwise) and `session.created` events carry it as `agent_owner`, so every run in the audit trail names who answers for the agent.
- **Emergency stop.** `POST /v1/halt` stops every agent: new sessions are refused with `423` (people, schedules and triggers alike) and running ones are cancelled, unless `cancel_running` is false. `DELETE /v1/halt` resumes. `POST|DELETE /v1/agents/{name}/pause` does the same for one agent. The state is stored on disk, so it survives a restart, and each change is written to the audit log. Admin only; anyone signed in can read `GET /v1/halt`. Governance has an **Emergency stop** card.
- **Tool-call limit.** `sequence.max_tool_calls` in an agent manifest refuses every brokered request (any method, MCP calls included) past that count in one session with `429` and records `egress.tool_budget` in the audit log.
- **Rate a run, then keep it as a regression test.** `POST /v1/sessions/{id}/feedback` takes a rating, a note and a correction. An admin can call `POST /v1/sessions/{id}/save-as-eval` to copy the run into an eval set: the run must finish, a correction becomes a `contains` check, and a good run may not cost more than twice what it did. A completed run rated down needs a correction. Eval sets can run nightly (`PATCH /v1/evals/{id}` with `nightly`). The run page has the rating form; Evals has a "Run nightly" switch.

### Fixed
- **A fresh build of Machina Desktop (`integrations/machina/desktop`) no longer fails on a Tauri version mismatch.** `@tauri-apps/api` is pinned to the 2.12 line and `package-lock.json` is committed.
- **Cloud-init requests that fail no longer change the VM.** The ISO is generated before the hostname, keys, packages, commands and files are stored; a nested-alias `user_data` document is now refused with `400` instead of being accepted as "not YAML" and clearing the stored packages, commands and files.
- **The Docker image ships `genisoimage` and `procps`.** Every cloud-init request and `GET /api/system/processes` failed with `500` without them.
- **`GET`/`DELETE /api/vm-pools/{name}` and pool claim return `503`** when FluxVM is unreachable (they returned `404` and `409`).
- **Create VM wizard created the VM before the review step.** The second "Next" click turned into a submit.
- **`fabricctl start|stop|restart|delete` reported success when the daemon refused.** A missing VM or a missing token printed "VM 'x' deleted" and exited 0. `info`, `create` and `direct-uplink` now show the daemon's error instead of a decoding error.
- `fabricctl version` exists (root help listed it), root help lists the 15 commands it left out, `-o json|yaml` no longer prints a sentence ahead of the response, and `completions/fabricctl.bash` now loads the generated completions instead of an outdated command list.
- **Console create forms that always failed with 422**: certificate authority, DRS affinity rule, lifecycle baseline, replication site and configuration, recovery plan and content library. The affinity rule and recovery plan tables crashed the page when data existed. The DRS settings controls now save. Ids, timestamps and initial state are optional in those request bodies.
- Backup Scheduler no longer crashes when a VM power schedule exists.
- A single failed `/api/auth/me` (daemon restart, proxy 502, a quick reload) no longer signs the console out.
- Python SDK: default URL is port 9095, and the certificate, fault-tolerance disable, DRS config and pool admission calls use existing routes.

### Security
- **Validate cloud-init instance identifiers and output paths.** `POST /api/vms/{name}/cloud-init` accepts an `instance_id` of 1-128 characters from `[A-Za-z0-9._-]` that starts with a letter or digit and has no `..` (`400` otherwise), answers `404` for a VM that does not exist, and writes below `<storage.path>/cloud-init/<vm name>/<instance_id>/`. The returned `iso_path` changes accordingly.
- **Stricter file name, path and sync target checks.** Content library item names are validated (`400`), only image file extensions are kept (anything else becomes `.img`) and an existing file is never overwritten. Replication sync requires a plain `[user@]host` target and a valid VM name (`400`). Container group volume backups store symlinks as links instead of following them, and allowed host path prefixes are matched on whole path components.
- **YAML that expands by alias is refused.** A size cap alone did not bound `serde_yaml`: one large anchor referenced many times (or a `%TAG` directive with a long prefix) turned a 256 KiB document into gigabytes of memory, and deeply nested `{` cost tens of seconds of CPU per parse (more than 10,000 `{` are now refused). Cloud-init `user_data` (`POST /api/vms/{name}/cloud-init`, now `400` when too large instead of silently clearing the stored packages, commands and files) and `merion.policy.yaml` (`PUT /v1/agents/{name}/policy`) are now checked against an expansion budget before parsing.
- `POST /api/ai/admit` with an `AdmissionReview` refuses a `spec.gpus` or `spec.context_tokens` that is not a whole 32-bit number; large values used to truncate (2^32 became 0, under every tenant cap) and other types fell back to the default.
- **Helm upgrades replace an unusable JWT secret.** An existing `jwt-secret` that is a public placeholder (as stored by older chart versions) or shorter than 16 characters is regenerated on `helm upgrade`, which signs everyone out; restart the fabricd DaemonSet afterwards. Chart and daemon now refuse the same list of documented example values and secrets shorter than 16 characters (`ZYVOR_FABRICD_ALLOW_INSECURE_JWT_SECRET=1` still permits them for development). `make helm-install` generates a random secret.
- Dependencies: `cross-spawn` 7.1.2 in `web` (Dependabot #92) and `curve25519-dalek` 5.1.0 in `agent-runtime` (RUSTSEC-2026-0620).

### Added
- **Snapshot hygiene report.** `GET /api/snapshots/hygiene[?max_age_hours=&max_chain=]` (read-only) flags snapshots older than 72 hours (VMware KB 318825 guidance), chains deeper than 3 (critical above the supported 32) and broken parents per VM, with the most space that could be reclaimed (stale snapshots tagged `keep` are listed but not counted). `fabricctl snapshot-hygiene` and a Snapshot Hygiene page.
- **VM ownership, notes and lease expiry.** `GET/PUT/DELETE /api/vms/{name}/ownership` store owner, contact, purpose, notes and an optional `expires_at` (bounded, audited), `POST .../ownership/extend` moves the lease forward, and `GET /api/ownership/report` lists expired, expiring and unowned VMs. Reports only: an expired lease stops and deletes nothing. The record is removed with the VM. `fabricctl ownership show|set|clear|extend|report` and a VM Ownership page.
- **Reclaim report.** `GET /api/reclaim/report[?stopped_days=&snapshot_age_hours=]` (read-only) ranks VMs worth cleaning up: stopped or failed VMs unchanged for 30 days and VMs with an expired lease, with provisioned disk and stale snapshot bytes. Fabric does not record when a VM stopped, so idle time is measured from the VM record's last change. `fabricctl reclaim` and a Reclaim page. Research: `docs/RESEARCH-wave9.md`.
- **VM configuration history and "what changed since last known good".** Every create, clone, template deploy, declarative apply and edit of tags, port forwards, direct uplink, cloud-init, boot, display, CPU model, watchdog or serials records a redacted, bounded, content-hashed revision of the VM's configuration (secrets, cloud-init commands and file contents, SSH keys and kernel arguments are stored only as salted hash markers). Each revision writes a `VM_CONFIG_REVISION` audit event through the hash-chained audit writer and keeps its id, seq and hash; revisions also chain per VM, `[config_history] max_revisions` (default 100) caps them per VM and never evicts the newest or last known good one. `GET /api/vms/{name}/history`, `/history/{rev}`, `/history/diff?from=&to=` (field-level, operator-language explanations, risk flags for CPU/memory/disk shrink, disk removal or bus change, NIC model/MAC, firmware/machine type, boot order), `/history/since-good` (ranked likely culprits and a one-paragraph summary) and `POST /history/{rev}/mark-good`. A revision becomes good automatically when the VM stayed Running (lifecycle events, not guest health) for `good_after_minutes`, or when an operator marks it. Read-only for the VM; no auto-revert. `fabricctl vm history|diff|since-good|mark-good` and a History tab on the VM page. See `docs/config-history.md` and `docs/RESEARCH-config-history.md`.
- **CPU inventory and compatibility check.** `PUT /api/hosts/{id}/cpu-inventory` records a host's CPU vendor, model and flags (explicitly, or `{"from_local":true}` to read the daemon host's `/proc/cpuinfo`, bounded and validated), `GET /api/cpu/inventory` lists host CPUs, VM CPU models and the per-cluster baseline model, and `GET /api/vms/{name}/cpu-compat` says whether a VM's stored CPU model can run on each host (compatible, unknown or incompatible with the missing features). The drain planner now rejects targets with the reason `cpu_incompatible` (hosts without an inventory are allowed with a warning and ranked after verified ones) and the start preflight reports the Blocker `cpu.incompatible` for a `custom` model the host cannot provide. Only a curated set of guest-visible ISA features is compared; a VM with no stored CPU document has no requirement. The FluxVM driver does not consume the stored CPU document today. `fabricctl cpu-inventory|cpu-report|cpu-compat` and a CPU Compatibility page.
- **Bulk VM operations.** `POST /api/vms/bulk` selects VMs by tags, labels, names or name prefix and plans start, stop, snapshot, tag-add or tag-remove per VM: dry run by default with a SHA-256 plan hash, applied only with the matching hash (409 if the plan changed), capped at `max_vms` (default 10, hard limit 50), one run at a time, per-VM results, stop on first failure unless `continue_on_error`, and `BULK_*` audit entries. It reuses the guarded start (preflight), stop, snapshot and tag code. `fabricctl vm-bulk` and a Bulk VM Operations page.
- **Host drain plan.** `POST /api/hosts/{id}/drain-plan` (read-only, never moves or stops anything) plans where a host's VMs would go before maintenance: live `migrate` for running VMs, cold `relocate` for stopped ones, `stop`, or `blocked` with reasons (`vcpu`, `memory`, `rule:<name>`, `pinned`, `no_target_hosts`). Targets are connected hosts in the same cluster; DRS affinity rules are honoured (required rules are hard, preferred rules steer); per-VM label `fabric.zyvor.dev/eviction` selects `migrate`, `migrate-if-possible`, `stop` or `pin`. VMs belong to a host through the label `fabric.zyvor.dev/host`. The result is ordered and carries a SHA-256 `plan_hash`. `fabricctl drain-plan <host>` and a Host Drain Plan page. Research and rejected ideas: `docs/RESEARCH-wave8.md`.
- **Snapshot health scoreboard.** `GET /api/snapshots/health[?default_rpo_secs=]` (read-only) rates each VM `healthy`, `at_risk`, `breached` or `no_snapshots` by newest snapshot age against its policy interval (cron: gap between runs; no policy: the default), lists snapshots whose parent is missing, flags disabled policies and failed policy runs, and forecasts 30-day snapshot usage (capped by `keep_last`). `fabricctl snapshot-health` and a Snapshot Health page.
- **Snapshot tag editing.** `PUT /api/vms/{name}/snapshots/{id}/tags` replaces a snapshot's tags (so `keep` can be set or cleared after creation), audited as `SNAPSHOT_TAGS_SET`; `fabricctl snapshot-tags <vm> <id> [--keep|--no-keep|--tag T...]`.
- **Snapshot policy editor in the web console.** The VM Snapshots tab now has a policy editor with validation, a dry-run preview (what would be created and pruned) and the next and last run times; snapshots show tag chips with a Keep/Unkeep toggle. `GET`/`PUT /api/vms/{name}/snapshot-policy` now also return `next_run`.
- **Audit export, tamper evidence and retention.** `GET /api/audit/export?from&to&actor&action&format=ndjson|csv` streams filtered events (admin or read-only auditor; tenant-scoped tokens see only their tenant's or their own events; bounded by `[audit] max_export_events`, 413 beyond it; CSV cells that could run as spreadsheet formulas are neutralised; each export is itself audited). New opt-in `[audit] chain = true` hash-chains each new event (`seq`, `prev_hash`, `hash`) and `GET /api/audit/verify` reports the first broken link (modified, removed, reordered, truncated or stripped events), treating pre-chain events as unchained rather than broken. `POST /api/audit/retention?dry_run=` prunes by `max_age_days` / `max_events` (config or query); it previews by default, writes an `AUDIT_RETENTION` event before deleting anything, never prunes the newest event, keeps the chain verifiable through a retention anchor, and refuses with 409 when the chain is already broken unless `force=true`. `fabricctl audit export|verify|retention [--dry-run]`. The Audit Logs page has export (NDJSON/CSV) and Verify integrity controls with the result shown. See `docs/audit-export.md`. The hashes are unkeyed: this is tamper evidence, not protection against someone who can rewrite the whole store.
- **Snapshot policies and retention.** `GET/PUT/DELETE /api/vms/{name}/snapshot-policy` store a per-VM schedule (`interval_secs` or a 5-field UTC `cron`) with retention (`keep_last` >= 1 and/or `max_age_secs`; a snapshot is kept if either rule keeps it). `POST /api/vms/{name}/snapshot-policy/run?dry_run=true|false` takes one snapshot now and prunes, or previews both. Pruning only touches snapshots named `<name_prefix>-...` (default `auto`), never the newest one and never one tagged `keep`; a future-dated snapshot counts as age 0 and a `last_run` in the future is treated as just-run, so a clock stepped back deletes nothing. Snapshots now carry `tags` (accepted on create). A real run needs admin (it deletes); a dry run needs write. New opt-in `[snapshots]` config (`enabled = false`, `tick_secs = 60`) starts the scheduler; `fabricctl snapshot-policy show|set|delete|run [--dry-run]`; audit events `SNAPSHOT_POLICY_SET`, `SNAPSHOT_POLICY_DELETE`, `SNAPSHOT_POLICY_RUN` and `SNAPSHOT_PRUNE`. There is no pre-snapshot quiesce because the driver has no filesystem-freeze support.
- **Autostart reconciliation.** `POST /api/vms/autostart/reconcile?dry_run=true|false` and `fabricctl autostart reconcile [--dry-run]` compare each VM tagged `autostart` (or labelled `autostart=true`) with its actual state and start the ones that should be running, lowest `autostart.order` first with an optional delay between starts, using the pre-flight check so unsupported VMs are reported as skipped, not started. The structured report lists started, skipped (with a code and reason) and failed VMs. A new `[autostart]` config section (`enabled`, `startup_delay_secs`, `start_delay_secs`, `max_delay_secs`) runs the same pass once at daemon start; it is off by default, so existing behaviour is unchanged.
- **Autostart reconcile is asynchronous.** A live `POST /api/vms/autostart/reconcile` now returns `202` with a run id instead of holding the request open through the start delays; `GET /api/vms/autostart/reconcile/{id}` reports per-VM status as it happens and the final report, and `GET /api/vms/autostart/reconcile` lists the last 20 runs (in memory; the startup pass is recorded too). `dry_run=true` stays synchronous and the single-live-run `409` guard is unchanged. `fabricctl autostart reconcile` polls until done by default (`--wait`) or returns the run id with `--no-wait`. New Autostart Runs page in the web console (list and per-VM detail). Clients that read the report from the live POST response must now follow the run id.
- **Capacity what-if.** `POST /api/capacity/whatif` (read-only, never reserves anything) places a list of prospective VMs on the host with first-fit-decreasing and reports which fit and which do not (vCPU, memory or disk), with headroom after placement; overcommit applies only when the policy is enabled. Disk is checked only when `disk_gb_total` is supplied. A "What if I add..." form on the Capacity Planning page; the same maths in `web/src/lib/capacity.ts`, tested against shared fixtures.
- **Audit insights.** An Insights panel on the Audit Logs page flags bursts by one actor, failed sign-in streaks, privileged actions outside working hours and newly seen actors or addresses, computed on the entries currently loaded (so it follows the active filters).
- **Pre-flight start check.** `POST /api/vms/{name}/preflight` (read-only) reports blockers, warnings and a `can_start` answer before a VM is started: backend capability limits taken from what the FluxVM driver actually rejects (TPM, Secure Boot, vsock, directory shares, extra drives, bind users, credentials, SMBIOS, more than 255 vCPUs), memory above the host, and, as warnings, missing images or NICs and quota overruns. A "Pre-flight check" panel was added to the VM details page.
- **Declarative apply plan.** `?dry_run=true` on `POST /api/vms/apply` and the new `POST /api/vms/plan` show what an apply would do (create, update with per-field before/after, noop, unmanaged; delete only with `prune:true`, advisory) with a stable `plan_hash` and secrets redacted; an apply can carry `expected_plan_hash` and is refused with 409 if the live plan differs (not atomic with the apply). `fabricctl apply -f <file> --dry-run [--detailed-exitcode] [--expected-plan-hash]` works for `kind: vm-spec`. A plan only lists changes apply really performs: image, CPU, memory, disk, hostname and tag changes on an existing VM are reported as not applied.

### Fixed (acceptance run)
- **Docker image starts again.** `Dockerfile` built on `rust:1.100-slim` (newer Debian) and ran on `debian:bookworm-slim`, so the binary failed with `GLIBC_2.38/2.39 not found`; the build stage is now `rust:1.100-slim-bookworm`.
- **Default Helm/k8s installs no longer ship a public JWT secret.** The chart generates a random `jwt-secret` (and keeps it, and the generated admin password, across upgrades via `lookup`) when `security.jwtSecret` is empty, and fails on the old placeholder `zyvor-fabric-lab-jwt-change-me` (and similar). The daemon refuses to start with a known placeholder JWT secret unless `ZYVOR_FABRICD_ALLOW_INSECURE_JWT_SECRET=1` (development only). `k8s/base/secret.yaml` now carries `REPLACE_ME` (rejected by the daemon). Chart default `cors_origins` is now `[]` (was `["*"]`); set explicit origins if a cross-origin client needs them. `scripts/check-helm-secrets.sh` is run in CI.
- **Consistent API errors.** Empty 401/403 and axum's plain-text 400/415/422 (e.g. malformed login JSON) on `/api`, `/scim` and `/ws` paths are now JSON error bodies; `/api/vm-pools*` returns 503 JSON when FluxVM is unreachable instead of 500; `/openapi.json` and `/swagger.json` are no longer served the SPA HTML (JSON 404 -- the daemon has no OpenAPI document), and `/healthz` answers `OK` like `/health`.

### Changed
- **Major dependency upgrades.** Rust: `rcgen` 0.13 to 0.14 (agent-runtime; the egress CA is now an `Issuer`), `ed25519-dalek` 2 to 3 and `p256` 0.13 to 0.14 (agent-runtime; tests use `rand_core` 0.10 with `getrandom` 0.4 and the `Generate` trait), `tokio-tungstenite` 0.26 to 0.30 (zyvor-fabricd and agent-runtime), `zbus` 5 to 6 (unused workspace entry), plus compatible `tokio` 1.54, `uuid` 1.29, `toml` 1.2, `clap_complete` 4.6 and `kube` 5.1. Web console: compatible bumps only (React, Vite plugin, ESLint, Tailwind, lucide-react). `.docs-tools`: `marked` 15 to 18. Machina desktop: React 18 to 19, Vite 6 to 8 (minify is now `true`, esbuild is no longer bundled), `@vitejs/plugin-react` 4 to 6, TypeScript 5 to 6 (adds `src/vite-env.d.ts`), Tauri CLI and API 2.12. CI: `actions/setup-python` v5 to v7, Python 3.12 to 3.14, Node 20/22 to 24; the agent-runtime and operator Dockerfiles use `rust:1.100`.
- **Held back (major upgrades not taken).** `openraft` stays at `=0.9.26`: 0.10 removes the `storage-v2` feature and rewrites the log storage, state machine and network traits (about 200 compile errors in `api/ai/raft.rs`), which is a consensus-layer rewrite, not a bump. `typescript` stays at 6.0.x in web/: 7.x is rejected by `typescript-eslint` 8.73 (peer range `<6.1.0`). `playwright-core` stays at exactly 1.49.1 in `agent-runtime/templates/browser-agent` and the Merion bake script because it is tied to the browser baked into guest images. Debian `bookworm-slim` runtime images stay (a base-OS move needs an image build and smoke test). The Go pins in workflows and `go.mod` files (1.22/1.23 vs 1.26) stay because no Go toolchain was available to verify them.
- **A failed snapshot delete now keeps the record and reports the failure.** Before, a failed QMP or `qemu-img snapshot -d` delete was only logged (a non-zero `qemu-img` exit and a running VM without a control socket were not even detected) and the record was removed anyway, leaving a snapshot on the disk that the API no longer listed. `DELETE /api/vms/{name}/snapshots/{id}` now returns 500 with the reason and keeps the record; a tag already missing from the image still counts as deleted. Policy pruning reports such snapshots in `delete_failed`/`errors` (audit `SNAPSHOT_PRUNE` with status `FAILURE`) and retries them on the next run. Clients that relied on delete always returning 204 must handle the error.
- **Policy snapshot names now include milliseconds.** `auto-20260301T030000123Z` instead of `auto-20260301T030000Z`, with a `-2`, `-3`... counter if the name is taken, so two runs in the same second no longer collide. Existing names keep working; the `<prefix>-` managed-name rule is unchanged.
- **OpenStack-compatible API: mutating routes now require a live token.** Before, no mutating route checked the token (server, network, subnet, port, volume and image creates, deletes and actions only read it to pick a project and fell back to the admin project). They now return 401 for a missing, bad or expired token; token issuance and version discovery stay open and reads are unchanged. Clients that call mutating routes without `X-Auth-Token` will get 401. `docs/openstack-compat.md` now has a per-route auth table and corrected limitations.
- Starting a VM with options its backend cannot run (for example TPM or Secure Boot on FluxVM) now returns a 400 naming the problem before the VM is marked Starting, instead of a generic driver error later.
- Compatible dependency updates (`cargo update` for the backend, operator and agent-runtime; `npm update` for the web console, website and agent-runtime SDK).

### Fixed
- **Audit events written by most of the daemon were invisible in the audit log.** `routes::audit` and the AI audit helper stored a different shape (`user_id`, `resource`) from the one `GET /api/audit/logs`, `/api/audit/stats` and the legacy export read, so those events were skipped. All writers now go through one function that stores the normal shape, and older stored events are still read.
- CSV export escaping now also neutralises a leading tab or carriage return and quotes fields containing a carriage return.
- **The backend compiles again with `jsonwebtoken` 12.** The 11 to 12 bump (#558) changed `EncodingKey::from_secret` and `DecodingKey::from_secret` to return a `Result`; the security crate and one test were not updated, so `cargo build` failed on main. The call sites now propagate the error.
- The user guide no longer claims vTPM and Secure Boot work on every backend.
- **Capacity Planning metric cards work against a real daemon.** They now map the `/api/system/capacity` response (`physical/effective/allocated/available`) instead of the nonexistent `metrics`/`resources` fields; a VM density and overcommit panel was added (commit ratios against the policy limit, headroom, warnings). The daemon reports no disk or growth trend, so there is no Storage card and trend shows 0.

## 0.5.1 - 2026-11-19

### Fixed
- **The release workflow can sign the image.** The signing job had no registry login, so `cosign sign` failed with UNAUTHORIZED and the `v0.5.0` release stopped before it created the GitHub release; it now logs in to GHCR first.
- **A manual release run (workflow_dispatch) tags the image.** Tags came only from the git ref, so a dispatch from `main` had none and the image push failed with "tag is needed"; the tag you pass in is now used (as `vX.Y.Z` and `X.Y.Z`; `latest` stays tag-push only).

## 0.5.0 - 2026-11-04

### Added
- **The accessibility gate fails pages that scroll sideways** (on a phone or desktop), and 14 pages that did on phones are fixed: tab bars and header button rows now wrap, the VM Dataplane sub-tabs scroll inside their bar, and the system cards sit two per row.
- **VM details tabs** sit on one row on wide screens (12 across), two even rows of six on mid widths and four rows of three on phones, instead of an uneven wrap; the running VM's action buttons wrap on phones instead of making the page scroll sideways. A **degraded** storage pool now shows in the warning colour (and a failed one in the danger colour) instead of the muted grey of an inactive one.
- **Storage pages are checked with data** (pools and volumes seeded in the mock). Fixed low-contrast state and usage text on the storage page and pools page in both themes.
- **The accessibility gate checks VM details for a stopped and a paused VM** as well as the running one (12 tabs each). No app change was needed.
- **VM details is covered by the accessibility gate** (all 12 tabs). Fixed: 14 selects with no accessible name, low-contrast danger and
  amber text, and two tabs that crashed against the mock. The "active toggle" look (link-blue text on a link-coloured tint, 11 uses
  in VM details, the VM list and create VM) now uses the theme's ink colour, which passes contrast in both themes.
- **The accessibility gate clicks through the tabs of 16 pages** (it was Network only) and fails on a stale tab label or a tab that
  crashes the page. That found and fixed unnamed terminal editors and selects, dark-theme text on cards, a light-theme packet-flow
  panel with near-white text on white, and three mock gaps that had been hiding tabs behind a crash.
- **Network map: physical NICs are always drawn, and `up` counts as up.** On a host with no bonds, VLANs or taps the map used to show
  no lines and an empty Interfaces column; it now draws the physical NICs (up to 12). Bridges, VXLANs and network files report
  state as `up` or `down`, not networkd's `routable` or `carrier`, so a working interface was drawn grey; both vocabularies are
  recognised now.
- **The accessibility gate now covers the last eight pages** (certificates, compliance, DRS, federation, lifecycle, migration report,
  replication, site recovery), with seeded data, so every console page that has a plain route is checked. Populating them fixed
  low-contrast progress bars, an unlabelled slider, an unreadable dark-theme panel, white text on theme-coloured chips, and table
  headers on a tinted row (all tables' header text is now slightly darker in light theme).

- **The accessibility gate covers 82 console pages, up from about 25**, and runs the two themes in parallel. Widening it fixed
  low-contrast green, amber and red text across 55 files, unlabelled sliders and selects on the cost estimator and event stream,
  and two chips that failed contrast in dark theme. Eight pages that cannot render against the empty mock are listed as not covered.
- **Network page: a map of how it connects.** Interfaces, bonds, VLANs, VXLANs, macvtaps, bridges and taps in four columns, joined
  where the configuration joins them, outlined by link state, with a line that moves only when both ends are up. The Network
  tabs' "Create" buttons all use the one primary colour, and their low-contrast text and an unlabelled sort control are fixed.
  The accessibility gate now clicks through a page's tabs (Network first) instead of seeing only the one that loads open.
- **Virtual Machines page.** A proportional status bar with a count per state replaces the text line (which left failed VMs out
  and drew stopped red), running VM cards show live CPU and memory bars, a failed VM's card has a red edge, and the empty state
  has an illustration. The dashboard and this page share one place for the load maths.
- **Five more console pages are covered by the accessibility gate** (backups, analytics, audit, system, migrations), with seeded mock
  data. That found and fixed low-contrast text on the audit page, an unlabelled time-range select on analytics, and a badge that
  failed contrast in dark theme.
- **Product, Platform and Security pages redesigned.** A hero with the aurora, a picture for each feature (the fleet map, a
  network and a storage diagram, the sealed-cell pipeline, four ways in around one daemon), the feature lists as pills, and
  the same call-to-action band as the home page. The copy is unchanged apart from the new call-to-action lines. The sealed-cell
  pipeline no longer forces a sideways scroll on a phone.
- **Sign-in and marketing home.** The marketing home shows a picture of the real console (the fleet map, donut and load bars on
  example data) in place of a grey placeholder, with the aurora behind the hero and the second call-to-action row centred. The
  sign-in page has a faint fleet map behind the credentials card on wide screens. See `docs/merion/design/ux-bold.md`.
- **Dashboard redesign.** The hero graphic shows the real fleet (a node per VM in its state colour, running ones animated), a
  Fleet donut sits beside the charts, and the VM table shows live CPU and memory bars per running VM. A stopped VM is now drawn
  grey, not red (only a failed one is red). First-run guidance has an illustration and icons; the active sidebar item has a brand
  edge. See `docs/merion/design/ux-bold.md`.
- **Merion replay, history and home.** The replay has a scrubber (a marker per step coloured by outcome, play and pause, the
  current step in words, a signature chip). The history page shows audit phases and approval statuses as chips, and the Merion
  home shows the run as a four-step sealed-cell pipeline with a drop zone. Home, history and the audit/approval colours use the
  contrast-safe tokens. See `docs/merion/design/ux-bold.md`.
- **Merion session page redesign.** Two columns with the approval first; the 0 CONNECT proof is a seal that never claims
  "sealed" when no count was reported; the changeset diff has a proportional change bar and shows what is replayed next to what
  is only recorded; the model budget is a set of meters; the run is a timeline that words every outcome (a failed apply is
  Failed, not Held). The accessibility gate now fails a page that renders the error boundary, and the Deny button and the
  failed-apply text were fixed for contrast. See `docs/merion/design/ux-bold.md`.
- **Bold UX foundation (console).** Dark is now the default theme for a first visit (a stored choice still wins). New tokens (brand
  orange, shadow and glow scale, state text colours), a small set of primitives (`GlowCard`, `AuroraBackdrop`, `StatusPulse`,
  `AnimatedNumber`, `Donut`, `FlowLine`, `Illustration`) and a `/app/ui-kit` gallery. The dev mock now serves seed data, so pages
  and the accessibility gate see populated lists. With it the gate found and we fixed contrast failures in the VM cards and the
  dashboard percentages. No page is redesigned yet. See `docs/merion/design/ux-bold.md`.
- **Model budget status.** The session cockpit (`GET /v1/sessions/{id}/cockpit`, `merionctl cockpit`) now carries a `budget`
  object: calls and cost used against each cap that is set (24 hours, run, goal) and whether the next call would be refused.
  The console shows it as a "Model budget" card. It counts the same journal rows as the refusal. Read-only.
  It warns (`warn`, an amber line in the card) from 80% of a cap; `warn_at` in a budget sets another share, above 0 and at most 1.
  The warning never refuses a call.
- **Per-user model budgets.** `user_budgets` and `default_user_budget` in the operator's prices file cap one person's model
  calls and cost over a rolling 24 hours across every agent they run (`max_calls_per_day`, `max_cost_per_day`, `warn_at`).
  A call past the cap is refused with 429 naming the user, before anything is sent. A session with no `user_id` is not capped.
  The cockpit budget gets a `user` scope. See `docs/merion/design/model-budgets.md`.
- **Failed applies are visible and retryable.** An approved changeset that FluxVM could not apply now shows in the
  console's Merion session page as "Approved, but not applied" with the error and a Retry button
  (`POST /v1/approvals/{id}/retry-apply`, `merionctl retry-apply <id>`). A person asks for each retry; it checks the
  changeset's state first, so an applied one is not applied twice. Tested against a fake FluxVM only.
- **`decided_by` on approvals.** An auto-approval records `policy:<id>:v<n>`; the audit entry carries it too.
  A per-user cap of 120 auto-approvals per hour (all of a user's sessions) sits above the per-session 30.

### Changed
- Keep's plain FluxVM reads time out after 30 s (`ZYVOR_AGENT_FLUXVM_READ_TIMEOUT_SECS`, 1 to 600); creates, execs and
  snapshots keep the 180 s limit.
- `POST /api/vms/{name}/balloon` refuses a `balloon_mib` above the VM's configured memory with a 400.

## 0.4.0 - 2026-10-17

### Changed
- **Sign-in page.** It now uses the console's design tokens, so the dark theme works, the accent is the console blue,
  and the show-password button is a 44px target. The hint no longer prints the lab default login. Behind the card
  there is a slow aurora and a faded grid, and the card is frosted glass; the motion is off under reduced-motion.
  Looked at in a browser on a deployed host in light and dark at one desktop size, first and second step. The a11y
  gate (`npm run a11y`) was not re-run for the backdrop, the animation was not watched, and phone width was not seen.
- **Replay view and refusal rows.** The console's Merion session page has a Replay card: load the signed recording,
  see whether its signature is valid, scrub through the steps and download the JSON. The Fabric daemon proxies
  `GET /api/sessions/{id}/recording` (owner only) and `POST /api/recordings/verify`. A model call refused by a budget
  now writes its own `model.budget_refused` journal row. Console unit tests and the runtime suite pass; the replay
  card and the daemon proxy were not run against a live host.
- **UX pass.** Console: a skip link, one keyboard focus ring, one easing curve for hover and press, and a short page
  fade-in. Site: the same focus ring, selection tint and easing. Headings balance their lines on both. All motion is
  off under reduced-motion. Not reviewed page by page; signed-in console pages were not seen. Design:
  `docs/merion/design/ux-pass.md`.

### Added
- **Signed run webhook.** With `ZYVOR_AGENT_RUN_WEBHOOK` (https, or http for loopback) and
  `ZYVOR_AGENT_RUN_WEBHOOK_SECRET` set, one `run.finished` event is POSTed when a session first reaches a final status,
  signed like the approval webhook (`x-zyvor-signature: sha256=<HMAC-SHA256>`). The body names the run and its status,
  never the error, input or user. Best effort, two retries, lost if the runtime restarts with one queued (later releases spool events to disk; see Unreleased). Unit test
  with a local receiver. Design: `docs/merion/design/run-webhooks.md`.
- **Model-call caps per run and per goal.** In the operator's prices file, an agent budget can now carry `run` and
  `goal` limits (`max_calls`, `max_cost`) beside the daily ones. A run is one session; a goal is every session started
  for it (its steps and its planner). A call past the cap is refused with 429 before anything is sent, on both model
  paths. Off unless the file sets them. Unit tests with a local stub provider. Design:
  `docs/merion/design/model-budgets.md`.
- **Delegated versus autonomous, in the journal.** Every `egress.http` row now carries `identity`: `autonomous` (no
  credential), `delegated` (a person's own connection, with `acting_for` naming them) or `service` (a credential the
  operator holds for the whole host). A per-person OAuth credential can set `oauth.audience`, sent as `resource`
  (RFC 8707) so the provider can issue a token for one API. `identity` is also in the OTLP and recording allowlists.
  Unit tests with a local token server. Not RFC 8693 token exchange or sender-constrained tokens. Design:
  `docs/merion/design/on-behalf-of.md`.
- **Session recording.** `GET /v1/sessions/{id}/recording` returns a masked, ordered, Ed25519-signed bundle of a session's
  journal rows, events and approvals; `POST /v1/recordings/verify` checks one. Journal rows keep only the OTLP allowlist
  of scalar fields; event data and approval text are never included (events carry a length and SHA-256). Off unless
  `ZYVOR_AGENT_RECORDING_KEY` (32-byte hex seed) is set; each export is journaled with a count. Unit tests; the console
  replay view is not built yet. Design: `docs/merion/design/session-recording.md`.
- **MCP gateway and registry.** An operator registers tool servers (`PUT /v1/mcp/servers/{name}`: URL, optional vault
  credential, allowed tools, calls per minute); a cell calls `POST /v1/mcp/{server}` on the broker port. Only listed
  tools and the core MCP methods are relayed; each call is journaled by name (never arguments) and then goes through
  the ordinary egress broker, so host rules, DLP, taint, the write limit and approvals still apply. Unit tests and a
  local stub server; not a real MCP server. Design: `docs/merion/design/mcp-gateway.md`.
- **Write limit per session.** `sequence.max_writes` in an agent manifest or signed policy holds every brokered write
  past the Nth (any method but GET and HEAD) for a person's decision; the count is kept on the session. Off by default;
  the CONNECT proxy is not counted. Unit tests with a local stub upstream. Design: `docs/merion/design/sequence-policy.md`.
- **Timed auto-approve grants.** A changeset policy can carry `ttl_minutes` (1 to 1440); the runtime turns it into
  `expires_at`, and after that the policy approves nothing and a person decides. Clients cannot set `expires_at`. A
  policy without `ttl_minutes` behaves as before. Tested with unit tests only. Design: `docs/merion/design/auto-approve-changesets.md`.
- **Merion for Android (`integrations/android-merion`).** `merionkit` is a plain-JVM library for the `merion-approval-v1` protocol:
  the exact signed text, P-256 signing and verifying, and an API client; its tests read the runtime's own
  `docs/merion/mobile/test-vectors.json`. `app` is a small Compose app with an Android Keystore key (StrongBox when present, a
  biometric check per signature). `merionkit`'s 6 tests pass on JDK 17. The app module has never been built or run; no push, chat, goals or Done list yet.

- **Federation: one inventory across several Fabric daemons.** An admin registers peer daemons (`/api/federation/peers`);
  `GET /api/federation/overview` returns each peer's hosts and VM total, asked in parallel with a short timeout and per-peer
  isolation (a down peer, a refused token or a redirect shows in its own row). Host maintenance on a peer is forwarded with the
  caller's own bearer token, so the peer's RBAC decides; no stored admin credential. New **Federation** page in the console. Peer
  read tokens are held in memory (re-set after a restart). The web tests and 5 Rust tests passed (Rust on Linux, 2026-10-27); no real second daemon was used yet. Docs: `docs/federation.md`.

- **Slack and Teams approval messages.** Set `ZYVOR_AGENT_SLACK_WEBHOOK` and/or `ZYVOR_AGENT_TEAMS_WEBHOOK` (and optionally
  `ZYVOR_AGENT_CONSOLE_URL` for a link) and each new approval is posted there with its kind, subject, agent and id, never the
  agent's prompt or the request preview. Slack gets Allow and Deny buttons only when `ZYVOR_AGENT_SLACK_SIGNING_SECRET` and
  `ZYVOR_AGENT_SLACK_USERS` are set and the approval does not need a phone signature; the click
  (`POST /v1/chatops/slack/interact`, Slack signature checked, five-minute window) goes through the normal user-token decision path
  and only for the session's owner. Teams gets a card with a link, no buttons. Tested against fakes, not a real workspace.
  Design: `docs/merion/design/chatops-approvals.md`.

- **OpenTelemetry export (OTLP/HTTP, JSON).** Set `OTEL_EXPORTER_OTLP_ENDPOINT` (https, or http on loopback), and optionally
  `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_SERVICE_NAME`; every journal row is sent as an OTLP log record and every decided approval
  as a span, with one trace id per session. Only an allowlist of scalar fields leaves the host: never the error or output text, the
  approval prompt, a preview, a request body, or the subject (opt in with `ZYVOR_AGENT_OTLP_INCLUDE_SUBJECT=1`). Delivery is best
  effort through a bounded queue and never blocks a request. No new dependencies; gRPC and protobuf are not spoken. Tested against a
  local fake collector, not a real one. Docs: `docs/merion/design/otlp-export.md`.
- **Verify command and snapshot restore for the run report.** `verify_command` runs after an applied changeset and shows as a check.
  `snapshot_before_apply` snapshots the cell first; an operator can then restore it (`POST /v1/sessions/{id}/changesets/{cs}/restore`,
  confirmed, latest change only, never for end users). The report shows `undo_available` or `restored_from_snapshot`.
- `merionctl report <session-id> [--json]` prints the run report as text.
- **Model reply cache** (`ZYVOR_AGENT_MODEL_CACHE_SECS`, off by default) for the use-case `model` step: per person, in memory, never across
  people, and only while the vault and the first-use approval still allow the endpoint.
- **Prices and per-agent budgets for model calls.** `ZYVOR_AGENT_MODEL_PRICES_FILE` adds `cost` to `GET /v1/model-usage` and a rolling
  24-hour call and cost budget per agent (429 before anything is sent). The `model_socket` path now journals `model.call` rows.
- **Failover for the agent's `model_socket`.** `model_socket.fallback_chain` names the same operator-written chain; the egress
  broker retries the agent's chat call against it on a connect error, 429 or 5xx, each attempt through the full policy and vault
  path. Docs: `docs/merion/MODEL.md`.
- **Run report.** `GET /v1/sessions/{id}/report` says what a session did, what the host actually checked (exit code, every file
  kept, the applied changeset is the approved one, the service accepted the request), what it did not check, what is still
  waiting, and what can be undone: nothing to undo, applied with no automatic undo, unknown, or cannot be undone (it left the
  cell). Built only from approvals, the journal and receipts; an agent's own claims are never counted. Design:
  `docs/merion/design/run-report.md`.
- **Model fallback chains.** A use case's `model` step may name an operator-written chain (`fallback_chain`,
  `ZYVOR_AGENT_MODEL_CHAINS_FILE`); on a connect error, 429 or 5xx the host tries the next endpoint, each one vault-checked and
  approved by a person on first use, with a circuit breaker and `model.failover` journal rows. `GET /v1/model-usage` sums calls,
  failures, tokens and latency per endpoint. Design: `docs/merion/design/model-gateway.md`.
- **Auto-approve policies for speculate (off by default).** An operator can set a bounded policy per user and agent
  (`/v1/users/{id}/changeset-policies/{agent}`); a changeset inside it is approved and applied without a click, journaled with
  the policy id and version. Operator-only writes, per-session hourly cap of 30, and a required phone signature always wins.
  See `docs/merion/design/auto-approve-changesets.md`. End-to-end checks are now 85.

### Changed (breaking)
- **Keep is now Merion in every identifier.** Wire and config names moved: `X-Keep-*` headers are now `X-Merion-*` with **no compatibility**
  (a client still sending the old header is ignored); `merion.policy.yaml`; `.merionpack.json` (`merionpack/1`; saved `.keeppack.json`
  bundles are refused); `/app/merion`, `/merion`, `/api/merion/status`; audit actions `keep.*` → `merion.*` for new rows. `MERION_*` env
  vars win and `KEEP_*` still work as a fallback. Swift: Keychain services `dev.zyvor.merion.*` (old items are read once and moved), iOS bundle id
  `dev.zyvor.merion.phone` (**phones must re-enroll**), `MerionKit`, `MerionPhone`. Helm: chart `charts/zyvor-merion`, values key `merion:`, label
  domain `merion.zyvor.dev` (**a new release**; move values from `keep.*`). AG-UI `CUSTOM` event names stay `keep.*` unless the caller sends
  `forwardedProps.eventNames: "merion"`.
  Also renamed: the browser network identity `keep-browser/{tenant}/{session}` → `merion-browser/…` (match it in any FluxVM policy), and the HMAC label that
  derives user-token signing keys from the operator token, so **user tokens minted from the operator token stop verifying and must be reissued** (an explicit
  `ZYVOR_AGENT_USER_TOKEN_SECRET` is unaffected).
- **One approval signing format.** The host verifies only `merion-approval-v1` (the first line of the signed text); `keep-approval-v1` is refused and `sign.formats` is gone. **Phones and clients built before the rename must update** and sign `merion-approval-v1`. The SDK reference phone, `MerionKit` and the test vectors (`cases`, no `cases_merion`) follow.

### Added
- **Auto-approve, stage one (dry run).** `ZYVOR_AGENT_CHANGESET_POLICY_DRYRUN_FILE` names an operator policy file; each speculate then journals
  `changeset.policy.dry_run` saying whether the policy *would* have approved the changeset, and why not. It never decides: the approval stays pending.
  The evaluator (`changeset_policy.rs`) matches on what FluxVM measured (paths, kinds, file count, size from `staged`, exit code), refuses tainted
  sessions, unstaged changes, egress, non-replayable side effects and unknown change kinds, and keeps a deny floor (`.ssh`, `.pem`, `.key`, `.env`,
  dotfiles) that a policy can extend but not remove. `Changeset` now deserializes `staged`. Design: `docs/merion/design/auto-approve-changesets.md`.
- **Keep: speculative execution behind an approval.** `POST /v1/sessions/{id}/speculate` runs a command in an isolated
  copy of the cell and opens a `changeset` approval carrying the diff. A person's approve makes FluxVM approve then apply;
  a deny rejects it. The agent cannot approve. `paths` is required (FluxVM needs existing guest directories for a VM).
  `merionctl speculate` / `merionctl decide`, a diff view in the console's Keep session page, and e2e coverage against the
  FluxVM stub. Run live against a real FluxVM microVM on KVM: speculate, approve (apply) and deny (reject), checked inside the guest.
- **Keep: FluxVM credential grants.** `/v1/sessions/{id}/grants` (POST, GET, DELETE) forward to FluxVM's broker, only for
  credentials whose Keep limits a grant can keep: an `Authorization` header, no approval, method, path or per-user limits,
  hosts inside the credential's host. The secret is sent once and never returned or audited.
- **`fluxvm-client`:** `Idempotency-Key` on create and delete, fork, snapshot, restore, snapshot list and delete,
  `?ready=exec` timing, guest exec `policy` with the guest's `enforcement` result (Keep's `process_confined` helper refuses a result without full enforcement; no Keep route calls it yet
  when the guest did not enforce what was asked), balloon and PSS memory, CD-ROM eject, and `BackendKind::Vz`.
- **`fabricctl live-fork`, `fabricctl memory`, `fabricctl balloon`** and the fabricd routes behind them
  (`POST /vms/{name}/live-fork`, `GET /vms/{name}/memory`, `GET|POST /vms/{name}/balloon`). Balloon is Beta: FluxVM lists
  it as not live-verified. `live-fork` needs the `flux-vm` backend on the KVM engine; the existing
  `POST /vms/{name}/fork` is a separate disk clone.
- **Demos:** `scripts/record-demos.sh` and `scripts/demo/cast.py` render real command runs (and clearly labelled
  illustrative replays) to GIF, MP4 and WebM under `docs/assets/demos/`. `docs/use-cases.md` says which part to use for
  which problem. `docs/FLUXVM-FABRIC-BOUNDARY.md` lists every FluxVM route Fabric uses and whether it was run live.
- **Design note:** `docs/merion/branching-design.md` explains why Keep sessions are not branched with fork yet.

### Fixed
- The website build failed with "Can't find any doc with ID keep/KEEP": the docs category now points at `merion/MERION`.
- `scripts/lib/deploy-common.sh` printed `s: unbound variable` after every deploy.
- The website lockfile no longer carries the Trivy findings (`tinypool` is overridden to 2.x).
- `zyvor-fabricd` registered `POST /vms/{name}/fork` twice during one commit window on `main`, which panicked at
  startup; the new route is `/vms/{name}/live-fork`.

## 0.3.0

### Changed
- **`zyvorctl` is now `fabricctl`.** The Fabric CLI binary, its Rust crate (`backend/fabricctl`), the bash completion
  (`/etc/bash_completion.d/fabricctl`), the CI workflow and the docs use the new name, matching the product and `merionctl`.
  There is no `zyvorctl` alias. `make install`, `scripts/install.sh`, `setup.sh`, `scripts/dist-install.sh`,
  `scripts/deploy-remote.sh` and the uninstallers remove a leftover `zyvorctl` and its completion. The Python SDK
  package and its console script are renamed too (`import fabricctl`, command `fabricctl`), which breaks existing
  imports. Environment variables (`ZYVOR_FABRIC_URL`, `ZYVOR_FABRIC_TOKEN`, and the `FABRIC_*` fallbacks) are unchanged.
  If branch protection requires the old `zyvorctl` CI check, repoint it to `fabricctl`.
- **`fabricctl` finds a TLS daemon without `--server`.** With no `--server`, `ZYVOR_FABRIC_URL` or `FABRIC_URL`, it tries
  `https://localhost:9095` when that port answers a plain-HTTP request like a TLS listener does (a default install serves
  self-signed TLS there), and otherwise uses `http://localhost:9095` (the Docker config). The detection sends no
  credentials and does not touch certificate validation. Before, the plain-`http` default failed against a TLS daemon with
  `invalid HTTP version parsed`. An explicit server is used as given.

### Fixed
- **Use-case cells were not confined on the host.** The runtime looked for the guest's default gateway right after
  creating the cell, before the guest had booted, and skipped the network policy without saying so when it found none,
  so the cell ran with FluxVM's default-allow policy (seen on a lab host: `default_allow: true` for a running cell).
  A use-case cell needs no IP networking, so it now gets a deny-all policy applied by the host, needing no gateway,
  and the run fails closed and deletes the cell if the policy cannot be applied. The "0 CONNECT" a run reports counts
  connections through the egress broker; it is not, by itself, evidence that the cell had no network.
- **A use-case run left its cell alive for 30 minutes.** The run's session stayed "Running" and its cell held
  memory until the sandbox's own lifetime ended, so a busy host filled with idle cells (a lab host stopped answering
  after about 25 runs in 35 minutes). A finished run now ends its session and the terminal-session cleanup loop
  deletes the cell at once; a cell frozen for touching the network is kept for inspection.

### Added
- **Seven more everyday use cases**: `payslip-text`, `kindle-highlights`, `android-call-log`, `insurance-claim-mail`, `takeout-my-activity` (each with a synthetic sample, asserted in `demos-ci.sh` from the real engine's output) and the OCR photo packs `fuel-receipt-photo` and
  `school-fee-receipt-photo` (the fuel pack tested on a generated image; school-fee deploys only). The Kindle ranking first put the `==========` separator above the books; it now reads the title line before each clipping. Catalogue and gallery groups updated.
- **`scripts/merion-chat.py`, a small web chat for a Keep agent over AG-UI.** One static page and one proxied route: the token stays server-side, the agent is fixed by `--agent`, `127.0.0.1` only, foreign Host/Origin refused. Streams the reply, starts a new thread when the agent finished the last, shows approval
  requests as notices and cannot approve. 8 proxy tests, a `demos-ci.sh` check, and the page driven in a real browser. `merion-demo-local.sh` now deploys `echo-agent` (so the chat works out of the box) and always does an incremental build, so it never runs a runtime older than the checkout.
- **`echo-agent`**, an agent with no model, credentials or network, to try `POST /v1/agui` end to end; AG-UI now also passes on events an agent emits with `ctx.emit` as `CUSTOM` `keep.event`. Docs record a real-host finding: agent sessions need IP
  networking on the host (`ZYVOR_AGENT_EGRESS_ADVERTISE_HOST` or tap+netns); on the use-case-only lab host the run ended with the runtime's refusal delivered as a valid `RUN_ERROR`, so only AG-UI's error path is verified on a real cell.
- **`scripts/merion-watch.sh`, page-change tracking with no new server capability.** Fetches a public page on the user's own machine (http/https, 2 MiB, 30 s, no credentials in the URL), reads it with a use case in a cell, and
  reports the runtime's own diff against the last run: BASELINE, UNCHANGED, or CHANGED with the lines (exit 3), `--match TEXT` to alert only when text newly appears, `--notify`, and escalation to exit 4 after repeated failures.
  Tested against a real runtime in `demos-ci.sh` (127 checks); cron, launchd and notifications not run. Recipe in `docs/merion/RECIPES.md`.
- **`POST /v1/agui`, an AG-UI endpoint over Keep sessions.** A chat client that speaks the AG-UI protocol can start an agent in a sealed cell and stream its events; later messages on a thread steer the same session. Through
  the same session code as `/v1/sessions`, so scopes, quotas and tenancy apply (a user token needs `run`; threads are per user). **It cannot approve or deny anything**: an approval request is shown as a `CUSTOM` event and is decided on
  the user's device. The stream is validated against the official `@ag-ui/core` 1.0.0 schemas in `demos-ci.sh` (129 checks) with 8 unit tests and authz tests; no tool-call or state events yet, and not tried with a real chat client.
  `model-agent` also accepts `input.message`. See `docs/merion/AGUI.md`.
- **`merionctl init <name>`**, a one-command start for a new use-case pack: scaffolds a valid pack (rules, a synthetic sample, a README) from `docs/merion/pack-template`, refuses to overwrite and refuses bad names. Tested in `demos-ci.sh`: the scaffold
  deploys and passes its own sample with no edits.
- **`scripts/merion-demo-local.sh`, a two-minute local demo that is honest about what it is.** Starts the FluxVM simulator (`agent-runtime/tests/sandbox_stub.py`) and the runtime on loopback with no KVM, Docker or root, mints a 1-day
  user token and prints how to try a use case and how to connect Solvor. It is **not sealed**: the simulator marks its sandboxes `simulated`, and the runtime then reports `badge.evidence: "simulated"`,
  `badge.sealed: false` and an honesty line that starts `SIMULATED, not sealed` (never the software-test wording). Solvor shows an amber "Simulated, not sealed" pill instead of the proof pill, the console shows a warning,
  and `merion-demo.sh` says so. Tested: runtime unit tests for the badge, a demos-ci check that every simulator run is labelled, a KeepKit test (55 tests) and `merion-demo-local.sh` run end to end on a Mac.
- **`scripts/merion-up.sh`, a one-command Keep host.** Run on a Linux machine: preflight (Linux, x86_64, KVM, systemd, memory, disk, tools; refuses honestly), FluxVM check
  or `--install-fluxvm` (experimental, from source), the Keep runtime via the new `deploy-merion.sh local`, the cell template, then a scoped 1-7 day user token and the exact Solvor
  settings. `deploy-merion.sh` gains a `local` target and no longer requires fabricd. Tested with fake facts and a fake curl (6 checks); not yet run on a clean machine.
- **Bank operations packs.** Six declarative packs for a bank's operations teams: `neft-rtgs-returns`,
  `nach-return-report`, `recon-exceptions`, `upi-dispute-mail`, `loan-sanction-letter` and `rbi-circular-brief`, each
  with a README and (except the two PDF ones) a synthetic sample, plus `docs/merion/BANK-OPERATIONS.md`. Declarative, so
  no runtime change; extractive, with no OCR and no compliance claim.
- **OCR for photos and screenshots.** A new `ocr` extractor reads `.png`, `.jpg` and `.tif` with `tesseract` (English) inside the cell, and two packs use it: `receipt-photo`
  and `bill-photo`. The `node22-agent` template gains `tesseract-ocr`; a template baked earlier refuses an image run with a clear message instead of failing. Quality depends
  on the picture (check amounts against the original); scanned PDFs, HEIC and other languages are not read. Verified with real tesseract through the runtime (a generated
  receipt image and a blank one), not yet in a real FluxVM cell.
- **Solvor**, the Mac app, (`integrations/macos-keep`): a native SwiftUI client. `KeepKit` (API client, Keychain token store, Secure Enclave approval
  signing checked against the runtime's test vectors, secret scan, folder rules, pack catalogue; 33 unit tests, 4 live tests passed against a real
  host) and the app (use cases, runs and compare, approvals, watch folders, menu bar, Services entry, Shortcuts intent, `keep://`). Ad-hoc signed,
  local build only. Verified: connect and list, the client against real cells, and a watched folder running a file end to end; the Shortcuts/Siri
  intent, Services entry, menu bar and URL scheme are built but not exercised. Redesigned with the Zyvor mark, a generated app icon, Liquid Glass on
  macOS 26 and system-accent buttons. **Read an email from the browser** (on click, with a redaction preview; the `.eml` pipeline and routed packs ran in
  real cells; the Apple Events reader is not verified against a real webmail page) and **Talk to Solvor** plus Siri App Shortcuts (voice can never approve,
  deny, send or delete; microphone, Speech, Translation and Siri not run here). 54 unit tests. `docs/merion/MACOS-APP.md`.
- **Eighteen developer-tool, browser and desktop-app use cases**, plus **recipes** for calling Keep from Siri Shortcuts, macOS,
  Windows and other agents. Packs: `github-prs`, `github-issues`, `github-actions-log`, `dependabot-alerts`, `git-log-digest`,
  `xcodebuild-log`, `xcode-crash-log`, `vscode-extensions`, `vscode-settings-audit`, `bookmarks-digest`, `browser-history-takeout`,
  `mac-apps-inventory`, `mac-launch-items`, `windows-services`, `windows-scheduled-tasks`, and three Excel sheets
  (`sales-register-sheet`, `inventory-sheet`, `attendance-sheet`); `chat-export-digest` now also reads WhatsApp's iPhone
  export layout. Declarative and extractive, no runtime change. GitHub, `git log`, `launchctl` and `system_profiler` samples follow
  real output; the others follow documented layouts and are not verified against a real export. `docs/merion/RECIPES.md` documents
  the two calls (run a use case, read the artifact) with a Shortcut, a macOS script, a PowerShell script and webhook triggers.
- **Four office use cases.** `receivables-ageing` and `reimbursement-claims` (from a mail export), `po-line-items` (a PO as
  text) and `employee-ledger` (a CSV), for the paperwork around invoices, POs, staff and claims. Extractive; they list and
  count, and are not books of account, tax validation or payroll.
- **Eight Mac and Windows use cases.** Packs for files exported from those machines: `mac-system-report`,
  `homebrew-audit`, `mac-log-triage`, `mac-update-history`, `windows-systeminfo`, `windows-hotfixes`,
  `windows-installed-software` and `windows-event-log`, each with a README and a sample. Declarative, extractive, no runtime
  change; run live in real cells with `0` outbound connections. The macOS samples follow real command output; the Windows
  samples follow the commands' documented layouts and are not verified against a real Windows export. Serial numbers, host
  names and IP addresses are not echoed. Keep does not connect to or drive the machine.
- **Eight phone-user use cases.** Packs for what a person exports from a phone: `chat-export-digest`,
  `bank-sms-ledger`, `card-statement`, `calendar-week`, `contacts-audit`, `travel-itinerary`, `subscription-finder`
  and `receipt-pdf`, each with a README and (except the PDF one) a sample. Declarative, so no runtime change; they are
  extractive, and one-time codes are not echoed. Run live in real cells with `0` outbound connections. They are listed
  in `docs/merion/SCENARIOS.md` and on the phone-makers page of the GitHub Pages site. Photos and screenshots are not
  covered (no OCR).
- **Keep for phone makers, pictured.** A `/keep/phones` page on the GitHub Pages site (architecture, a user's day
  with a phone mock-up, the phone-signed approval handshake, per-user isolation, the measured benchmark, and a
  built / reference / not-built status list) and five diagrams in `docs/assets/merion/` that the docs embed too.
  `VENDORS.md`, `TENANCY.md` and the mobile guide now show them, and `VENDORS.md` states that phone-signed
  approvals have not yet been run with a waiting agent on a real cell. The Zyvor website is not changed.
- **`scripts/merion-live-tenancy.sh`**: two users, a phone-signed approval and the reference gateway against a
  live shard in real cells (29 checks pass on the lab host).
- **A blueprint and a reference gateway for phone vendors.** `docs/merion/VENDORS.md` (architecture, who runs
  what, what to claim and not claim, questions for counsel), `reference/vendor-gateway` (vendor login in,
  placement by region, scoped user tokens, device enrolment behind a strong login, push relay with adapters,
  per-user rate limit, usage rollup; 12 tests, no dependencies), `scripts/merion-bench.sh` (cold-start and
  concurrency, with a memory guard; first numbers from a lab host are in the doc), and Simplified Chinese
  strings for the navigation, headings and buttons of the Keep pages.
- **The model is the vendor's choice.** A manifest's `model_socket` now works: agents call
  `ctx.model.chat()` (an OpenAI-compatible endpoint, through the egress broker with the vault credential),
  and OpenAI-compatible CLI agents are pointed at it. Deploy checks the URL and that the credential is
  granted. Recipes for Qwen, DeepSeek, GLM and local servers, and a `model-agent` example pack.
  Docs: [MODELS.md](docs/merion/MODELS.md).
- **Phone-signed approvals.** The operator enrols a phone's public key per user (ECDSA P-256 as Android
  Keystore holds it, or Ed25519); the phone signs an exact text naming the approval, the decision, a digest of
  the planned action and a server challenge, and the runtime refuses any decision whose signature does not
  verify (flipped, replayed, forged or late). Mandatory per credential or globally for user tokens. Approvals
  push to each device through a vendor-run relay. Node reference client `keep-phone`, cross-language test
  vectors. Docs: [docs/merion/mobile](docs/merion/mobile/README.md).
- **Many users on one Keep shard.** Operator-minted, per-user, stateless **user tokens**
  (`POST /v1/user-tokens`, scopes `read` / `run` / `approve`, revocable per user) reach only that
  user's sessions, approvals, artifacts and audit rows; everything else is 403 by default and
  another user's objects are 404. Per-user quotas (429) and `GET /v1/usage`, `GET /v1/inbox`.
  fabricd now filters approvals and audit by session ownership for non-admins and adds
  `POST /api/agent-tokens`. Docs: [TENANCY.md](docs/merion/TENANCY.md).
- **`scripts/merion-live-scenarios.sh`** runs the built-ins, the scenario packs, batch, zip, a webhook trigger and
  history against a live runtime in real cells (18 checks).
- **The cell template and seven scenario packs, in the repo.** `agent-runtime/templates/node22-agent/`
  (Ubuntu 24.04, Node 22, poppler, the guest agent) with a one-command bake,
  `./scripts/merion-bake-node22-agent.sh` (`--dry-run` shows what is missing). New use-case packs under
  `examples/merion-agents/`: `status-page-watch`, `mailbox-triage`, `api-facts`, `expense-sheet`,
  `nda-review`, and two model-assisted ones, `invoice-model-brief` and `meeting-notes-model`. Docs:
  [SCENARIOS.md](docs/merion/SCENARIOS.md).
- **Model-assisted use cases.** A use case can declare one `model` step: after the cell
  extracts the text, the host sends it to a single OpenAI-compatible endpoint and adds the
  reply to the artifact. The cell stays offline (0 CONNECT); the vault decides whether the
  endpoint is reachable, the first use needs an out-of-band approval, every call is audited
  (sizes and a digest, never the text or the key), and the reply is sanitised. New
  `GET/DELETE /v1/model-grants`, `merionctl grants`. Docs: [MODEL.md](docs/merion/MODEL.md).
- **More Keep file types and rules.** Use cases can read `.docx`, `.xlsx` (first sheet),
  `.html`, and `.eml` / `.mbox` (fixed Node scripts run in the cell), and a zip upload fans
  out to one cell per accepted file. New rules: `regex_extract` (linear-time `regex`),
  `json_path`, `table`. A scanned PDF now says plainly that Keep does no OCR. Docs:
  [PACKS.md](docs/merion/PACKS.md).
- **Keep triggers and batch.** `POST /v1/demos/{id}` takes several files (one cell each,
  one `batch_id`, 207 when some fail). Signed webhook triggers
  (`POST /v1/triggers/{id}/hook`) and watched-folder triggers (under
  `ZYVOR_AGENT_WATCH_ROOT`) start a use case without an upload. `merionctl run` takes
  several files and `merionctl trigger list|add-webhook|add-folder|rm|fire`; the console
  uploads several files and has a Triggers tab. Docs: [TRIGGERS.md](docs/merion/TRIGGERS.md).
- **Keep run history.** Artifacts can carry `ttl_seconds` (hidden at once, swept on
  the next write); `GET /v1/artifacts` filters by `use_case` and `since`;
  `GET /v1/artifacts/{a}/diff/{b}` returns a line diff of two runs. The approval
  webhook also sends `run.finished` / `run.failed`. New `merionctl`
  `list | run | artifacts | diff | audit | approvals`, fabricd `GET /api/artifacts`
  and `/api/artifacts/{a}/diff/{b}` (admin), and a console page at
  `/app/keep/history` (Runs with diff, Audit with the hash-chain check, Approvals).
- **Keep use cases you build yourself.** A declarative `pack.json` (an extractor
  plus bounded summary rules, no code) is deployed from the console
  (`/app/keep` → **Deploy your own use case**) or with `merionctl deploy`;
  TypeScript agent packs deploy in one command, signed with Node's Ed25519
  (byte-compatible with `keep_sign_policy`). New `merionctl bundle` / `doctor`,
  console **Deploy an agent pack**, `POST /v1/demos` + `DELETE /v1/demos/{id}`,
  `GET /v1/merion/status`, fabricd `POST /api/packs` (admin, signed bytes forwarded
  untouched). Docs: [PACKS.md](docs/merion/PACKS.md),
  [Tutorial 19](docs/tutorials/19-build-your-own-use-case.md).
- **Six more one-click use cases**, table-driven: contract clauses, security
  questionnaire, meeting actions, log triage, SBOM summary, CSV cleanup (with
  spreadsheet-formula neutralisation). `GET /v1/demos`, `POST /v1/demos/{id}`,
  `./scripts/merion-demo.sh`. Docs: [demos/README.md](docs/merion/demos/README.md),
  [Tutorial 18](docs/tutorials/18-merion-use-cases.md).
- **`./scripts/deploy keep user@host`.** Installs Fabric and the Keep runtime on a
  host that already runs FluxVM, registers only the author's public signer key,
  and smoke-tests the CSV cleanup (the PDF demos also need pdftotext in the template).
- **Demos e2e in CI** (`agent-runtime/tests/demos-ci.sh`) against the real runtime
  and the FluxVM stand-in.

### Fixed
- `deny_udp` is carried through the driver-core `VmNetworkPolicy` (the fluxvm
  driver stopped compiling once the client gained the field) and is part of the
  policy fingerprint.
- The Agent Runtime `sessions` job passes again: `session-ci.sh` no longer collides
  with the default CONNECT proxy port and the FluxVM stand-in answers the guest-agent
  ping the runtime now sends. Keep workflow clippy passes (`browser::driver_call`
  visibility).

### Added (earlier)
- **Keep Browser 0.3.** Split-sight `agent_paused_reason`, origin taint lattice,
  trajectory-as-code (`browse-script` artifact), goal-bound tabs, honesty badge,
  profile inspect, SNI-identity label. Docs: [BROWSER-0.3.md](docs/merion/browser/BROWSER-0.3.md).
- **Keep host eBPF via FluxVM (no PacketWolf).** Confinement posts
  `deny_udp` + gateway-only ports + deny metadata/DNS CIDRs; cockpit shows
  `egress_connects` + FluxVM `drop_reasons`; `ebpf_deny` freezes the cell.
  Docs: [confine.md](docs/merion/confine.md).
- **One-click PDF → brief demo.** Pack `examples/merion-agents/pdf-brief/`,
  `POST /v1/demos/pdf-brief`, fabricd `/api/demos/pdf-brief`, console
  `/app/keep` **Brief this PDF**, `./scripts/merion-demo-pdf.sh`. Expect 0 CONNECT.
  Tutorial: [17-keep-pdf-brief.md](docs/tutorials/17-merion-pdf-brief.md).
- **Brokered Keep browser (Chromium + Playwright a11y).** Guest `browser-agent`
  template with loopback CDP `:9222` + driver `:9230`; MCP `browser_*` tools;
  `POST …/browser/fill-secret`; `merionctl browser tabs|shot`; policy `browser:`
  block; bake + CI smoke scripts. Docs: [DRIVER.md](docs/merion/browser/DRIVER.md).
- **Keep 0.2 soft scaffold follow-through.** Cockpit/vault read FluxVM
  `GET /v1/security/capabilities` for `snp_launch_verified` /
  `tdx_launch_verified`; user-held complete fail-closes until verified, then
  grants a vault lease via key-broker stub (wrapped disk key still not
  implemented). Browser screencast WS + screenshot links on cockpit;
  fabricd proxies screencast (`/ws/sessions/{id}/browser/screencast`) and
  vault user-held routes; `scripts/merion-bake-browser-agent.sh`.
- **Keep guest vsock fix (lab).** Musl-static `fluxvm-guest-agent` in `node22-agent`
  image (glibc host binary failed with `GLIBC_2.39 not found`); QEMU and
  Firecracker (`node22-fc` flat rootfs) guest vsock healthy.
- **Vault software unwrap ceremony.** Optional `ZYVOR_AGENT_VAULT_UNWRAP_REQUIRED=1`
  with `POST /v1/vault/unwrap-tokens`, `POST /v1/vault/unwrap`, `GET /v1/vault/status`
  (`secret_backend: host-env` honesty). `merionctl unwrap-token|unwrap|vault-status`.
- **Keep console browser listing.** `/app/keep/:sessionId` polls tab listing;
  fabricd proxies `GET /api/sessions/{id}/browser/view`.
- **Keep 0.1 pilot gate.** Live FluxVM e2e requires a registered agent template
  (no soft-pass); `./scripts/merion-pilot-gate.sh` runs happy + deny paths and
  archives logs under `docs/merion/pilot-runs/`; console Keep view at
  `/app/keep/:sessionId` (goal → evidence → approval → outcome); fabricd proxies
  `GET /api/sessions/{id}/cockpit`. Non-broker approvals can be decided after a
  session ends. Docs: [docs/merion/PRODUCTION.md](docs/merion/PRODUCTION.md),
  `docs/merion/STATUS.md` (since removed).
- **Signed agent deployments in Keep mode.** `POST /v1/agents` requires
  `X-Merion-Manifest-Signature` over the exact JSON body when
  `ZYVOR_AGENT_MERION_MODE=1`; `merionctl create --signature` / `policy sign agent.json`.
- **Keep packaged agents (infra, migration, deploy).** Goals/plans/artifacts API
  (`/v1/goals`, `/v1/artifacts`, advance → `/v1/approvals`); cockpit `active_goal` /
  `recent_artifacts`; shared `_fabric` client + `fabric-api` credential/policy
  recipes; packs `infra-ops`, `migration-op`, `deploy-op` under
  `examples/merion-agents/`; demo `./scripts/merion-pack-demo.sh`. Docs:
  [docs/merion/goals](docs/merion/goals/README.md), Tutorial 16 appendix, STATUS.
- **Keep 0.1 live proof.** Fail-closed Keep mode (`ZYVOR_AGENT_MERION_MODE=1`) requires
  trusted policy signers at startup and refuses unsigned `merion.policy.yaml` updates;
  `CredentialVault::authorize_resolve` allowlists host/method/path/user before
  host-env secret injection; operator browser live view
  (`GET /v1/sessions/{id}/browser/view`, `/keep/browser`); cockpit reports
  `evidence_class: software-test` and measured `security_profile`; lab gate
  `./scripts/merion-live-lab.sh` / `MERION_E2E_FLUXVM=1 ./scripts/merion-e2e.sh`.
  Product page at console `/keep`. Docs: [docs/merion/PRODUCTION.md](docs/merion/PRODUCTION.md),
  [Tutorial 16](docs/tutorials/16-merion-workstation.md).
- **Inner containment, always-on workstations and a browser tab view.**
  `inner_container: strict` runs the worker unprivileged in a bubblewrap container
  (fails closed); `persistent: true` plus `PUT /v1/workstations/{agent}/{user_id}`
  keeps a user's session running with backoff restarts; `browser_port` plus
  `/browser/view` give operators a read-only live tab listing; screenshot +
  read-only screencast (`WS …/browser/screencast`) via FluxVM CDP bridge (input
  takeover not implemented).
- **Confidential VMs when the host has them.** `confidential: auto|required` asks
  FluxVM (`feat/sandbox-resources`, `GET /v1/host/confidential`) for a
  hardware-encrypted sandbox and falls back to a normal VM (`auto`) or refuses
  (`required`), recording the outcome on the session. Launch on SEV-SNP/TDX hardware
  is not implemented yet, so today `auto` always falls back.
- **Agent containment.** `confinement: strict` drops all sandbox traffic except to
  the egress broker and proxy (FluxVM eBPF policy, fails closed); approvals are
  pushed to `ZYVOR_AGENT_APPROVAL_WEBHOOK` (HMAC-signed) so a person sees them,
  and a credential can require a per-request `send`/`purchase` approval; per-host
  `egress_rules`, `dlp` secret scanning, and per-session `taint` (tainted sessions
  need approval to write and cannot be auto-allowed by Sentinel;
  `POST /v1/sessions/{id}/untaint`). `fabric-agent deploy` has flags for each.
- **`fabric-agent deploy` flags for the newer manifest fields** (egress mode, home
  volume, per-user home, sandbox size, skills) and `user_id` in the SDK types.
- **Per-user agent VMs.** `home_volume.per_user` gives each `user_id` its own volume
  and its own one-at-a-time session slot, so one deployed agent serves many users;
  `resources` sets vCPUs and memory per sandbox (FluxVM `feat/sandbox-resources`,
  operator ceilings `ZYVOR_AGENT_MAX_VCPUS`/`_MAX_MEMORY_MIB`). Volumes still have no
  size quota.
- **HTTPS CONNECT proxy for browsers.** Sandbox browsers reach the internet through
  the same allowlist, `ask`/`sentinel` review, private-network gate and journal as
  brokered requests (`ZYVOR_AGENT_PROXY_LISTEN`, default `:18083`), and
  `agent-runtime/templates/browser-agent` is a Debian + Node + Chromium template
  recipe. Only effective for guests with no direct route out.
- **Sentinel egress review.** `egress_mode: "sentinel"` has an operator-configured
  reviewer model (`ZYVOR_AGENT_SENTINEL_URL`, `_MODEL`) screen requests to unlisted
  hosts before an operator is asked. It can deny, or escalate to the existing
  approval flow (which is also what happens on any error or when unconfigured); it
  can release a single request only with `ZYVOR_AGENT_SENTINEL_CAN_ALLOW=1`, and
  never grants a session-wide approval. Verdicts are journaled.
- **Agent skills with scoped mounts.** Immutable, content-addressed skill bundles
  (`/v1/skills`, `zyvorctl skill`) that agents pin at deploy time via manifest
  `skills` and mount per session: base skills at `/opt/zyvor/skills`, scoped skills
  at `/opt/zyvor/skills-scoped` only when the operator's
  `ZYVOR_AGENT_SKILL_SCOPES_FILE` policy allows the agent's `skill_scope`. The
  daemon proxies `/api/skills`.
- **Persistent agent home volume.** A manifest `home_volume` mounts a named FluxVM
  volume (default `/home/agent`) that survives sandbox replacement and new agent
  versions. It needs a QEMU-backed FluxVM template, `max_concurrent_sessions: 1`, and
  no warm pool or idle hibernation; a second session while the volume is attached
  gets `409`. Requires FluxVM sandbox volumes (`zyvorai/fluxvm` `feat/sandbox-volumes`).
- **Agent approvals and a tamper-evident action journal** in the agent runtime.
  Approvals now carry a `kind`, `subject`, and `planned_action`; approvals and
  brokered egress calls are appended to a SHA-256 hash-chained `audit.jsonl`
  (`GET /v1/audit`). Agents can opt into `egress_mode: "ask"`: a request to a host
  outside the allowlist is held while an operator approves it once or for the
  session (`zyvorctl approval approve --scope session`), and is refused on denial,
  timeout, or session end. The daemon proxies `/api/approvals` and
  `/api/audit/agent-actions`; `zyvorctl approval` and `zyvorctl agent-audit` read
  them.
- **AI Workloads are Beta on a single cluster** (multi-site HA store stays
  Preview; this is not GA). The control plane now
  records revisioned rolling, canary, and blue/green rollouts; content-addressed
  model jobs with format scanning and derived artifacts; hierarchical gateway
  request and token windows, plus in-flight stream caps; optional HTTPS or mTLS to
  replicas; batch jobs that stay queued until a ready replica is claimed; GPU
  temperature and ECC filters on reported fields; an HMAC secret file; inference JWTs
  whose audience is `fabric-inference`; a Janus inventory path that does not call
  the NVIDIA driver (`FLUXVM_AI_JANUS_URL`, optional `FLUXVM_AI_JANUS_API_KEY`);
  an admission webhook that stays off until enabled; key rotation with an overlap; deploy-hour policy;
  a token-budget alert; and a SHA-256 audit chain. `highest_throughput` and
  `lowest_failure` are Maglev strategies. Terraform can manage an AI site.
  Known runtimes (vLLM, TensorRT-LLM, Triton, llama.cpp, TEI) launch by default;
  `FLUXVM_AI_DENY_RUNTIMES` blocks a name and `FLUXVM_AI_ALLOW_RUNTIMES` is an
  optional strict allowlist. One process is one Raft voter when `FLUXVM_AI_RAFT_ID`,
  `FLUXVM_AI_RAFT_PEERS`, and `FLUXVM_AI_RAFT_TOKEN` are set; unset peers leave
  placement unchanged, and `FLUXVM_AI_CONSENSUS=external` is only a label. A Linux
  heartbeat reads `nvidia-smi` temperature, power, and ECC when the binary is on
  `PATH`, and leaves those fields unchanged when it is not. PCI MIG create runs
  `nvidia-smi mig` when `FLUXVM_AI_PCI_MIG=1` (inventory-only with
  `FLUXVM_AI_PCI_MIG_RECORD_ONLY=1`); without the flag a PCI parent still returns
  400. Janus MIG records stay driver-free. `AiSite.peer_url` streams a verified
  model digest and stays pending until the peer returns 201. Inference
  `Upgrade: websocket` is bridged to the selected upstream. `FLUXVM_AI_OTEL_ENDPOINT`
  exports one gateway span. The operator watches an AI CRD only when that CRD is
  installed. Rate counters and the audit tip stay in the local file until Raft
  peers are set; then the leader applies them and a follower forwards instead of
  keeping a second count.
  GitHub Actions `ai-workloads.yml` covers unit tests, dry-run smoke, the
  admit webhook Helm templates, and Agent Runtime credential tests.
  Maglev accepts an IP hostport from a Janus replica and skips the upsert
  when every ready replica is a Janus or `dry-run-*` device so the gateway
  can proxy alone. Lab k3s can enable the InferenceDeployment admit webhook
  against host fabricd with the chart `admissionWebhook` values. The console
  Nodes tab and `zyvorctl ai node list` list Janus inventory; MIG slice create
  and delete are `zyvorctl ai node mig-create|mig-delete`.
  `scripts/smoke-ai-janus-lab.sh` covers health, chat, MIG, and admit on a
  Janus-enabled lab. Remote deploy also refreshes `/usr/local/bin/zyvorctl` so
  lab PATH does not keep a stale binary. Operator docs include Tutorial 15
  (`docs/tutorials/15-ai-workloads.md`) and the website manual page
  `/docs/zyvor-fabric-manual/ai-workloads`.
  See [docs/ai-workloads.md](docs/ai-workloads.md).
- **zyvorctl Cilium-style CLI UX** — grouped colorful `--help` (Basic / Dataplane /
  Networking / Meta, with emoji section markers), `--color auto|always|never`,
  `--server` / `--token`, meta commands `status` / `config` / `completion`
  (bash/zsh/fish), and table-mode output that no longer dumps JSON for object
  responses. Hubble `--style` defaults to color on TTY.
- **Deploy Agent from the web console** — the Agents page can now deploy a
  new agent directly (upload a bundle built with the new `fabric-agent
  build` CLI subcommand, set template/credentials/egress hosts/warm pool
  etc.), instead of requiring the agent-runtime CLI. New credential-free
  `ops-agent.ts` example alongside the existing LLM-calling one, and
  [Tutorial 13](docs/tutorials/13-deploy-agent-from-console.md) walking
  through the whole flow. `sdk/agent-runtime`'s CI now smoke-builds both
  examples through the real `fabric-agent build` command.
- Weekly + on-demand CI smoke test for NousResearch/hermes-agent's
  installer, as a candidate real-world agent workload for Fabric-hosted
  VMs/sandboxes ([.github/workflows/hermes-agent.yml](.github/workflows/hermes-agent.yml)).
- **Agent sessions in CI** — `.github/workflows/agent-runtime.yml` starts
  the runtime against a FluxVM stand-in and runs a real session: ops
  health check, MCP, cron, signed webhooks, a one-run loop, delegation,
  a fake Claude approval, and a Go agent that returns its source and
  prints `hello`. No model provider is called.
- **Lab deploy workflow** — a push to `main` runs
  [`.github/workflows/lab-deploy.yml`](.github/workflows/lab-deploy.yml),
  which rebuilds `zyvor-fabricd` on the lab host and runs
  `--e2e --verify-apis`. Login uses the `LAB_DEPLOY_KEY` secret.
- **Coding-agent harness, schedules, and MCP** — an agent version can
  run the `claude`, `codex`, or `gemini` CLI inside the sandbox with
  keys still injected by the host broker. Operators approve a
  `ZYVOR_APPROVAL` line, sessions can delegate to another agent, and
  the runtime accepts cron, HMAC webhooks, bounded loops, and MCP
  `list_agents` / `list_executions` / `chat_with_agent`.

### Fixed
- **The Alerts page's CPU/memory/disk rules never actually fired** — `GET
  /api/system/alerts` only ever returned live bandwidth alerts from
  `net_monitor`; the `cpu-high`/`mem-high`/`disk-high` rules shown on the
  same page under "Alert Rules" were seeded into the store once and then
  just echoed back verbatim by `/api/system/alerts/rules` — nothing ever
  read a real CPU/memory/disk value and compared it against them. A host
  pinned at 100% CPU for a week would never produce a "High CPU usage"
  alert. `get_system_alerts` now also evaluates each enabled rule against
  the same `/proc`-derived metrics `/api/system/metrics` already exposes,
  and both alert sources are normalized into the one shape the frontend
  actually reads (`id`/`severity`/`title`/`message`/`value`/`timestamp`) —
  bandwidth alerts previously serialized with none of those field names
  (`triggered_at` instead of `timestamp`, no `message`/`title` at all), so
  a bandwidth alert firing would have rendered as a badge with no text.
  5 new tests. Verified live: real cpu/memory/disk metrics on a running
  host correctly produce no alerts while under threshold, and the same
  evaluation path (exercised with a trivially low threshold) correctly
  fires against the real live metric.
- **agent-runtime**: a "Run session" could get stuck showing `creating`
  forever, with no error, no matter how it was retried. `create_session`
  awaited the whole guest-provisioning flow (boot wait, health-check
  retries, bundle push — which can legitimately take minutes) inline,
  before responding to the HTTP request that started it. Any upstream
  timeout shorter than that — the browser, or `zyvor-fabricd`'s own reverse
  proxy — closed the connection first, and axum then dropped the
  in-flight handler future outright, skipping every line of the
  failure-handling code that would have marked the session `Failed` and
  released its sandbox. The session was left in `creating` with its
  `updated_at` identical to its `created_at`: nothing ever touched it
  again. Provisioning now runs in a detached `tokio::spawn` task; the
  initial response returns as soon as the sandbox is admitted, and the
  eventual `session.running`/`session.failed` outcome is always recorded
  regardless of what the original caller does. Every individual FluxVM
  call inside that provisioning flow (`process`/`fs_write`/`guest_request`)
  is now also independently bounded by a 15s timeout — the existing 120s
  admission-time timeout only ever gets checked *between* retry-loop
  iterations, so a single hung call could previously block the loop from
  ever reaching its own deadline, no matter how short that deadline was.
  The web console's session detail view now polls every 2s while a
  session is non-terminal, since the backend fix means that transition is
  genuinely asynchronous and the page previously only ever fetched once.
- Backend integration tests hardcoded FluxVM's real default port (7788)
  for the test driver, so a host that also runs a real, auth-enabled
  FluxVM instance there got a genuine 401 instead of the expected
  connection-refused. Now uses an OS-assigned ephemeral port.
- **agent-runtime**: session creation held a single *global* lock across
  the entire sandbox resume/create flow, including the outbound FluxVM
  HTTP call. A hung FluxVM call permanently blocked session creation for
  every agent until the process was restarted. The lock is now scoped
  per agent name, and the FluxVM call is bounded by a 120s
  `tokio::time::timeout`, so a hang becomes a bounded, lock-releasing
  error instead of blocking forever. Verified live: a genuinely-hung
  attempt was cut off at exactly 120001ms with the service staying
  responsive throughout.

### Security
- The daemon secrets manager now encrypts values at rest with AES-256-GCM
  (random nonce per value, secret id bound as associated data) instead of a
  hard-coded XOR key. Set `ZYVOR_SECRETS_KEY` to a base64 32-byte key to keep one
  key across restarts; an invalid value stops startup. Without it, each process
  uses a random key, and the store is in-memory only.
- Bumped `rustls` 0.23.44 → 0.23.45, fixing RUSTSEC-2026-0285 (rustls
  accepted TLS 1.3 handshake messages sent at the wrong encryption level
  when packed into the same record as a key-changing message — the
  handshake transcript stays authenticated, so this couldn't be used to
  alter or complete a handshake, but a peer's plaintext messages weren't
  being rejected the way RFC 8446 §5.1 requires). Found blocking `main`'s
  `cargo-deny` gate while checking release readiness — newly published,
  unrelated to any other change in this release. `cargo deny check
  advisories` clean afterward.
- Removed `web-legacy/`, the pre-consolidation dashboard superseded in
  May 2026 and unreferenced by any build/CI since — resolved ~20 open
  Dependabot alerts in dead code rather than patching it.
- Patched the unmaintained `users` crate (pulled in transitively via
  `pam`) to `uzers`, its actively maintained fork, via a small local
  shim crate (`backend/vendor/users-shim`).
- Upgraded `website/`'s vulnerable transitive deps (`qs`, `uuid`,
  `serialize-javascript`, `image-size`) via npm `overrides`, and
  `integrations/machina`'s `serde_with`. `image-size` (pulled in
  transitively via `@docusaurus/mdx-loader`, used only at site build time
  against our own docs content) had two high-severity infinite-loop DoS
  advisories (GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq) against `<= 2.0.2`;
  fixed upstream in `2.0.4`, published after the advisories despite
  Dependabot not yet showing a `first_patched_version` for either.
- `integrations/machina/desktop/src-tauri`'s `glib` (0.18.5, pulled in
  transitively via `gtk`/`webkit2gtk`/`wry` for the Linux Tauri build) has
  an open medium-severity soundness advisory (GHSA-wrw7-89jp-8q8g,
  `VariantStrIter`'s `Iterator`/`DoubleEndedIterator` impls) fixed in
  `glib 0.20.0` — left unpatched for now: Tauri 2.11.5 (already the latest
  published 2.x release) and the whole gtk-rs stack it pulls in are still
  on the 0.18.x generation, and the `gtk` crate itself hasn't published a
  release past 0.19.0 yet, so there is no compatible upgrade path without
  either a breaking gtk-rs major-version jump across a dozen crates or
  waiting on upstream Tauri/wry/tao/muda to move first.
- **Agent Runtime** — standalone component (`agent-runtime/`, `sdk/agent-runtime/`)
  for deploying durable TypeScript agent sessions, each in its own FluxVM
  sandbox: immutable content-addressed agent deployments, durable event
  journal with resumable SSE, mid-run steering/cancellation, checkpoint+pause
  hibernation, a host-side egress broker that injects provider credentials
  only after a request leaves the guest, idempotent session creation
  (`request_id`), per-agent concurrency caps, safe waiting-only
  auto-hibernation, method/path/port credential scopes, and single-use
  prewarmed FluxVM pools for low-latency starts. See
  [agent-runtime/README.md](agent-runtime/README.md).
- **Container Groups** — Kubernetes-style Pod-group workload backed by
  FluxVM Secure Containers: tenant scoping + audit trail, image pull
  secrets, per-tenant namespace isolation, liveness/readiness probes,
  Kubernetes NetworkPolicy, quota/billing wiring, hostPath backup/restore,
  CRD/Helm packaging, `zyvorctl` CLI commands, and a web UI page. See
  [docs/container-groups.md](docs/container-groups.md).
- **Service Fabric remote-backend lifecycle v2** — weighted drain handoff
  (`POST …/remote-backends/…/drain`), optional `vip` multi-VIP Maglev match,
  inject Ready + active Draining remotes (expired drains skipped),
  `list_services` reconcile path; Geneve/VXLAN tunnels still N/A.
- **Service Fabric full mesh datapath v1 (remote backends)** — durable
  `RemoteBackend` catalog + `/api/dataplane/remote-backends` CRUD/reconcile;
  merges same-domain Ready peer backends into FluxVM Maglev service upserts
  on owning-domain nodes (local backends preserved; tunnels still N/A).
- **Service Fabric remote identity directory (minimal ClusterMesh)** — durable
  `RemoteIdentity` catalog + `/api/dataplane/remote-identities` CRUD/reconcile;
  fans CIDRs into FluxVM `POST /v1/network/ipcache/remote` on owning-domain nodes;
  policy apply can soft-merge same-domain remote IDs before fan-out.
- **Service Fabric multi-site fencing** — optional `site_id` / `route_domain` on service
  intent and edge leases; anycast advertise + policy fan-out scoped to owning domain.
- **Service Fabric pressure proxy** — `POST /api/dataplane/services/pressure/reconcile`.
- **Service Fabric v6** — transactional multi-node service identity/L7 policy APIs proxied to FluxVM.

### Removed
- **machinectl / systemd-machined surface** — deleted `/api/machines` and the
  Machines UI (`/app/machines`); systemd unit no longer waits on
  `systemd-machined`; deploy/selftest/ctl checks dropped; migration target
  start uses `zyvorctl` (not `machinectl`); HA Level-2 machinectl fence
  removed. Use FluxVM-backed **Virtual Machines** (`/app/vms`, `/api/vms`).

### Added
- FluxVM CEP endpoints + MicroVM metrics in Fabric: `GET /api/dataplane/endpoints`
  (`identity_source`), Edge Dataplane **Endpoints** tab,
  `GET /api/dataplane/microvm-metrics`, Prometheus job `fluxvm-microvm` (`:9108`),
  `zyvorctl dataplane endpoints`, and ROADMAP sync with FluxVM Phase 2b/3c.
- Observe-all ops pack: `dataplane-follow` / `doctor` / `bundle` / `timers` /
  `chaos-failclosed` scripts, GitOps + Terraform dataplane examples, and
  `policy_control` helpers (management lockout, fingerprint, flow filter,
  Guard timers) ([docs/dataplane-observe-all.md](docs/dataplane-observe-all.md)).
- Observe pack on `policy_control`: explain, dry-run Guard, templates
  (open/guard/web/dns-only/no-world), drop-reason catalog;
  `GET …/dataplane/explain`, `GET …/dry-run`, `GET /api/dataplane/templates`,
  `zyvorctl dataplane explain|dry-run`
  ([docs/dataplane-observe-pack.md](docs/dataplane-observe-pack.md)).
- Per-VM Cilium-style packet-flow controls: Guard / Audit / Open / Invert /
  Block / Allow in the VM Dataplane Policy tab, Block-from-flow in the Flows
  view, `POST /api/vms/{name}/dataplane/policy/control`, and
  `zyvorctl dataplane policy guard|audit|open|invert|block|allow`.
- Hubble-style packet flow in the Fabric console: Edge Dataplane **Packet flow**
  tab and VM Dataplane Flows view with Colorful / Normal themes, hop path
  (guest → tap → tc/eBPF → uplink → peer), `GET /api/dataplane/hubble/flows`,
  and `zyvorctl dataplane hubble --style color|plain|json` (`--style` avoids
  clashing with global `-o/--output` table|json|yaml).
- DevOps pack: probe contract with FluxVM (`docs/contracts/fabric-fluxvm-readyz.json`), `scripts/devops-gate.sh`, GitHub/GitLab/GitOps/Terraform/Ansible examples under `examples/devops/`, and `docs/DEVOPS.md`.
- Proven-infra pack for issues #14–#17: `benchmarks/` harness (health / readyz / inventory / concurrent p50/p99), chaos qualification script, `scripts/upgrade-rollback.sh` N→N+1 snapshot/rollback/verify, and docs under `docs/proven-infra/` (compatibility matrix, SLOs, chaos, upgrade).
- `backup` crate is a workspace member with create/restore/delete and corrupt-archive fail-closed tests.
- Quorum majority tests in `fault-tolerance` and heartbeat window tests in `ha`.
- Lab verify scripts: `scripts/test-proven-infra.sh`, `scripts/test-lab-verify.sh`
  (devops units + live gate + proven-infra suites + edge dataplane e2e with lab
  auth fallbacks; stdin closed for SSH-safe runs).
- DevOps gate TLS: `scripts/devops-gate.sh` uses `curl -k` and auto-picks Fabric
  HTTPS then HTTP when `FABRIC_URL` is unset; `make test` runs `test-devops`.

### Changed
- Docs refreshed for JWT `tenant` claim enforcement, `driver.fluxvm_token` when
  FluxVM auth is on, compose `/readyz` healthchecks, and optional
  `network.hubble_ui_url` ([hubble-ui.md](docs/guides/operations/hubble-ui.md)).
- Docs and tutorials refreshed for `/readyz`, VM `tenant`, and FluxVM production
  alignment (first-VM, security, edge-dataplane series, install/k8s/docker,
  monitoring, API reference, billing).
- Drop remaining `ssahani/` GitHub and Terraform Registry namespaces in favor of `zyvorai/` (`zyvorai/fabric`, `zyvorai/zyvor-fabricd`).
- Docs refreshed for FluxVM Network Fabric **schema v4** edge dataplane (groups,
  CNP, effective, health/ipcache/FQDN) across operator guides, user pages, and
  tutorials ([09-edge-dataplane.md](docs/tutorials/09-edge-dataplane.md),
  [edge-dataplane/](docs/tutorials/edge-dataplane/README.md)).

### Added
- Edge Dataplane **Open Hubble** button when `network.hubble_ui_url` is set;
  `docs/ROADMAP-DENSITY.md` (since removed) for Cilium CEP / density phases.
- Project-production alignment with FluxVM: unauthenticated `GET /readyz`
  (store + FluxVM `/readyz`), VM `tenant` on create + `GET /api/vms?tenant=`,
  FluxVM client `tenant` / `readyz` / `list_vms_by_tenant`, label→tenant
  inheritance on VM start.
- JWT `tenant` claim (from user DB) with FluxVM-style create/list/get/mutate
  scoping; `network.hubble_ui_url` surfaced via `/api/capabilities`.
- `zyvorctl create --tenant`, Create VM UI tenant field, fabric-doctor
  `/readyz` checks (`--fabric-ready-url` / `--fluxvm-ready-url`), and k8s
  readiness probes (`fabricd` → `/readyz`; FluxVM → `/healthz` + `/readyz`).
- Docker Compose healthchecks require both `/health` and `/readyz`.
- Fabric proxy of FluxVM schema v4: `/api/dataplane/*`, VM `…/dataplane/effective`,
  Edge Dataplane console (`/app/edge-dataplane`), `zyvorctl dataplane` group/cnp/…
  commands, and `scripts/test-edge-dataplane-e2e.sh`.
- Tutorial 08: drive Fabric with OpenStack clients (`docs/tutorials/08-openstack-clients.md`) — Keystone token, Nova/Glance/Neutron/Cinder via `openstack` CLI and curl, public URL setup, Terraform/Ansible outline.
- `openstack-compat` crate and `/identity` `/compute` `/image` `/network` `/volume` routes: experimental OpenStack wire-protocol façade (Keystone/Nova/Glance/Neutron/Cinder) on the same daemon port as Fabric. Catalog URLs come from `daemon.public_url` / `ZYVOR_FABRICD_PUBLIC_URL` (or listen + TLS). See [docs/openstack-compat.md](docs/openstack-compat.md).
- `host-lifecycle` crate: deterministic host maintenance evacuation planner and async job manager — preflight blockers, capacity-aware target selection, live/cold migration policy, bounded-parallel execution, and failure semantics that leave a partially evacuated host cordoned rather than guessing. Not yet wired into the scheduler or server routes (see [docs/host-lifecycle.md](docs/host-lifecycle.md) for the intended follow-up integration).
- `enterprise-identity` crate and `/api/identity/scim/*` + `/scim/v2/*` endpoints: SCIM 2.0 lifecycle provisioning and group-to-role sync for Entra ID / Okta on top of Fabric's existing OIDC/SAML/LDAP auth providers. Dedicated, hashed, constant-time-compared provisioning bearer tokens; deprovisioning takes effect on next login. See [docs/scim-identity.md](docs/scim-identity.md).
- Redesigned the sign-in page (`/login`) with the Zyvor Z mark and Apple-style visual polish (depth, spacing, focus states).

### Fixed
- `jsonwebtoken` 11 login panics: enable the `aws_lc_rs` crypto backend so Fabric JWT encode/decode works after the Dependabot bump.
- Running-VM snapshots ignored `snapshot_type`: both Disk and Full used QMP `snapshot-save` (memory dump), so UI "Disk Only" still timed out under load / the 60s HTTP layer. Disk now uses `blockdev-snapshot-internal-sync`; Full keeps `snapshot-save` with a 300s poll budget; HTTP timeout raised to 330s; Snapshots tab defaults to Disk.
- Live snapshot create now waits/retries for QMP readiness (409 when still starting); UI retries on 409; Snapshot Manager gained Disk/Full picker; FluxVM HTTP client timeout raised to 180s; auto-healer skips VMs updated within 90s to avoid restart storms after start.
- Workspace-wide clippy lint drift across ~24 crates that had accumulated under current stable Rust (mostly `new_without_default`, `derivable_impls`, and small iterator/idiom lints) — `cargo clippy -- -D warnings` is green again.
- `fault-tolerance`'s test-only `MockDriver` was missing `get_cgroup_path`, a method `driver-core::VMDriver` gained since the mock was last updated — a real compile error in test code, not just a lint.
- Agent Runtime cold-start race: the guest's vsock channel isn't up the instant `create_sandbox()` returns, so the first guest-agent call after a cold create routinely failed with "connecting to vsock proxy socket ... No such file or directory." Found by deploying against a real FluxVM host with real KVM — nothing in CI exercises this path yet. Now retries until the channel comes up or `guest_start_timeout_secs` elapses.
- `fabric-agent deploy` (the actual CLI, not just its CI smoke build) couldn't resolve `@zyvor/fabric-agent` in an agent's own `import` — the package isn't published to npm yet, so every real deploy failed. `esbuild`'s `alias` option now points at the SDK's own local source.
- `api-audit` CI smoke test: TLS defaults to enabled with cert/key paths under root-owned `/etc/zyvor-fabricd/tls`, and self-signed cert generation is fatal on startup — the smoke script never disabled it even though it only ever talks plain HTTP. `[tls] enabled = false` in the generated config.
- 8 pre-existing e2e failures (VM clone, VM delete, bridge creation): the FluxVM HTTP stub's generic response didn't match the shape `fluxvm-client` deserializes, clone needs a real disk somewhere findable, and bridge creation needs `CAP_NET_ADMIN` the daemon process didn't have in CI. All reproduced live on a real host before fixing; `e2e` is fully green (153/153) for the first time.

## 0.2.1

### Fixed
- Fixed a mislabeled command in the installation guide (`# Using zyvorctl` headed a `zyvor-fabricd-ctl` example — a different binary).

### Added
- Real test coverage for the Kubernetes operator (`operator/`), previously zero: serde default-fallback behavior, error formatting, and the `reconcile()` loop itself end-to-end against a mocked fabric API and a mocked Kubernetes API client.

## 0.2.0

### Added
- Docker/Podman deployment support — the existing Dockerfile/compose now actually work, wired up against FluxVM.
- Hybrid Apple-style web UX (marketing + `/app` console), replacing the terminal UI (`zyvorctl-tui` removed).
- Collapsible, icons-only sidebar with per-viewer persistence.

### Fixed
- Memory limit/usage endpoints (`PUT`/`GET /api/vms/:name/memory/{limit,usage}`) 404'd on every real VM — they looked up cgroups by VM name, a convention FluxVM's UUID-keyed cgroups never match. Now resolved through the driver's real cgroup path.
- Memory, disk, and NIC hotplug could fail with "Device not found" on a fresh QMP reconnect between `object-add`/`blockdev-add` and the following `device_add`.
- Snapshot creation and the autoscaler's CPU/memory hotplug path reconnected to the QMP monitor on every single call — under contention this could wedge the monitor for both the request itself and unrelated connections.
- QMP's read timeout (10s) was too short for `snapshot-save`'s vmstate dump, which can legitimately run well past that under disk contention; raised to 300s.
- VNC canvas silently rendering at 0x0.
- WebSocket console-open failures were swallowed instead of surfacing to the browser.
- `generate-page-index.mjs` had regressed the `/app` route prefix and marketing section.
- A dead link and a wrong brand mark in the user guide index.
- Stale `vmspawnd`/`vmctl-tui` references and a wrong Ansible API port in docs.
- zyvorctl CLI examples throughout the user feature guide and README used a nonexistent `zyvorctl vm <subcommand>` pattern, a `--name` flag, and a `4G` memory suffix — none of which the real CLI supports. Corrected to match the actual flat command surface.
- GPU passthrough docs described vGPU/Intel GVT-g support, GPU-specific REST endpoints, and a `zyvorctl gpu` CLI subcommand — none of which exist. Rewritten to describe the real capability: generic PCI/VFIO passthrough.
- Fictional etcd-clustering and memory-based live-migration content removed from docs.

### Changed
- Renamed the Ephemera VM driver integration to FluxVM (crates, config keys, docs, scripts).
- Relicensed to Apache License 2.0; removed proprietary legal docs and audited dependency licenses.
- Internal `vmspawnd_*` identifiers renamed; fictional Prometheus metrics corrected or flagged.

## 0.1.0

- Initial release.
