// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Per-agent identity: a short-lived signed token that says "this is agent X, version Y", for another
//! service (or, later, another agent) to check.
//!
//! Each agent has its own Ed25519 key, derived from the recording key (`ZYVOR_AGENT_RECORDING_KEY`) and the
//! agent's name, so nothing new is stored: changing the recording key rotates every agent key at once, and
//! one agent's key tells nothing about another's. Tokens are standard JWTs (`alg: EdDSA`) so any library can
//! verify them against the public key from `GET /v1/agents/{name}/identity-key`.
//!
//! A token is bound to one audience (the party that will accept it), lives at most 15 minutes, and is never
//! issued for a halted agent. Every issue is journaled (agent, audience, expiry, token id; never the token).

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    AppState,
};
use axum::{
    extract::{Path, State},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chrono::Utc;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

pub const ISSUER: &str = "sentra";
pub const DEFAULT_TTL_SECS: u64 = 300;
pub const MAX_TTL_SECS: u64 = 900;
const MAX_AUDIENCE: usize = 200;

/// The agent's signing key: sha256 over a fixed label, the recording key and the agent name.
fn agent_key(seed: &[u8; 32], agent: &str) -> SigningKey {
    let mut h = Sha256::new();
    h.update(b"sentra-agent-identity-v1\0");
    h.update(seed);
    h.update(agent.as_bytes());
    SigningKey::from_bytes(&h.finalize().into())
}

/// A short key id: the first 16 hex characters of the public key's digest.
fn kid(public: &[u8; 32]) -> String {
    hex::encode(&Sha256::digest(public)[..8])
}

pub fn public_key(seed: &[u8; 32], agent: &str) -> [u8; 32] {
    agent_key(seed, agent).verifying_key().to_bytes()
}

/// The agent's ES256 (P-256) key, for services whose federation accepts only RSA or ECDSA tokens. Derived like
/// [`agent_key`] under its own label; a counter byte retries the (2^-32 likely) case where the digest is not a valid scalar.
///
/// `generation` is the rotation counter. Generation 0 is the original derivation, so keys (and `kid`s) published before
/// rotation existed do not change; a higher generation mixes the number in and gives a different key.
fn es256_key(seed: &[u8; 32], agent: &str, generation: u32) -> p256::ecdsa::SigningKey {
    for n in 0u8..=255 {
        let mut h = Sha256::new();
        h.update(b"sentra-agent-identity-es256-v1\0");
        h.update(seed);
        h.update(agent.as_bytes());
        if generation > 0 {
            h.update(b"\0gen\0");
            h.update(generation.to_be_bytes());
        }
        h.update([n]);
        if let Ok(k) = p256::ecdsa::SigningKey::from_slice(&h.finalize()) {
            return k;
        }
    }
    unreachable!("256 digests in a row were not valid P-256 scalars")
}

/// The uncompressed public point (x, y), 32 bytes each.
fn es256_xy(key: &p256::ecdsa::SigningKey) -> ([u8; 32], [u8; 32]) {
    let point = key.verifying_key().to_sec1_point(false);
    let mut x = [0u8; 32];
    let mut y = [0u8; 32];
    x.copy_from_slice(point.x().expect("uncompressed point has x"));
    y.copy_from_slice(point.y().expect("uncompressed point has y"));
    (x, y)
}

fn es256_kid(x: &[u8; 32], y: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(x);
    h.update(y);
    hex::encode(&h.finalize()[..8])
}

/// The agent's JWK for the issuer's key set.
pub fn es256_jwk(seed: &[u8; 32], agent: &str, generation: u32) -> Value {
    let (x, y) = es256_xy(&es256_key(seed, agent, generation));
    json!({"kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": es256_kid(&x, &y),
           "x": B64.encode(x), "y": B64.encode(y)})
}

/// Like [`issue`] but signed with ES256 and carrying `issuer` (an https URL) as `iss`, so a cloud's workload-identity
/// federation can fetch the key set from `{issuer}/.well-known/jwks.json` and check the token.
#[allow(clippy::too_many_arguments)]
pub fn issue_es256(
    seed: &[u8; 32],
    generation: u32,
    issuer: &str,
    agent: &str,
    version: &str,
    audience: &str,
    ttl: u64,
    now: i64,
    jti: Uuid,
) -> String {
    use p256::ecdsa::signature::Signer;
    let key = es256_key(seed, agent, generation);
    let (x, y) = es256_xy(&key);
    let header = json!({"alg": "ES256", "typ": "JWT", "kid": es256_kid(&x, &y)});
    let claims = json!({
        "iss": issuer, "sub": format!("agent:{agent}"), "agent": agent, "version": version,
        "aud": audience, "iat": now, "exp": now + ttl as i64, "jti": jti,
    });
    let signing_input = format!(
        "{}.{}",
        B64.encode(header.to_string()),
        B64.encode(claims.to_string())
    );
    let sig: p256::ecdsa::Signature = key.sign(signing_input.as_bytes());
    format!("{signing_input}.{}", B64.encode(sig.to_bytes()))
}

/// Check an ES256 token against the key set a federation would fetch: signature by the key named in `kid`, issuer,
/// audience and expiry. Returns the claims.
pub fn verify_es256(
    token: &str,
    jwks: &Value,
    issuer: &str,
    audience: &str,
    now: i64,
) -> Result<Value, &'static str> {
    use p256::ecdsa::signature::Verifier;
    let mut parts = token.split('.');
    let (Some(h), Some(c), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("not a token");
    };
    let header: Value = serde_json::from_slice(&B64.decode(h).map_err(|_| "malformed header")?)
        .map_err(|_| "malformed header")?;
    if header["alg"] != "ES256" {
        return Err("unsupported algorithm");
    }
    let jwk = jwks["keys"]
        .as_array()
        .and_then(|keys| keys.iter().find(|k| k["kid"] == header["kid"]))
        .ok_or("no key with that kid")?;
    let coord = |name: &str| -> Result<[u8; 32], &'static str> {
        B64.decode(jwk[name].as_str().unwrap_or_default())
            .ok()
            .and_then(|b| <[u8; 32]>::try_from(b).ok())
            .ok_or("malformed key")
    };
    let mut sec1 = vec![4u8];
    sec1.extend_from_slice(&coord("x")?);
    sec1.extend_from_slice(&coord("y")?);
    let key = p256::ecdsa::VerifyingKey::from_sec1_bytes(&sec1).map_err(|_| "malformed key")?;
    let sig = B64
        .decode(s)
        .ok()
        .and_then(|b| p256::ecdsa::Signature::from_slice(&b).ok())
        .ok_or("malformed signature")?;
    key.verify(format!("{h}.{c}").as_bytes(), &sig)
        .map_err(|_| "the signature does not match")?;
    let claims: Value = serde_json::from_slice(&B64.decode(c).map_err(|_| "malformed claims")?)
        .map_err(|_| "malformed claims")?;
    if claims["iss"] != issuer {
        return Err("wrong issuer");
    }
    if claims["aud"] != audience {
        return Err("wrong audience");
    }
    if claims["exp"].as_i64().is_none_or(|e| e <= now) {
        return Err("the token has expired");
    }
    Ok(claims)
}

