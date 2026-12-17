# Agent identity

A short-lived signed token that says "this is agent X at version Y", for another service to check. It is the base for agent-to-agent calls (A2A), which are not built yet.

**Built:** `POST /v1/agents/{name}/identity-token` (admin) and `GET /v1/agents/{name}/identity-key`. Needs `ZYVOR_AGENT_RECORDING_KEY`; without it both answer 404.

**Federation (ES256).** Set `ZYVOR_AGENT_IDENTITY_ISSUER` to the public https URL of this runtime (no trailing slash) and ask for `"alg": "ES256"`. The token's `iss` is that URL and it is signed with the agent's P-256 key (derived from the recording key like the EdDSA one). `GET /.well-known/openid-configuration` and `GET /.well-known/jwks.json` are public and list every agent's key (`kid`, `x`, `y`) so a cloud's workload-identity federation can check the token. Not verified against a real AWS, Entra or Google provider: the runtime must be reachable over HTTPS at the issuer URL, which is a deployment step (for example a reverse proxy route to those two paths), and each provider's rules on `aud`, `sub` and key rotation still need a live test.

## Keys

Each agent has its own Ed25519 key, derived as `sha256("sentra-agent-identity-v1\0" || recording key || agent name)`. Nothing new is stored. Changing the recording key rotates every agent key at once; one agent's key reveals nothing about another's. Rotation therefore invalidates tokens at the next check, since verifiers fetch the key again.

## Token

A standard JWT, `alg: EdDSA`, header `kid` = first 16 hex characters of the key's SHA-256. Claims: `iss` (`sentra`), `sub` (`agent:<name>`), `agent`, `version` (the live version when issued), `aud`, `iat`, `exp`, `jti`.

- `audience` is required (1 to 200 plain characters) and the token is only good for it: the party checking must compare `aud` with its own name.
- `ttl_seconds` defaults to 300, at most 900.
- A paused or halted agent gets no token (409).
- Each issue is journaled as `identity.issue` (agent, version, audience, ttl, `jti`); the token itself is never kept.

## Checking

`GET /v1/agents/{name}/identity-key` returns `public_key` (hex), `x` (base64url) and `kid`. Verify the signature, then `iss`, `aud` and `exp`. `agent-runtime/src/identity.rs` has `verify` as a reference.

## Calling another service as this agent

An agent manifest can list `identity_hosts` (up to 20 lower-case host names). For a brokered request to one of them, the egress broker adds `X-Sentra-Agent-Identity: <token>`: a fresh token (60 seconds, audience = the host name without port, `iss`/`sub`/`agent`/`version` of the running session). The request still goes through the normal egress policy, approvals, credentials and audit; the header only says who is calling, and it does not grant anything.

- Only the JSON egress API adds the header. A CONNECT tunnel through the forward proxy (`ZYVOR_AGENT_PROXY_LISTEN`) is opaque, so a tunnel to a listed host is refused (403) and the agent must use the brokered API for it. A host reached through TLS interception (a credential the proxy injects) goes through the broker and gets the header.
- A caller-supplied `X-Sentra-Agent-Identity` header is always dropped, so an agent cannot present another's identity.
- Fail closed: if the host is listed but `ZYVOR_AGENT_RECORDING_KEY` is not set, the request is refused with 503 instead of going out anonymous.
- The receiving side must check the signature against `GET /v1/agents/{name}/identity-key` on the issuing runtime and compare `aud` with its own host name.

## Not built

- No revocation list: a token is good until it expires, so the 15-minute cap is the limit. Pausing the agent stops new tokens, not ones already issued.
- The agent itself cannot ask for a token from inside its sandbox; minting is an operator call.

Trust-policy examples and key rotation: [agent-identity-federation.md](agent-identity-federation.md).
