---
title: Model socket and guardrails
sidebar_position: 5
---

# Model socket and guardrails

An agent reaches a language model through its **model socket**: one OpenAI-compatible `chat/completions` endpoint named in the agent's manifest. The call goes through the host's egress broker, which adds the API key, so the agent and its sandbox never hold it. **Guardrails** check what is sent to the model. This page covers the settings an operator or developer sets. The wider design is in [MODELS](../../merion/MODELS.md) and the [model gateway design](../../merion/design/model-gateway.md).

## The manifest fields

| Field | Meaning |
|---|---|
| `model_socket.base_url` | the endpoint, with its own path (for example `http://127.0.0.1:9398/v1`); `/chat/completions` is appended |
| `model_socket.model` | the model name sent in the request |
| `model_socket.credential` | the name of a credential the agent was granted; leave it out for a local server that needs no key |
| `egress_allow_hosts` | hosts the agent may reach. **The model's host must be listed here.** |
| `allow_private_networks` | `true` lets the agent reach private or loopback addresses. Needed for a local model. |
| `guardrails.input_pii` | `off` (default), `flag`, `redact` or `block` |

`sentra-agent deploy` has no flags for `guardrails` or the model socket fields yet. The run described below built the manifest by hand and posted it to `POST /v1/agents` with the bundle:

```json
{
  "name": "pii-demo",
  "bundle_base64": "<the output of: node src/cli.js build agent.ts --out agent.mjs, base64-encoded>",
  "manifest": {
    "template": "node22-agent",
    "runtime": "node",
    "egress_allow_hosts": ["127.0.0.1"],
    "allow_private_networks": true,
    "model_socket": {"base_url": "http://127.0.0.1:9398/v1", "model": "fake"},
    "guardrails": {"input_pii": "redact"}
  }
}
```

In the agent, the call is `await ctx.model.chat([{ role: "user", content: String(ctx.input.prompt) }])`.

### A local model needs both settings

A model on this host (a vLLM or Ollama style server on a loopback address) needs **both** `"egress_allow_hosts": ["127.0.0.1"]` and `"allow_private_networks": true`. Without the first, the session fails with `host 127.0.0.1 is not in this agent's egress allowlist`. The private-network block is a separate check, which is why the second setting is needed too. Do not set `allow_private_networks` for an agent that does not need it.

## Guardrail modes for personal data

`guardrails.input_pii` looks at what is sent to the model for email addresses, US social security numbers, payment card numbers, phone numbers and credential-shaped strings. It is a heuristic: it finds common shapes, not every kind of personal data.

| Mode | What happens |
|---|---|
| `off` | nothing is checked |
| `flag` | the text is sent unchanged; a journal row records that it matched |
| `redact` | matches are replaced with `[redacted:email]`, `[redacted:ssn]`, `[redacted:card]` and so on before sending |
| `block` | nothing is sent; the session fails with `model request blocked by guardrail: it contains personal data (card, email, ssn)` |

What the lab run showed with a stand-in model server that logged what it received: `block` sent nothing to it; `redact` delivered `[redacted:email] [redacted:ssn] [redacted:card]` in place of the fake values; `flag` delivered the text unchanged. The journal rows are `guardrail.block`, `guardrail.redact` and `guardrail.flag`, holding the kinds and counts only, never the text, plus a `model.call` row.

## The credential file

For a hosted model the key stays on the host. The runtime reads descriptors from the JSON file named by `ZYVOR_AGENT_CREDENTIALS_FILE`; each names the host, the header and the environment variable that holds the key (the value never goes in the file). Put the file path and the key in `$SENTRA_HOME/secrets/runtime.env`, restart, then deploy with `--credential <name>`:

```json
{
  "anthropic": { "host": "api.anthropic.com", "header": "x-api-key", "env": "ANTHROPIC_API_KEY",
                 "allowed_methods": ["POST"], "path_prefixes": ["/v1/"] }
}
```

Before the file exists, deploy with `--credential anthropic` fails with `credential 'anthropic' is not configured on this Sentra host`; after the file and a (fake) `ANTHROPIC_API_KEY` were set and the runtime restarted, the deploy succeeded. See [MODELS](../../merion/MODELS.md) for the descriptor of other providers.

## Verified on 2026-12-20, lab host, what ran

On a Linux lab host in a clean-room install, with a small stand-in OpenAI-compatible server on `127.0.0.1:9398` (Python `http.server`, fake model name): the manifest above with each `input_pii` mode (`block`, `redact`, `flag`), the failure without `egress_allow_hosts`, and the journal rows. The credential file step ran with a fake key and `deploy --credential anthropic` before and after.

## Not verified

- A real model, hosted or local: no call to a real provider was made, and no real key was used.
- Failover, the response cache, budgets and the price table named in the design page.
- `input_pii` modes with phone numbers and credential-shaped strings (the run used an email, an SSN and a card number).
- The use-case `model` step (only the agent model socket was run).
- Setting guardrails from the console or `sentra-agent deploy`: there are no flags for it, so the manifest was posted by hand.
