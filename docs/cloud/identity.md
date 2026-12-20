# Cloud identity for agents

A Sentra agent can hold a short-lived signed token that a cloud accepts in place of a stored key. Sentra issues it (`POST /v1/agents/{name}/identity-token`, ES256, claims below); the cloud is told to trust it. This page turns the earlier [design notes](../merion/design/agent-identity-federation.md) into a generator and checks, and adds what the providers document. **Nothing here has run against a real AWS, Entra or Google account.**

## The contract

The runtime's output is pinned by `tests/fixtures/cloud/identity/contract.json`. The runtime asserts it (`cloud_contract_matches_the_shared_fixture` in `agent-runtime/src/identity.rs`, run with `cargo test identity`) and so does the generator (`tests/cloud/test_identity_config.py`):

| Part | Fields |
|---|---|
| token header | `alg` (ES256), `kid`, `typ` |
| token claims | `iss`, `sub` (`agent:<name>`), `aud`, `agent`, `version`, `iat`, `exp`, `jti` |
| key (JWK) | `kty` EC, `crv` P-256, `alg` ES256, `use` sig, `kid`, `x`, `y`: public values only |
| discovery | `issuer`, `jwks_uri`, `id_token_signing_alg_values_supported` (ES256), `subject_types_supported`, `response_types_supported`, `claims_supported` |

## Generate the trust configuration

```bash
scripts/cloud/identity-config.py aws   --issuer https://sentra.example.com --agent invoice-bot --account 123456789012
scripts/cloud/identity-config.py entra --issuer https://sentra.example.com --agent invoice-bot
scripts/cloud/identity-config.py gcp   --issuer https://sentra.example.com --agent invoice-bot --audience sentra \
    --project-number 123456789 --pool sentra-pool --provider sentra-oidc --service-account sa@proj.iam.gserviceaccount.com
```

Each prints JSON (the GCP one also prints the `gcloud` commands). It pins the **exact** subject `agent:<name>` and one audience, and refuses a wildcard, an issuer that is not `https://` or ends in `/`, an agent name the runtime itself would reject, a port in an AWS issuer, and a project id where GCP needs the number. It sends nothing anywhere.

Check what your runtime actually serves before pointing a cloud at it:

```bash
curl -s $ISSUER/.well-known/openid-configuration > discovery.json
curl -s $ISSUER/.well-known/jwks.json > jwks.json
scripts/cloud/identity-config.py check --issuer $ISSUER --discovery discovery.json --jwks jwks.json --provider aws \
    [--token token.txt --audience sts.amazonaws.com]
```

It reports a missing discovery field, a key set that carries a private parameter, a token whose `iss`/`aud`/`kid`/expiry is wrong, and AWS's key-count limit (below). It does not verify the signature; the runtime's own `verify_es256` does that (Rust unit tests).

## What each provider documents (read 2026-12-20)

| | Documented | Source |
|---|---|---|
| AWS | IAM OIDC provider URL must be `https://`, case-sensitive, no query, no port. Discovery document must hold `issuer`, `jwks_uri`, `claims_supported` (with `aud`, `iat`, `iss`), `response_types_supported: id_token`, `subject_types_supported: public`, `id_token_signing_alg_values_supported` (RS256, RS384, RS512, **ES256**, ES384, ES512). The key set may hold at most **100 RSA and 100 EC keys**, and must not contain private parameters (`d`, and the RSA ones) or STS fails with `InvalidIdentityToken`. | [IAM: create an OIDC provider](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html) |
| Entra | Federated credential fields: `name` (3 to 120 characters, alphanumeric, `-`, `_`), `issuer` (must match `iss`; no leading or trailing whitespace; at most 600 characters), `subject` (must match `sub` exactly), `audiences` (one value; recommended `api://AzureADTokenExchange`). No wildcards. Up to 20 credentials per app. The page does not state which signing algorithms an external issuer may use: **unconfirmed for ES256**. | [Create a trust relationship](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-create-trust) |
| GCP | `gcloud iam workload-identity-pools providers create-oidc ... --issuer-uri --allowed-audiences --attribute-mapping`; one claim must map to `google.subject`; single-subject principal `principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/<subject>`; "Tokens are signed using the RS256 or ES256 algorithm." | [Workload Identity Federation with other providers](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-providers) |

Consequences for Sentra:

- **AWS and the 100-key limit.** The key set lists every agent's key for every published generation. More than 100 agent-generations on one runtime breaks AWS federation for all of them. `check --provider aws` flags it. Run one runtime (one issuer) per group of agents, or keep `ZYVOR_AGENT_IDENTITY_PREVIOUS_GENERATIONS` short and rotate promptly.
- **Issuer reachability.** The clouds fetch the discovery and key set from the issuer URL over HTTPS with a certificate they trust. The runtime is loopback-only by default; put a reverse proxy in front that forwards only `/.well-known/openid-configuration` and `/.well-known/jwks.json`. A self-signed certificate does not work. The AWS page says it verifies the key endpoint's TLS certificate against its trusted CAs.
- **Entra and ES256** are unconfirmed: test with one agent before relying on it, or ask Microsoft.
- Rotation of the signing key is in the [design notes](../merion/design/agent-identity-federation.md#rotating-the-signing-key).

## Secrets in a cloud secret store

Sentra's own secrets (runtime token, JWT secret, admin password) are generated on the host and live in `$SENTRA_HOME/secrets` (mode 600). The provisioning modules deliberately give the instance **no** cloud identity, so nothing on it can read AWS Secrets Manager, GCP Secret Manager or Azure Key Vault by itself. Options, in order of preference:

1. **Federation, not stored keys.** For access to the agent's own cloud resources, use the token above. Nothing to store.
2. **Provider API keys for model calls** (`ANTHROPIC_API_KEY` and so on) belong in `secrets/runtime.env` on the instance; the host-side egress broker injects them after the request leaves the guest, so a guest never sees them ([install guide, step 7](../agents/operator/install.md)). Put the value there over SSH (`install -m 600`), not in Terraform variables or user-data, which end up in state and in the provider's metadata.
3. **Pulling from a secret store at boot** needs a host identity. If you accept that, give the instance a role/service account/managed identity that can read only those named secrets, and write them into `runtime.env` from a unit. This is not provided here and has not been tried; note that it also puts a credential-bearing identity on the host, which is what the [metadata guard](hardening.md#keep-guests-off-the-metadata-service) is for.

Back up `runtime.env` as a secret ([backup and restore](hardening.md#backup-and-restore)).
