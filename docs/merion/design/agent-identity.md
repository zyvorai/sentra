# Agent identity

A short-lived signed token that says "this is agent X at version Y", for another service to check. It is the base for agent-to-agent calls (A2A), which are not built yet.

**Built:** `POST /v1/agents/{name}/identity-token` (admin) and `GET /v1/agents/{name}/identity-key`. Needs `ZYVOR_AGENT_RECORDING_KEY`; without it both answer 404.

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

## Not built

- No revocation list: a token is good until it expires, so the 15-minute cap is the limit. Pausing the agent stops new tokens, not ones already issued.
- Nothing attaches a token automatically yet; the egress broker will do that for A2A calls.
- The agent itself cannot ask for a token from inside its sandbox; minting is an operator call.
