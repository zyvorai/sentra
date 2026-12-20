---
title: Install on one Linux host
sidebar_position: 0
---

# Install the agent platform on one Linux host

This guide installs Sentra's agent platform as an ordinary user, with no root and no system service. It is the route that was followed from a fresh clone on a clean directory and clean ports. Everything lives under one directory, so deleting it removes the deployment.

You get three things: the gateway `sentrad` (login, console, API), the agent runtime `sentra-agent-runtime` (sessions, approvals, audit), and the web console.

## What is not published

Nothing here is downloadable as a ready-made package. There is no runtime binary or container image, no console archive, and the agent SDK and `sentra-agent` command are not on npm. You build from the repository. A cold build took about six minutes on a 12-core host (web 70 s, runtime 251 s, gateway 375 s, built in parallel).

## Before you start

| You need | Notes |
|---|---|
| Linux x86-64, 4 GB RAM or more | Tested on a 12-core, 30 GB host. |
| Rust 1.95 or newer | `cargo --version`. Minimum 1.95 to build by hand; `setup.sh` and the Dockerfiles use 1.100, and the host used here had 1.100. |
| Node.js 22 and npm | The console build and the SDK. Ubuntu 24.04's packaged Node 18 is too old. |
| `git`, `curl`, `openssl`, `jq`, a C compiler, `pkg-config` | |
| FluxVM running and answering | Agents run in FluxVM sandboxes. Without it you can log in and look around, but no session can start. `curl http://127.0.0.1:7788/readyz` should print `200`. FluxVM is a separate project. |
| A FluxVM template with Node.js baked in | Tutorial 11 builds one. A session cannot start without it. |
| `/dev/kvm` readable by your user | Sandboxes are microVMs. |

## 1. Get the source and build

```bash
git clone https://github.com/zyvorai/sentra.git
cd sentra
(cd agent-runtime && cargo build --release --locked --bin sentra-agent-runtime)
(cd backend && cargo build --release --bin sentrad --bin sentractl)
(cd web && npm ci && npm run build)
```

## 2. Put the binaries in one directory

The installer takes one directory that holds both binaries. The two builds put them in different places, so copy them together:

```bash
mkdir -p ~/sentra-bins
cp agent-runtime/target/release/sentra-agent-runtime backend/target/release/sentrad backend/target/release/sentractl ~/sentra-bins/
```

## 3. Install

Pick a home and ports. The defaults are `~/sentra-run`, console `9195`, runtime API `9096`, egress broker `18082`. Change them with environment variables if another deployment already uses them (see the next section).

```bash
export SENTRA_HOME=$HOME/sentra-run
SENTRA_FLUXVM_URL=http://127.0.0.1:7788 \
  ./scripts/sentra-userland.sh install ~/sentra-bins web/dist
```

This creates the directory tree and generates three secrets in `$SENTRA_HOME/secrets` (mode 600): the runtime token, the JWT signing secret and the admin password. They are never printed.

Without `SENTRA_FLUXVM_URL`, both services are pointed at a dead address on purpose, so a test deployment cannot drive a FluxVM that shares the host. Sessions then fail with `error sending request for url (http://127.0.0.1:1/...)`. If your FluxVM needs a token, add `SENTRA_FLUXVM_TOKEN_FILE=/path/to/token` (not yet checked against a FluxVM that requires one).

## 4. Choose where agents reach the egress broker

An agent in a sandbox sends its model calls and other outside requests through a broker the runtime runs on the host. The sandbox must be able to reach the broker's address. By default it listens on loopback, which a sandbox cannot reach: the session starts, then the event stream shows `sandbox.broker_unreachable` and the agent ends with `fetch failed`.

Give it an address on the bridge or network your FluxVM sandboxes use:

```bash
export SENTRA_EGRESS_HOST=10.42.0.1            # an address of this host that sandboxes can route to
export SENTRA_EGRESS_ADVERTISE_HOST=10.42.0.1  # the address the guest is told to use
```

Use the same values every time you run `start`.