/// Sign a token for `agent` at version `version`, valid for `ttl` seconds from `now` (unix seconds).
pub fn issue(
    seed: &[u8; 32],
    agent: &str,
    version: &str,
    audience: &str,
    ttl: u64,
    now: i64,
    jti: Uuid,
) -> String {
    let key = agent_key(seed, agent);
    let header = json!({"alg": "EdDSA", "typ": "JWT", "kid": kid(&key.verifying_key().to_bytes())});
    let claims = json!({
        "iss": ISSUER, "sub": format!("agent:{agent}"), "agent": agent, "version": version,
        "aud": audience, "iat": now, "exp": now + ttl as i64, "jti": jti,
    });
    let signing_input = format!(
        "{}.{}",
        B64.encode(header.to_string()),
        B64.encode(claims.to_string())
    );
    let sig = key.sign(signing_input.as_bytes());
    format!("{signing_input}.{}", B64.encode(sig.to_bytes()))
}

/// The agent a token says it is from, read WITHOUT checking anything. Use it only to pick which public key to
/// pass to [`verify`], which is what makes the claim true.
pub fn claimed_agent(token: &str) -> Option<String> {
    let claims = token.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&B64.decode(claims).ok()?).ok()?;
    claims["agent"].as_str().map(str::to_string)
}

