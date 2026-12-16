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
    let token = issue(&seed, &name, &agent.version, audience, ttl, now, jti);
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "identity.issue",
            Some(name.clone()),
            json!({"agent": name, "version": agent.version, "audience": audience, "ttl_seconds": ttl, "jti": jti}),
        )
        .await;
    Ok(Json(json!({
        "token": token, "expires_at": now + ttl as i64, "audience": audience, "agent": name, "version": agent.version,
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

#[cfg(test)]
mod tests {
    use super::*;

    const SEED: [u8; 32] = [7; 32];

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
}
