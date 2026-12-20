# Agent identity federation: trust policies and key rotation

> Generator, checks and the provider facts re-read on 2026-12-20: [cloud/identity.md](../../cloud/identity.md). That page corrects two statements below: AWS lists ES256 for OIDC providers (and caps the key set at 100 EC keys), and Google documents RS256 and ES256.

Companion to [agent-identity.md](agent-identity.md). It shows how a cloud is told to trust a Sentra agent's ES256 token, and how to rotate the signing key. **None of the cloud snippets below has been run against a real AWS, Entra or Google account.** They follow each provider's published workload-identity-federation model; check the field names and the accepted signing algorithms in the provider's current documentation before relying on them.

## What the token looks like

Request one with `POST /v1/agents/{name}/identity-token` and `{"audience": "<value the cloud expects>", "alg": "ES256"}`. The JWT carries:

| Claim | Value |
|---|---|
| `iss` | `ZYVOR_AGENT_IDENTITY_ISSUER` (an https URL, no trailing slash) |
| `sub` | `agent:<agent name>` |
| `aud` | the audience you asked for |
| `agent`, `version` | the agent and its live version |
| `exp`, `iat`, `jti` | short lifetime (default and maximum set by the runtime) |

The header `kid` names the key in `/.well-known/jwks.json`. A stopped agent gets no token.

## Before any cloud can use it

- The runtime's `/.well-known/openid-configuration` and `/.well-known/jwks.json` must be reachable by the cloud at the issuer URL, over HTTPS with a certificate the cloud trusts. A self-signed certificate (the lab host's default) will not work, and the runtime is loopback-only by default. Put a reverse proxy in front that forwards only those two paths.
- The two routes are public and hold public keys only.
- Each trust policy should pin `sub` to the agent (or a set of agents), never accept any subject from the issuer.

## AWS (IAM OIDC provider, `AssumeRoleWithWebIdentity`)

1. IAM, Identity providers, add an OpenID Connect provider with the issuer URL and the audience (client ID) you will request, for example `sts.amazonaws.com`.
2. A role whose trust policy names that provider and pins the audience and subject (the condition keys are the issuer host and path, without `https://`):

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"Federated": "arn:aws:iam::<account>:oidc-provider/sentra.example.com"},
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {"StringEquals": {
      "sentra.example.com:aud": "sts.amazonaws.com",
      "sentra.example.com:sub": "agent:invoice-bot"
    }}
  }]
}
```

3. The agent calls STS `AssumeRoleWithWebIdentity` with the token. AWS's documentation lists RSA and ECDSA signing algorithms for OIDC providers, which is why ES256 exists; EdDSA is not listed.

## Microsoft Entra (federated identity credential)

On the app registration, Certificates and secrets, Federated credentials, scenario "Other issuer":

- Issuer: the issuer URL. Subject identifier: `agent:invoice-bot` (an exact match). Audience: `api://AzureADTokenExchange`.
- The agent requests its token with that audience, then calls the Entra token endpoint with `grant_type=client_credentials`, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and `client_assertion=<token>`.
- Entra's accepted signing algorithms for external issuers are not confirmed here; check before use.

## Google Cloud (Workload Identity Federation)

1. Create a workload identity pool and an OIDC provider with the issuer URL, an allowed audience, and the attribute mapping `google.subject=assertion.sub`.
2. Let that subject act as a service account:

```
gcloud iam service-accounts add-iam-policy-binding <sa>@<project>.iam.gserviceaccount.com \
  --role roles/iam.workloadIdentityUser \
  --member "principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/agent:invoice-bot"
```

3. The agent exchanges the token at Google's STS endpoint, then impersonates the service account. Google's page says OIDC tokens are signed with RS256 or ES256 (re-read 2026-12-20; see [cloud/identity.md](../../cloud/identity.md)).

## Rotating the signing key

Each agent's ES256 key is derived from the recording key plus a **generation** number. Generation 0 is the original key, so turning rotation on changes nothing until you raise the number.

| Setting | Meaning |
|---|---|
| `ZYVOR_AGENT_IDENTITY_KEY_GENERATION` | the generation that signs new tokens (default 0) |
| `ZYVOR_AGENT_IDENTITY_PREVIOUS_GENERATIONS` | comma-separated older generations still listed in `jwks.json` |

To rotate:

1. Set the key generation to 1 and the previous list to `0`. Restart. New tokens use generation 1 (a new `kid`); the key set lists both, so tokens issued before the restart still check until they expire.
2. Wait longer than the longest token lifetime (the maximum `ttl_seconds`). A cloud may also cache the key set for a while, so wait for its cache to expire too.
3. Remove `0` from the previous list and restart. Generation 0 is no longer published and its tokens are refused.

To roll back, put the old number back as the current generation. A malformed list makes the runtime refuse to start rather than ignore it.

Rotating the **recording key itself** is a different thing: it changes every derived key at once and also affects signed recordings and evidence packs. This setting does not cover that.