/// Check a token against an agent's public key: signature, issuer, audience and expiry. Returns the claims.
pub fn verify(
    token: &str,
    public: &[u8; 32],
    audience: &str,
    now: i64,
) -> Result<Value, &'static str> {
    let mut parts = token.split('.');
    let (Some(h), Some(c), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err("not a token");
    };
    let header: Value = serde_json::from_slice(&B64.decode(h).map_err(|_| "malformed header")?)
        .map_err(|_| "malformed header")?;
    if header["alg"] != "EdDSA" {
        return Err("unsupported algorithm");
    }
    let sig = B64
        .decode(s)
        .ok()
        .and_then(|b| Signature::from_slice(&b).ok())
        .ok_or("malformed signature")?;
    VerifyingKey::from_bytes(public)
        .map_err(|_| "malformed key")?
        .verify(format!("{h}.{c}").as_bytes(), &sig)
        .map_err(|_| "the signature does not match")?;
    let claims: Value = serde_json::from_slice(&B64.decode(c).map_err(|_| "malformed claims")?)
        .map_err(|_| "malformed claims")?;
    if claims["iss"] != ISSUER {
        return Err("wrong issuer");
    }
    if claims["aud"] != audience {
        return Err("wrong audience");
    }
    if claims["exp"].as_i64().is_none_or(|e| e <= now) {
        return Err("the token has expired");
    }
    Ok(claims)
}

#[derive(Deserialize)]
pub(crate) struct TokenRequest {
    pub(crate) audience: String,
    #[serde(default)]
    pub(crate) ttl_seconds: Option<u64>,
    /// `EdDSA` (default) or `ES256`. ES256 needs `ZYVOR_AGENT_IDENTITY_ISSUER`.
    #[serde(default)]
    pub(crate) alg: Option<String>,
}

/// `POST /v1/agents/{name}/identity-token`: a short-lived token for the agent's live version.
pub(crate) async fn issue_token(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(req): Json<TokenRequest>,
) -> ApiResult<Json<Value>> {
    let Some(seed) = state.config.recording_key else {
        return Err(ApiError::not_found("agent identity is not enabled"));
    };
    let audience = req.audience.trim();
    if audience.is_empty()
        || audience.chars().count() > MAX_AUDIENCE
        || audience.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request(
            "audience must be 1 to 200 characters of plain text",
        ));
    }
    let ttl = req.ttl_seconds.unwrap_or(DEFAULT_TTL_SECS);
    if !(1..=MAX_TTL_SECS).contains(&ttl) {
        return Err(ApiError::bad_request(format!(
            "ttl_seconds must be between 1 and {MAX_TTL_SECS}"
        )));
    }
    let Some(agent) = state.store.get_agent(&name).await else {
        return Err(ApiError::not_found("agent not found"));
    };
    if let Some(why) = state.store.halt.blocked(&name).await {
        return Err(ApiError::conflict(format!(
            "no identity for a stopped agent: {why}"
        )));
    }
    let jti = Uuid::new_v4();
    let now = Utc::now().timestamp();
    let alg = req.alg.as_deref().unwrap_or("EdDSA");
    let token = match alg {
        "EdDSA" => issue(&seed, &name, &agent.version, audience, ttl, now, jti),
        "ES256" => {
            let Some(issuer) = state.config.identity_issuer.as_deref() else {
                return Err(ApiError::bad_request(
                    "ES256 tokens need ZYVOR_AGENT_IDENTITY_ISSUER to be set",
                ));
            };
            issue_es256(
                &seed,
                state.config.identity_key_generation,
                issuer,
                &name,
                &agent.version,
                audience,
                ttl,
                now,
                jti,
            )
        }
        _ => return Err(ApiError::bad_request("alg must be EdDSA or ES256")),
    };
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "identity.issue",
            Some(name.clone()),
            json!({"agent": name, "version": agent.version, "audience": audience, "alg": alg, "ttl_seconds": ttl, "jti": jti}),
        )
        .await;
    Ok(Json(json!({
        "token": token, "alg": alg, "expires_at": now + ttl as i64, "audience": audience, "agent": name, "version": agent.version,
    })))
}

