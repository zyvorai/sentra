---
sidebar_position: 10
---

# Choosing the model

Merion does not care which model answers. Two places take one, and they work differently.

| | Use-case `model` step | Agent `model_socket` |
|---|---|---|
| What it is | One call that adds a generated summary to a document use case | The brain of an agent: `ctx.model.chat()` in the cell, or an OpenAI-compatible CLI |
| Who calls | The **host**, after the cell finished | The **agent in the cell**, through the egress broker |
| The cell's network | None (0 CONNECT) | Only what the broker allows for that endpoint |
| Approval | First use per use case, endpoint and model | The egress policy of the agent (`egress_mode`, `ask`, credentials with `requires_approval`) |
| Docs | [MODEL.md](MODEL.md) | this page |

Both use an **OpenAI-compatible** `chat/completions` endpoint and a **vault credential**: the API key is read from the
host environment and added by the host, so neither a pack nor an agent ever holds it.

## Agent model socket

```json
"manifest": {
  "credentials": ["llm"],
  "model_socket": { "base_url": "https://api.example.com/v1", "model": "small-1", "credential": "llm" }
}
```

- `base_url` keeps its own path (for example `/v1`), like an OpenAI SDK's `base_url`. Merion appends `/chat/completions`.
- `credential` must also be in `credentials`. Leave it out for a local server that needs no key.
- Deploy checks the URL (http or https, no key or query in it) and the credential. Whether the endpoint may actually
  be reached is decided by the egress broker on **every call**, from the vault descriptor (host, method, path, port)
  and the agent's egress policy.

In the agent (Node runtime):

```ts
const reply = await ctx.model.chat([{ role: "user", content: "…" }], { maxTokens: 300 });
reply.text;   // the answer
ctx.model.configured;   // false if the manifest declares no socket (chat then throws)
```

For CLI agents (`runtime: "codex"` and other OpenAI-compatible CLIs) the harness points `OPENAI_BASE_URL` at a
loopback shim that forwards to the socket through the broker with its credential.

## Vault credentials for common providers

Add a descriptor per provider to the credentials file (`ZYVOR_AGENT_CREDENTIALS_FILE`) and put the key in the named
environment variable on the runtime host. **Verify each base URL against the provider's current documentation before
you rely on it**: providers change endpoints, and these are examples, not endorsements.

```json
{
  "dashscope": { "host": "dashscope.aliyuncs.com", "header": "authorization", "prefix": "Bearer ", "env": "DASHSCOPE_API_KEY",
                 "allowed_methods": ["POST"], "path_prefixes": ["/compatible-mode/v1/"] },
  "deepseek":  { "host": "api.deepseek.com",        "header": "authorization", "prefix": "Bearer ", "env": "DEEPSEEK_API_KEY",
                 "allowed_methods": ["POST"] },
  "zhipu":     { "host": "open.bigmodel.cn",        "header": "authorization", "prefix": "Bearer ", "env": "ZHIPU_API_KEY",
                 "allowed_methods": ["POST"], "path_prefixes": ["/api/paas/v4/"] }
}
```

| Provider (OpenAI-compatible mode) | `base_url` to check |
|---|---|
| Alibaba Cloud Model Studio (Qwen) | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| DeepSeek | `https://api.deepseek.com/v1` |
| Zhipu (GLM) | `https://open.bigmodel.cn/api/paas/v4` |
| A local server (vLLM, llama.cpp, Ollama) | `http://127.0.0.1:8000/v1`, with `"allowed_ports": [8000]` on the credential |
| A vendor's own model service | whatever base URL it exposes, on a host you list in the descriptor |

A vendor running its own model in the same data center lists that host in the descriptor and keeps the traffic inside
its network; nothing in Merion sends a prompt anywhere the vault does not allow.

## Claude (Anthropic)

Anthropic serves an OpenAI-compatible endpoint, so Claude works as a model socket and as the eval judge. Checked against Anthropic's
[OpenAI SDK compatibility page](https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk); run on a lab host on 2026-12-13: the judge self-test (`POST /v1/judge/test`) and a model-socket call through the egress broker both reached `claude-haiku-5-5` and
were journaled with token counts. Not run: inside a real agent session (that needs a FluxVM sandbox), streaming, tool use, or any model but Haiku 5.5.

```json
{
  "anthropic": { "host": "api.anthropic.com", "header": "authorization", "prefix": "Bearer ", "env": "ANTHROPIC_API_KEY",
                 "allowed_methods": ["POST"], "path_prefixes": ["/v1/"] }
}
```

An agent: `"credentials": ["anthropic"]` and `"model_socket": {"base_url": "https://api.anthropic.com/v1", "model": "claude-sonnet-5-5", "credential": "anthropic"}`.
Put `ANTHROPIC_API_KEY` in the runtime's environment (`secrets/runtime.env` on a userland install) and the descriptor file at `ZYVOR_AGENT_CREDENTIALS_FILE`.
A key scoped to an organization (a personal or service-account key) also needs an `anthropic-workspace-id` header on every request; the vault descriptor
does not add one, so use a Developer API key that belongs to a workspace, or put a gateway in front.

The eval judge takes the same endpoint: `ZYVOR_AGENT_JUDGE_URL=https://api.anthropic.com/v1`, `ZYVOR_AGENT_JUDGE_MODEL=claude-haiku-5-5` (or another Claude model),
`ZYVOR_AGENT_JUDGE_API_KEY=<the key>` and **`ZYVOR_AGENT_JUDGE_TEMPERATURE=omit`**.

Check the judge without running an eval: `GET /v1/judge` (admin) says whether a grader is set up (model, host, whether a key is present, temperature, daily cap; never the key), and `POST /v1/judge/test` (admin) grades one fixed sample and returns the score, tokens and latency. It counts against the daily cap and is journaled as `judge.call`.

Things that differ from other OpenAI-compatible providers:

- **Temperature.** Claude 4.7 and later (so the whole 5 family) answer a `temperature` below 1 with HTTP 400. Leave it out in agent requests, and set
  `ZYVOR_AGENT_JUDGE_TEMPERATURE=omit` for the judge (the default is 0, which those models refuse).
- **The response cache will not hit.** It stores only requests that set `temperature` to exactly 0 (a sampled answer is not a repeatable one), and a Claude 5
  request cannot say that. Leave `cache_secs` off for Claude models.
- `response_format` accepts only `json_schema` with `strict: true`; `n` must be 1; a forced `tool_choice` is refused on some models; prompt caching, audio and
  file inputs are not available through this endpoint. Anthropic describes the layer as meant for trying models, not as a long-term production path; the native
  Messages API (through `ctx.fetch`) has the full feature set.
- The reply's `usage` fields are filled in, so spend is counted and priced as for any other endpoint once the model is in the price file.

The live check is a test you can run yourself, with a key in the environment: `ANTHROPIC_API_KEY=<your key> cargo test -p sentra-agent-runtime live_claude -- --ignored`. It sends one tiny request through the broker with a vault credential and checks the journal row and that the key is not in it.

## Honest limits

- Only **OpenAI-compatible chat completions** are supported. A provider with its own protocol needs a small gateway in
  front of it, or an agent that speaks it through `ctx.fetch`.
- The Claude, Codex and Gemini CLIs are baked into templates you build; Merion does not ship them.
- Tool use, streaming and vision are not wrapped by `ctx.model.chat()`; call `ctx.fetch` for those.
- Prompts and replies pass through whatever endpoint you allow. Merion does not vouch for a provider.