If another runtime already runs on this host, give this one its own ports, or it fails with `Address already in use` (the forward proxy defaults to `0.0.0.0:18083`):

```bash
export SENTRA_PORT=9295 SENTRA_RUNTIME_PORT=9296 SENTRA_EGRESS_PORT=18182
export SENTRA_PROXY_LISTEN=127.0.0.1:18183
```

## 5. Start and check

```bash
./scripts/sentra-userland.sh start
```

It prints `runtime: running`, `fabricd: running` and the console's HTTP status (`fabricd` is the script's old label for the gateway `sentrad`). The script waits three seconds and re-checks: a service that died, for example on a busy port, makes it exit with status 1 and name its log in `$SENTRA_HOME/logs/`.

```bash
P=${SENTRA_RUNTIME_PORT:-9096}      # 9096 is only the default
curl http://127.0.0.1:$P/healthz                        # 200, no token
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $(cat $SENTRA_HOME/secrets/runtime_token)" \
  http://127.0.0.1:$P/v1/agents                         # 200 with the token
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:$P/v1/agents     # 401 without it
```

## 6. Sign in to the console

Both services listen on loopback only. From your own machine:

```bash
ssh -L ${SENTRA_PORT:-9195}:127.0.0.1:${SENTRA_PORT:-9195} user@host
```

Open `https://127.0.0.1:<SENTRA_PORT>` (9195 by default). The certificate is self-signed, so the browser warns once. The user is `admin`; the password is in `$SENTRA_HOME/secrets/admin_password`.

## 7. Deploy and run a first agent

The SDK command is run from the repository (it is not installed anywhere):

```bash
cd sdk/agent-runtime && npm install
export SENTRA_AGENT_URL=http://127.0.0.1:${SENTRA_RUNTIME_PORT:-9096}
export SENTRA_AGENT_TOKEN="$(cat $SENTRA_HOME/secrets/runtime_token)"
node src/cli.js deploy ../../examples/agent-runtime/ops-agent.ts \
  --name ops-healthcheck --template node22-agent
```

The command was called `fabric-agent` before and still works as an alias; the old `FABRIC_AGENT_URL` and `FABRIC_AGENT_TOKEN` are read when the `SENTRA_AGENT_*` ones are unset.

This example needs no credential and no outside host. Start a session:

```bash
curl -s -X POST -H "Authorization: Bearer $SENTRA_AGENT_TOKEN" \
  -H 'content-type: application/json' \
  $SENTRA_AGENT_URL/v1/sessions -d '{"agent":"ops-healthcheck","input":{}}'
```

On the lab host the session went from `creating` to `completed` in under a minute.

To clean up a test session: `DELETE /v1/sessions/{id}` cancels it, and `POST /v1/sessions/{id}/purge` removes the record.

### Agents that call a model

Deploying with `--credential anthropic` is refused (`credential 'anthropic' is not configured`) until the runtime has a credentials file that names the variable holding the key. Create it, then point the runtime at it and give it the key in `$SENTRA_HOME/secrets/runtime.env`:

```bash
ZYVOR_AGENT_CREDENTIALS_FILE=/path/to/credentials.json
ANTHROPIC_API_KEY=<your key>
```

The file format is in tutorial 11, step 3. The key stays on the host; the agent never sees it.

## 8. Turn on signed evidence (optional)

`GET /v1/evidence` and session recordings answer `404 evidence packs are not enabled` until the runtime has a signing key. Add a 64-character hex key to `secrets/runtime.env` and restart:

```bash
echo "ZYVOR_AGENT_RECORDING_KEY=$(openssl rand -hex 32)" >> $SENTRA_HOME/secrets/runtime.env
./scripts/sentra-userland.sh restart
```

After that, `GET /v1/sessions/{id}/recording` returns a signed bundle, and posting it to `POST /v1/recordings/verify` returned `valid: true`. Keep this key: it is what signs and checks recordings.

## 9. Back up and restore

The runtime's state is a directory of files. A plain archive of it worked: stop, archive, wipe, restore, start.