/// `GET /v1/agents/{name}/identity-key`: the public key to check this agent's tokens with.
pub(crate) async fn identity_key(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let Some(seed) = state.config.recording_key else {
        return Err(ApiError::not_found("agent identity is not enabled"));
    };
    if state.store.get_agent(&name).await.is_none() {
        return Err(ApiError::not_found("agent not found"));
    }
    let pk = public_key(&seed, &name);
    Ok(Json(json!({
        "agent": name, "issuer": ISSUER, "alg": "EdDSA", "kid": kid(&pk),
        "public_key": hex::encode(pk), "x": B64.encode(pk),
    })))
}

/// The generations whose keys the key set lists: the current one first, then the previous ones, without repeats.
fn published_generations(current: u32, previous: &[u32]) -> Vec<u32> {
    let mut out = vec![current];
    for g in previous {
        if !out.contains(g) {
            out.push(*g);
        }
    }
    out
}

/// `GET /.well-known/openid-configuration`: just enough discovery for a workload-identity federation to find the keys.
/// Public (it holds no secret); 404 until `ZYVOR_AGENT_IDENTITY_ISSUER` and a recording key are set.
pub(crate) async fn openid_configuration(
    State(state): State<Arc<AppState>>,
) -> ApiResult<Json<Value>> {
    let (Some(issuer), Some(_)) = (
        state.config.identity_issuer.as_deref(),
        state.config.recording_key,
    ) else {
        return Err(ApiError::not_found(
            "agent identity federation is not enabled",
        ));
    };
    Ok(Json(discovery_document(issuer)))
}

/// The discovery document for `issuer`. A function of its own so the shared contract test can check it.
fn discovery_document(issuer: &str) -> Value {
    json!({
        "issuer": issuer,
        "jwks_uri": format!("{issuer}/.well-known/jwks.json"),
        "id_token_signing_alg_values_supported": ["ES256"],
        "subject_types_supported": ["public"],
        "response_types_supported": ["id_token"],
        "claims_supported": ["iss", "sub", "aud", "exp", "iat", "jti", "agent", "version"],
    })
}