```bash
./scripts/sentra-userland.sh stop
tar -C $SENTRA_HOME -czf backup.tgz state secrets/runtime.env data/auth.db
```

To restore, remove the state directory first, then extract. Do not skip the `rm -rf`: a start creates files in `state/`, and extracting over a state directory that already exists merges the old and new files instead of replacing them, which can leave a mix of two points in time. (The merge was seen as a risk when reading the steps; its effect on the audit chain was not tested.)

```bash
./scripts/sentra-userland.sh stop
rm -rf "$SENTRA_HOME/state"
tar -C $SENTRA_HOME -xzf backup.tgz
./scripts/sentra-userland.sh start
```

After a wipe the agent list was empty; after the restore the agents were back and `GET /v1/audit` reported `chain_ok: true` with its entries. The archive contains `runtime.env`, which holds the signing key and any API keys: store it like a secret. Whether recordings made before a restore still verify when the key is different was not tested.

The platform's VM backup API (`/api/v1/backups`) does not cover this state.

## Upgrade and roll back

An upgrade is: build the new binaries and console, collect the binaries in one directory (step 2), `stop`, run `install` again with the new directory, `start`. Rolling back is the same with the old directory, so keep it.

```bash
./scripts/sentra-userland.sh stop
./scripts/sentra-userland.sh install ~/sentra-bins-new web/dist     # same SENTRA_* settings as before
./scripts/sentra-userland.sh start
```

`install` leaves the secrets, `runtime.env`, and the state and data directories alone. It rewrites the binaries, the console and the gateway's `fabricd.toml` from your `SENTRA_*` settings, so pass the same ports and settings you used the first time. An existing FluxVM address is kept when you do not pass `SENTRA_FLUXVM_URL` again, and replaced in both places when you do.

Tried on a lab host in a throwaway home with two builds from the same day: an agent, a webhook and an eval set were created on the older build, then the home was upgraded to the newer one and rolled back to the older one. After each switch the agent (same version), the webhook, the eval set and the audit chain (`chain_ok: true`) were all still there, and the token file was kept. Back up first (step 9) anyway: this test did not involve a database or format change between builds. A session running during the swap and a console sign-in after it were not tried.

## Remove it

```bash
./scripts/sentra-userland.sh stop
rm -rf "$SENTRA_HOME"
```

## Verified on 2026-12-20, lab host, what ran

A clean-room run on a Linux lab host with its own `SENTRA_HOME` and ports (9295, 9296, 18182, 18183), using copies of already built binaries and console, not a fresh build:

- `install` and `start`, `/healthz` 200, `/v1/agents` 200 with the token and 401 without, console login through the login API, and the egress broker on `10.42.0.1` reachable from a sandbox.
- A first agent deployed and run (see the [first agent guide](../developer/first-agent.md)).
- Evidence key, `GET /v1/evidence`, a recording and `POST /v1/recordings/verify` (valid, and invalid after an edit).
- Backup, wipe, restore and start: agents came back, `chain_ok: true`.
- Upgrade and roll back with `install`, using the same `SENTRA_*` settings: agents, evals and the chain were unchanged and the token files kept.

Earlier, on 2026-12-18, a first run covered steps 1 to 9 from a fresh clone.

## Not verified

- The build in step 1 (`cargo build`, `npm ci`, the web build) was not run in the clean-room pass, and a `git clone`. The `cp` in step 2 needs all three binaries, so build `sentractl` too or drop it from the list.
- The Rust version: sources disagree on the minimum (see the other guides); check `cargo --version` against the repository.
- A FluxVM that requires a token, a template built from scratch (tutorial 11 steps 1 and 2), hibernation, a session running across an upgrade, a browser sign-in, an upgrade across a format change, other Linux distributions, running as a system service.
- `sentractl` subcommands (the binary was not built on the host).
- Upgrading without re-passing the `SENTRA_*` settings: from reading the script, `install` rewrites `fabricd.toml` from the defaults, which would silently return the gateway to the default ports. This was deliberately not run, because it could collide with another deployment.