/// `GET /.well-known/jwks.json`: the ES256 public key of every agent. Public keys only.
pub(crate) async fn jwks(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let (Some(_), Some(seed)) = (
        state.config.identity_issuer.as_deref(),
        state.config.recording_key,
    ) else {
        return Err(ApiError::not_found(
            "agent identity federation is not enabled",
        ));
    };
    // The current generation signs; the previous ones stay listed so tokens issued before a rotation still check.
    let cfg = &state.config;
    let generations = published_generations(
        cfg.identity_key_generation,
        &cfg.identity_previous_generations,
    );
    let keys: Vec<Value> = state
        .store
        .list_agents()
        .await
        .iter()
        .flat_map(|a| generations.iter().map(|g| es256_jwk(&seed, &a.name, *g)))
        .collect();
    Ok(Json(json!({ "keys": keys })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEED: [u8; 32] = [7; 32];

    #[test]
    fn an_es256_token_checks_against_the_published_key_set() {
        let issuer = "https://sentra.example.com";
        let jwks = json!({"keys": [es256_jwk(&SEED, "a", 0), es256_jwk(&SEED, "b", 0)]});
        let t = issue_es256(
            &SEED,
            0,
            issuer,
            "a",
            "v1",
            "sts.example",
            60,
            1000,
            Uuid::nil(),
        );
        let claims = verify_es256(&t, &jwks, issuer, "sts.example", 1010).unwrap();
        assert_eq!(claims["sub"], "agent:a");
        assert_eq!(claims["iss"], issuer);
        // Wrong audience, wrong issuer and expiry are refused.
        assert_eq!(
            verify_es256(&t, &jwks, issuer, "other", 1010),
            Err("wrong audience")
        );
        assert_eq!(
            verify_es256(&t, &jwks, "https://evil.example", "sts.example", 1010),
            Err("wrong issuer")
        );
        assert_eq!(
            verify_es256(&t, &jwks, issuer, "sts.example", 1061),
            Err("the token has expired")
        );
    }

    #[test]
    fn an_es256_token_is_refused_when_its_key_is_not_in_the_set() {
        let issuer = "https://sentra.example.com";
        let t = issue_es256(&SEED, 0, issuer, "a", "v1", "x", 60, 1000, Uuid::nil());
        let only_b = json!({"keys": [es256_jwk(&SEED, "b", 0)]});
        assert_eq!(
            verify_es256(&t, &only_b, issuer, "x", 1010),
            Err("no key with that kid")
        );
        // A key set from another seed has other kids, so the token is refused rather than checked against the wrong key.
        let other = json!({"keys": [es256_jwk(&[9; 32], "a", 0)]});
        assert_eq!(
            verify_es256(&t, &other, issuer, "x", 1010),
            Err("no key with that kid")
        );
        // An EdDSA token is not an ES256 token.
        let ed = issue(&SEED, "a", "v1", "x", 60, 1000, Uuid::nil());
        assert_eq!(
            verify_es256(&ed, &only_b, issuer, "x", 1010),
            Err("unsupported algorithm")
        );
    }

    #[test]
    fn a_rotated_key_set_still_checks_old_tokens_until_the_old_generation_is_dropped() {
        let issuer = "https://sentra.example";
        let old = issue_es256(&SEED, 0, issuer, "a", "v1", "x", 60, 1000, Uuid::nil());
        let new = issue_es256(&SEED, 1, issuer, "a", "v1", "x", 60, 1000, Uuid::nil());
        // After rotating to generation 1 the set lists both, so tokens from before the rotation keep working.
        let both = json!({"keys": [es256_jwk(&SEED, "a", 1), es256_jwk(&SEED, "a", 0)]});
        assert!(verify_es256(&old, &both, issuer, "x", 1010).is_ok());
        assert!(verify_es256(&new, &both, issuer, "x", 1010).is_ok());
        // Once the old generation is dropped, its tokens are refused and the new ones still pass.
        let only_new = json!({"keys": [es256_jwk(&SEED, "a", 1)]});
        assert!(verify_es256(&old, &only_new, issuer, "x", 1010).is_err());
        assert!(verify_es256(&new, &only_new, issuer, "x", 1010).is_ok());
    }

    #[test]
    fn generation_zero_is_the_original_key_and_other_generations_differ() {
        assert_ne!(
            es256_jwk(&SEED, "a", 0)["kid"],
            es256_jwk(&SEED, "a", 1)["kid"]
        );
        assert_ne!(
            es256_jwk(&SEED, "a", 1)["kid"],
            es256_jwk(&SEED, "a", 2)["kid"]
        );
        assert_eq!(es256_jwk(&SEED, "a", 3), es256_jwk(&SEED, "a", 3));
    }

    #[test]
    fn the_key_set_lists_the_current_generation_first_without_repeats() {
        assert_eq!(published_generations(2, &[1, 2, 0, 1]), vec![2, 1, 0]);
        assert_eq!(published_generations(0, &[]), vec![0]);
    }

    #[test]
    fn es256_keys_are_stable_and_differ_per_agent() {
        assert_eq!(es256_jwk(&SEED, "a", 0), es256_jwk(&SEED, "a", 0));
        assert_ne!(
            es256_jwk(&SEED, "a", 0)["kid"],
            es256_jwk(&SEED, "b", 0)["kid"]
        );
        assert_ne!(
            es256_jwk(&SEED, "a", 0)["x"],
            es256_jwk(&[8; 32], "a", 0)["x"]
        );
    }

    fn token(agent: &str, aud: &str, ttl: u64, now: i64) -> String {
        issue(&SEED, agent, "v1", aud, ttl, now, Uuid::nil())
    }

    #[test]
    fn a_token_verifies_for_its_audience_until_it_expires() {
        let t = token("a", "https://b.example", 60, 1000);
        let pk = public_key(&SEED, "a");
        let c = verify(&t, &pk, "https://b.example", 1030).unwrap();
        assert_eq!(c["sub"], "agent:a");
        assert_eq!(c["version"], "v1");
        assert_eq!(c["exp"], 1060);
        assert_eq!(
            verify(&t, &pk, "https://b.example", 1060),
            Err("the token has expired")
        );
        assert_eq!(
            verify(&t, &pk, "https://other.example", 1030),
            Err("wrong audience")
        );
    }

    #[test]
    fn another_agents_key_a_changed_payload_or_junk_is_refused() {
        let t = token("a", "x", 60, 1000);
        assert_eq!(
            verify(&t, &public_key(&SEED, "b"), "x", 1001),
            Err("the signature does not match")
        );
        assert_eq!(
            verify(&t, &public_key(&[8; 32], "a"), "x", 1001),
            Err("the signature does not match")
        );
        let mut parts: Vec<String> = t.split('.').map(str::to_string).collect();
        parts[1] = B64.encode(
            json!({"iss": "sentra", "aud": "x", "exp": 9_999_999_999i64, "sub": "agent:admin"})
                .to_string(),
        );
        assert_eq!(
            verify(&parts.join("."), &public_key(&SEED, "a"), "x", 1001),
            Err("the signature does not match")
        );
        for junk in ["", "a.b", "a.b.c.d", "!!.!!.!!"] {
            assert!(verify(junk, &public_key(&SEED, "a"), "x", 0).is_err());
        }
    }

    #[test]
    fn a_token_signed_with_another_algorithm_header_is_refused() {
        let t = token("a", "x", 60, 1000);
        let mut parts: Vec<String> = t.split('.').map(str::to_string).collect();
        parts[0] = B64.encode(json!({"alg": "none"}).to_string());
        assert_eq!(
            verify(&parts.join("."), &public_key(&SEED, "a"), "x", 1001),
            Err("unsupported algorithm")
        );
    }
    /// The fields a cloud's trust configuration relies on, shared with `tests/cloud/test_identity_config.py` through
    /// `tests/fixtures/cloud/identity/contract.json`: change the runtime's token, key or discovery shape and both sides must move.
    #[test]
    fn cloud_contract_matches_the_shared_fixture() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/fixtures/cloud/identity/contract.json"
        );
        let contract: Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let keys = |v: &Value| -> Vec<String> {
            let mut k: Vec<String> = v.as_object().unwrap().keys().cloned().collect();
            k.sort();
            k
        };
        let want = |name: &str| -> Vec<String> {
            let mut w: Vec<String> = contract[name]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_string())
                .collect();
            w.sort();
            w
        };
        let issuer = "https://sentra.example.com";
        let t = issue_es256(
            &SEED,
            0,
            issuer,
            "invoice-bot",
            "v1",
            "sts.amazonaws.com",
            60,
            1000,
            Uuid::nil(),
        );
        let parts: Vec<&str> = t.split('.').collect();
        let header: Value = serde_json::from_slice(&B64.decode(parts[0]).unwrap()).unwrap();
        let claims: Value = serde_json::from_slice(&B64.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(keys(&header), want("token_header"));
        assert_eq!(keys(&claims), want("token_claims"));
        assert_eq!(
            claims["sub"].as_str().unwrap(),
            format!(
                "{}invoice-bot",
                contract["subject_prefix"].as_str().unwrap()
            )
        );
        assert_eq!(keys(&es256_jwk(&SEED, "invoice-bot", 0)), want("jwk"));
        let disc = discovery_document(issuer);
        assert_eq!(keys(&disc), want("discovery"));
        assert_eq!(
            disc["id_token_signing_alg_values_supported"],
            contract["discovery_alg"]
        );
        // an EC key set never carries the private scalar
        assert!(es256_jwk(&SEED, "invoice-bot", 0).get("d").is_none());
    }
}
