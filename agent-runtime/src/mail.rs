// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Inbound email trigger.
//!
//! Sentra runs no SMTP server. A mail provider or relay (Postmark, SendGrid inbound parse, a Mailgun route, a
//! script on a mail host) POSTs one normalized JSON message to a webhook created with `kind: "email"`, signed
//! with the webhook's HMAC like any other hook. The relay, not Sentra, must have checked SPF/DKIM/DMARC: Sentra
//! only sees the address the relay chose to send, and trusts it only because the signature proves the relay sent it.
//!
//! The message is untrusted input. Lengths are capped, control and bidirectional-override characters are
//! stripped, the sender is the parsed address only (never a display name), and the run's session is tainted so
//! the same egress rules that apply after reading an untrusted web page apply to it. The journal records the
//! sender address, the message id and the outcome, never the subject or body.

use crate::{app::ApiError, audit::AuditPhase, model::WebhookRecord, AppState};
use axum::{http::StatusCode, Json};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// Whole request body.
const MAX_BODY: usize = 128 * 1024;
const MAX_SUBJECT_CHARS: usize = 200;
const MAX_TEXT_BYTES: usize = 64 * 1024;
const MAX_MESSAGE_ID_CHARS: usize = 255;
const MAX_SENDERS: usize = 100;

#[derive(Deserialize)]
struct Message {
    message_id: String,
    from: String,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    text: Option<String>,
    // `to` and `received_at` are accepted and ignored: the run does not need them.
}

fn strip_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{feff}'
        )
}

/// Body text without control characters (newline and tab stay) or invisible/bidi-override characters.
fn clean_text(s: &str) -> String {
    s.chars()
        .filter(|&c| c == '\n' || c == '\t' || !strip_char(c))
        .collect()
}

/// One line: line breaks and tabs become spaces, other control characters are dropped.
fn clean_line(s: &str) -> String {
    s.chars()
        .map(|c| {
            if matches!(c, '\n' | '\r' | '\t') {
                ' '
            } else {
                c
            }
        })
        .filter(|&c| !strip_char(c))
        .collect()
}

fn valid_domain(d: &str) -> bool {
    d.len() <= 253
        && d.contains('.')
        && d.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// A lower-cased `local@domain`, or None. Only plain ASCII addresses count.
fn valid_address(a: &str) -> Option<String> {
    let a = a.to_ascii_lowercase();
    let (local, domain) = a.split_once('@')?;
    let local_ok = !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'+/=?^_`{|}~.-".contains(&b));
    (a.len() <= 254 && local_ok && valid_domain(domain)).then_some(a)
}

/// The address a `From` value names. A display name is never consulted: with `Name <addr>` only the part
/// inside the last angle brackets counts, so `"boss@corp.com" <evil@x.com>` is `evil@x.com`.
pub(crate) fn parse_from(from: &str) -> Option<String> {
    let from = from.trim();
    if let Some(open) = from.rfind('<') {
        let rest = &from[open + 1..];
        let close = rest.find('>')?;
        if !rest[close + 1..].trim().is_empty() {
            return None;
        }
        valid_address(rest[..close].trim())
    } else {
        valid_address(from)
    }
}

/// Allowlist entries for a webhook: addresses or `@domain`, lower-cased, at least one.
pub(crate) fn clean_senders(senders: &[String]) -> Result<Vec<String>, String> {
    if senders.is_empty() {
        return Err("an email webhook needs senders: addresses or @domain entries".into());
    }
    if senders.len() > MAX_SENDERS {
        return Err(format!("at most {MAX_SENDERS} senders"));
    }
    let mut out: Vec<String> = Vec::new();
    for s in senders {
        let s = s.trim().to_ascii_lowercase();
        let ok = match s.strip_prefix('@') {
            Some(domain) => valid_domain(domain),
            None => valid_address(&s).is_some(),
        };
        if !ok {
            return Err(format!(
                "sender '{s}' must be an address (alice@example.com) or a domain (@example.com)"
            ));
        }
        if !out.contains(&s) {
            out.push(s);
        }
    }
    Ok(out)
}

/// `@domain` matches that exact domain only (not its subdomains).
fn sender_allowed(senders: &[String], addr: &str) -> bool {
    let domain = addr.rsplit_once('@').map(|(_, d)| d).unwrap_or("");
    senders.iter().any(|s| match s.strip_prefix('@') {
        Some(d) => d == domain,
        None => s == addr,
    })
}

async fn journal(
    state: &AppState,
    hook: &WebhookRecord,
    outcome: &str,
    from: Option<&str>,
    message_id: Option<&str>,
) {
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            format!("mail.{outcome}"),
            Some(hook.agent.clone()),
            json!({
                "webhook_id": hook.id,
                "from": from,
                "message_id": message_id,
                "outcome": outcome,
            }),
        )
        .await;
}

/// A refused message that never got as far as a parsed sender: journaled without one.
async fn reject(
    state: &AppState,
    hook: &WebhookRecord,
    status: StatusCode,
    why: &'static str,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    journal(state, hook, "rejected", None, None).await;
    Err(match status {
        StatusCode::PAYLOAD_TOO_LARGE => ApiError::payload_too_large(why),
        _ => ApiError::bad_request(why),
    })
}

/// Handle a signed delivery for an email webhook (signature and enabled state are already checked).
pub(crate) async fn ingest(
    state: &Arc<AppState>,
    hook: WebhookRecord,
    body: &[u8],
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let (agent, user) = (hook.agent.clone(), hook.user_id.clone());
    ingest_with(state, hook, body, |input, request_id| async move {
        crate::schedules::admit(state, &agent, input, request_id, None, user).await
    })
    .await
}

/// [`ingest`] with the way a run is admitted passed in, so tests need no sandbox host.
async fn ingest_with<F, Fut>(
    state: &Arc<AppState>,
    mut hook: WebhookRecord,
    body: &[u8],
    start: F,
) -> Result<(StatusCode, Json<Value>), ApiError>
where
    F: FnOnce(Value, String) -> Fut,
    Fut: std::future::Future<Output = Result<uuid::Uuid, String>>,
{
    if body.len() > MAX_BODY {
        return reject(
            state,
            &hook,
            StatusCode::PAYLOAD_TOO_LARGE,
            "email body exceeds 128 KiB",
        )
        .await;
    }
    let Ok(msg) = serde_json::from_slice::<Message>(body) else {
        return reject(
            state,
            &hook,
            StatusCode::BAD_REQUEST,
            "expected a JSON object with message_id and from (subject and text optional)",
        )
        .await;
    };
    let message_id = clean_line(msg.message_id.trim());
    let message_id = message_id.trim();
    if message_id.is_empty() || message_id.chars().count() > MAX_MESSAGE_ID_CHARS {
        return reject(
            state,
            &hook,
            StatusCode::BAD_REQUEST,
            "message_id must be 1 to 255 characters",
        )
        .await;
    }
    let Some(from) = parse_from(&msg.from) else {
        return reject(
            state,
            &hook,
            StatusCode::BAD_REQUEST,
            "from is not a valid email address",
        )
        .await;
    };
    let subject = msg.subject.unwrap_or_default();
    let text = msg.text.unwrap_or_default();
    if subject.chars().count() > MAX_SUBJECT_CHARS {
        journal(state, &hook, "rejected", Some(&from), Some(message_id)).await;
        return Err(ApiError::bad_request("subject exceeds 200 characters"));
    }
    if text.len() > MAX_TEXT_BYTES {
        journal(state, &hook, "rejected", Some(&from), Some(message_id)).await;
        return Err(ApiError::payload_too_large("text exceeds 64 KiB"));
    }
    // Mail from anyone else is acknowledged (200) so the relay does not retry it, and goes no further.
    if !sender_allowed(&hook.senders, &from) {
        journal(state, &hook, "ignored", Some(&from), Some(message_id)).await;
        return Ok((
            StatusCode::OK,
            Json(json!({"ignored": true, "reason": "sender_not_allowed"})),
        ));
    }
    let digest = hex::encode(Sha256::digest(message_id.as_bytes()));
    let request_id = format!("mail:{}:{}", hook.id, &digest[..40]);
    if let Some(existing) = state
        .store
        .find_session_by_request_id(&hook.agent, &request_id)
        .await
    {
        journal(state, &hook, "duplicate", Some(&from), Some(message_id)).await;
        return Ok((
            StatusCode::OK,
            Json(json!({"duplicate": true, "session_id": existing.id})),
        ));
    }
    let elapsed = Utc::now()
        .signed_duration_since(hook.created_at)
        .num_seconds()
        .max(0) as u64;
    if let Some(reason) = hook.bounds.stop_reason(hook.runs, elapsed, 0.0, 0) {
        hook.enabled = false;
        hook.stopped_reason = Some(reason.to_string());
        let rejected = hook.clone();
        state
            .store
            .save_webhook(hook)
            .await
            .map_err(ApiError::internal)?;
        journal(state, &rejected, "rejected", Some(&from), Some(message_id)).await;
        return Err(ApiError::too_many(format!("webhook stopped: {reason}")));
    }
    let email = json!({
        "untrusted": true,
        "from": from,
        "subject": clean_line(&subject).trim(),
        "text": clean_text(&text),
        "message_id": message_id,
    });
    let mut input = hook.input.clone();
    if input.is_null() {
        input = json!({});
    }
    if let Some(object) = input.as_object_mut() {
        object.insert("email".into(), email);
    } else {
        input = json!({"webhook": input, "email": email});
    }
    let session_id = start(input, request_id)
        .await
        .map_err(ApiError::bad_gateway)?;
    // The taint is set when the session is admitted (`initial_taint`), so it holds from the first step.
    hook.runs = hook.runs.saturating_add(1);
    let started = hook.clone();
    state
        .store
        .save_webhook(hook)
        .await
        .map_err(ApiError::internal)?;
    journal(state, &started, "started", Some(&from), Some(message_id)).await;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"session_id": session_id})),
    ))
}

/// The taint a new session starts with. A run whose input carries an untrusted email starts tainted `email:<domain>`,
/// set at admission so no step can run before it. A caller who adds that marker to an ordinary session only makes
/// that session stricter.
pub(crate) fn initial_taint(input: &Value) -> Vec<String> {
    let email = match input.get("email") {
        Some(e) if e.get("untrusted") == Some(&Value::Bool(true)) => e,
        _ => return Vec::new(),
    };
    let from = email.get("from").and_then(Value::as_str).unwrap_or("");
    let domain = from.rsplit_once('@').map(|(_, d)| d).unwrap_or("unknown");
    vec![format!("email:{domain}")]
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_untrusted_email_in_the_input_taints_the_session_at_admission() {
        let tainted = json!({"email": {"untrusted": true, "from": "a@corp.com"}});
        assert_eq!(initial_taint(&tainted), ["email:corp.com"]);
        assert!(initial_taint(&json!({"email": {"from": "a@corp.com"}})).is_empty());
        assert!(initial_taint(&json!({"x": 1})).is_empty());
        assert_eq!(
            initial_taint(&json!({"email": {"untrusted": true}})),
            ["email:unknown"]
        );
    }

    use super::*;
    use crate::{
        model::{CreateWebhookRequest, LoopBounds},
        schedules::{hmac_sha256, webhook_ingress},
    };
    use axum::{
        body::Bytes,
        extract::{Path, State},
        http::HeaderMap,
    };

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn only_the_address_counts_never_the_display_name() {
        assert_eq!(
            parse_from("Alice <Alice@Example.COM>").unwrap(),
            "alice@example.com"
        );
        assert_eq!(parse_from("bob@example.com").unwrap(), "bob@example.com");
        assert_eq!(
            parse_from("\"boss@corp.com\" <evil@bad.com>").unwrap(),
            "evil@bad.com"
        );
        for bad in [
            "",
            "no-at-sign",
            "a@b",
            "a@@b.com",
            "<a@b.com> trailing",
            "Name <a@b.com",
            "a b@c.com",
            "a@b.com,c@d.com",
            "a@-b.com",
            "a@b.com\nx",
            "é@b.com",
            "<>",
        ] {
            assert!(parse_from(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn a_domain_entry_matches_that_domain_only() {
        let l = clean_senders(&s(&["@Corp.com", "ceo@other.org", "@corp.com"])).unwrap();
        assert_eq!(l, ["@corp.com", "ceo@other.org"]);
        assert!(sender_allowed(&l, "x@corp.com"));
        assert!(sender_allowed(&l, "ceo@other.org"));
        assert!(!sender_allowed(&l, "x@sub.corp.com"));
        assert!(!sender_allowed(&l, "x@evilcorp.com"));
        assert!(!sender_allowed(&l, "intern@other.org"));
        assert!(clean_senders(&[]).is_err());
        for bad in ["*", "@", "@com", "corp.com", "a b@c.com", "*@corp.com"] {
            assert!(clean_senders(&s(&[bad])).is_err(), "{bad}");
        }
    }

    #[test]
    fn control_and_override_characters_are_stripped() {
        assert_eq!(
            clean_text("a\u{0}b\r\nc\td\u{1b}[31m\u{202e}e\u{200b}"),
            "ab\nc\td[31me"
        );
        assert_eq!(clean_line("Hi\r\nthere\u{7}\u{202e}"), "Hi  there");
    }

    // ---- end to end through the signed ingress ----

    async fn setup(
        senders: &[&str],
        bounds: LoopBounds,
    ) -> (Arc<AppState>, crate::model::CreateWebhookResponse) {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: session.agent.clone(),
                bundle_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    "export default 1",
                ),
                manifest: crate::egress::ask_tests::manifest(
                    crate::model::EgressMode::Deny,
                    Some(30),
                ),
            })
            .await
            .unwrap();
        let (_, Json(resp)) = crate::schedules::create_webhook(
            State(state.clone()),
            Json(CreateWebhookRequest {
                agent: session.agent,
                input: json!({"task": "triage"}),
                bounds,
                user_id: None,
                events: vec![],
                kind: "email".into(),
                senders: s(senders),
            }),
        )
        .await
        .unwrap();
        (state, resp)
    }

    /// A delivery with the sandbox host replaced by a stand-in that records a running session.
    async fn post(
        state: &Arc<AppState>,
        resp: &crate::model::CreateWebhookResponse,
        body: &[u8],
        secret: &str,
    ) -> Result<(StatusCode, Value), ApiError> {
        let mac = hex::encode(hmac_sha256(secret.as_bytes(), body));
        let hook = state.store.get_webhook(resp.webhook.id).await.unwrap();
        if !crate::schedules::signature_matches(&hook.secret, body, &mac) {
            return Err(ApiError::unauthorized("invalid webhook signature"));
        }
        let (agent, st) = (hook.agent.clone(), state.clone());
        ingest_with(state, hook, body, |input, request_id| async move {
            let s =
                crate::app::tests::running_session(&st, crate::model::SessionStatus::Running).await;
            st.store
                .update_session(s.id, |r| {
                    r.agent = agent;
                    // The real admission sets the taint from the input; the stand-in does the same.
                    r.tainted_by = initial_taint(&input);
                    r.input = input;
                    r.request_id = Some(request_id);
                })
                .await
                .map_err(|e| e.to_string())?;
            Ok(s.id)
        })
        .await
        .map(|(c, Json(v))| (c, v))
    }

    /// Through the real ingress route: only paths that never admit a run can be checked this way.
    async fn post_real(
        state: &Arc<AppState>,
        resp: &crate::model::CreateWebhookResponse,
        body: &[u8],
        secret: &str,
    ) -> Result<(StatusCode, Json<Value>), ApiError> {
        let mut h = HeaderMap::new();
        let mac = hex::encode(hmac_sha256(secret.as_bytes(), body));
        h.insert(
            "x-zyvor-signature",
            format!("sha256={mac}").parse().unwrap(),
        );
        webhook_ingress(
            State(state.clone()),
            Path(resp.webhook.id),
            h,
            Bytes::copy_from_slice(body),
        )
        .await
    }

    fn msg(id: &str, from: &str, subject: &str, text: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "message_id": id, "from": from, "to": "bot@x.dev",
            "subject": subject, "text": text, "received_at": "2026-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    async fn journal_of(state: &AppState) -> Vec<(String, Value)> {
        state
            .store
            .audit
            .list(None, 100)
            .await
            .unwrap()
            .into_iter()
            .filter(|e| e.action.starts_with("mail."))
            .map(|e| (e.action, e.detail))
            .collect()
    }

    #[tokio::test]
    async fn a_good_signature_from_an_allowed_sender_starts_a_tainted_run_with_the_email_input() {
        let (state, resp) = setup(&["@corp.com"], LoopBounds::default()).await;
        let body = msg(
            "<m1@mail>",
            "Ann <ann@corp.com>",
            "Hello\r\nthere",
            "line1\u{0}\nline2",
        );
        let (code, v) = post(&state, &resp, &body, &resp.secret).await.unwrap();
        assert_eq!(code, StatusCode::ACCEPTED);
        let id: uuid::Uuid = v["session_id"].as_str().unwrap().parse().unwrap();
        let session = state.store.get_session(id).await.unwrap();
        assert_eq!(session.input["task"], "triage");
        assert_eq!(
            session.input["email"],
            json!({
                "untrusted": true,
                "from": "ann@corp.com",
                "subject": "Hello  there",
                "text": "line1\nline2",
                "message_id": "<m1@mail>",
            })
        );
        assert_eq!(session.tainted_by, ["email:corp.com"]);
        assert_eq!(
            state.store.get_webhook(resp.webhook.id).await.unwrap().runs,
            1
        );
        // The journal names sender, message id and outcome, never subject or body.
        let j = journal_of(&state).await;
        assert_eq!(j.len(), 1);
        assert_eq!(j[0].0, "mail.started");
        assert_eq!(j[0].1["from"], "ann@corp.com");
        assert_eq!(j[0].1["message_id"], "<m1@mail>");
        let all = serde_json::to_string(&state.store.audit.list(None, 100).await.unwrap()).unwrap();
        assert!(!all.contains("Hello") && !all.contains("line1"));
    }

    #[tokio::test]
    async fn a_bad_signature_is_refused_and_starts_nothing() {
        let (state, resp) = setup(&["@corp.com"], LoopBounds::default()).await;
        let body = msg("m1", "ann@corp.com", "s", "t");
        let err = post_real(&state, &resp, &body, "not-the-secret")
            .await
            .unwrap_err();
        assert_eq!(err.status(), StatusCode::UNAUTHORIZED);
        // the right secret through the same route gets past the signature (and is ignored: sender not listed)
        let off = msg("m2", "eve@evil.com", "s", "t");
        assert_eq!(
            post_real(&state, &resp, &off, &resp.secret)
                .await
                .unwrap()
                .0,
            StatusCode::OK
        );
        assert!(state
            .store
            .list_sessions()
            .await
            .iter()
            .all(|x| x.input["email"].is_null()));
        assert_eq!(
            state.store.get_webhook(resp.webhook.id).await.unwrap().runs,
            0
        );
    }

    #[tokio::test]
    async fn mail_from_a_sender_off_the_list_is_acknowledged_but_ignored() {
        let (state, resp) = setup(&["ann@corp.com"], LoopBounds::default()).await;
        for from in [
            "eve@evil.com",
            "\"ann@corp.com\" <eve@evil.com>",
            "Ann <bob@corp.com>",
        ] {
            let (code, Json(v)) = post_real(&state, &resp, &msg("m", from, "s", "t"), &resp.secret)
                .await
                .unwrap();
            assert_eq!(code, StatusCode::OK, "{from}");
            assert_eq!(v["ignored"], true);
        }
        assert_eq!(
            state.store.get_webhook(resp.webhook.id).await.unwrap().runs,
            0
        );
        let j = journal_of(&state).await;
        assert_eq!(j.len(), 3);
        assert!(j.iter().all(|(a, _)| a == "mail.ignored"));
        assert_eq!(j[1].1["from"], "eve@evil.com");
    }

    #[tokio::test]
    async fn a_redelivered_message_id_does_not_start_a_second_run() {
        let (state, resp) = setup(&["@corp.com"], LoopBounds::default()).await;
        let body = msg("<same@mail>", "ann@corp.com", "s", "t");
        let (c1, v1) = post(&state, &resp, &body, &resp.secret).await.unwrap();
        let (c2, v2) = post(&state, &resp, &body, &resp.secret).await.unwrap();
        assert_eq!(c1, StatusCode::ACCEPTED);
        assert_eq!(c2, StatusCode::OK);
        assert_eq!(v2["duplicate"], true);
        assert_eq!(v2["session_id"], v1["session_id"]);
        assert_eq!(
            state.store.get_webhook(resp.webhook.id).await.unwrap().runs,
            1
        );
        let kinds: Vec<_> = journal_of(&state)
            .await
            .into_iter()
            .map(|(a, _)| a)
            .collect();
        assert_eq!(kinds, ["mail.started", "mail.duplicate"]);
        // A different message from the same sender is a new run.
        let other = msg("<other@mail>", "ann@corp.com", "s", "t");
        assert_eq!(
            post(&state, &resp, &other, &resp.secret).await.unwrap().0,
            StatusCode::ACCEPTED
        );
    }

    #[tokio::test]
    async fn oversize_and_malformed_messages_are_rejected_and_journaled() {
        let (state, resp) = setup(&["@corp.com"], LoopBounds::default()).await;
        let status = |r: Result<(StatusCode, Value), ApiError>| r.unwrap_err().status();
        let long_subject = "s".repeat(201);
        assert_eq!(
            status(
                post(
                    &state,
                    &resp,
                    &msg("m", "a@corp.com", &long_subject, "t"),
                    &resp.secret
                )
                .await
            ),
            StatusCode::BAD_REQUEST
        );
        let big_text = "t".repeat(64 * 1024 + 1);
        assert_eq!(
            status(
                post(
                    &state,
                    &resp,
                    &msg("m", "a@corp.com", "s", &big_text),
                    &resp.secret
                )
                .await
            ),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let huge = msg("m", "a@corp.com", "s", &"t".repeat(130 * 1024));
        assert_eq!(
            status(post(&state, &resp, &huge, &resp.secret).await),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        // exactly at the limits is fine
        let ok_subject = "s".repeat(200);
        let ok_text = "t".repeat(64 * 1024);
        assert_eq!(
            post(
                &state,
                &resp,
                &msg("ok", "a@corp.com", &ok_subject, &ok_text),
                &resp.secret
            )
            .await
            .unwrap()
            .0,
            StatusCode::ACCEPTED
        );
        for bad in [
            b"not json".to_vec(),
            msg("", "a@corp.com", "s", "t"),
            msg("m", "not an address", "s", "t"),
            serde_json::to_vec(&json!({"from": "a@corp.com"})).unwrap(),
        ] {
            assert_eq!(
                status(post(&state, &resp, &bad, &resp.secret).await),
                StatusCode::BAD_REQUEST
            );
        }
        let j = journal_of(&state).await;
        assert_eq!(j.iter().filter(|(a, _)| a == "mail.rejected").count(), 7);
    }

    #[tokio::test]
    async fn the_webhook_bounds_stop_mail_runs() {
        let (state, resp) = setup(
            &["@corp.com"],
            LoopBounds {
                max_runs: Some(1),
                ..Default::default()
            },
        )
        .await;
        let first = post(
            &state,
            &resp,
            &msg("1", "a@corp.com", "s", "t"),
            &resp.secret,
        )
        .await
        .unwrap();
        assert_eq!(first.0, StatusCode::ACCEPTED);
        let second = post(
            &state,
            &resp,
            &msg("2", "a@corp.com", "s", "t"),
            &resp.secret,
        )
        .await
        .unwrap_err();
        assert_eq!(second.status(), StatusCode::TOO_MANY_REQUESTS);
        let hook = state.store.get_webhook(resp.webhook.id).await.unwrap();
        assert!(!hook.enabled);
        assert_eq!(hook.stopped_reason.as_deref(), Some("max_runs"));
    }

    #[tokio::test]
    async fn an_email_webhook_needs_senders_and_a_plain_one_takes_none() {
        let (state, resp) = setup(&["@corp.com"], LoopBounds::default()).await;
        let mk = |kind: &str, senders: &[&str], events: &[&str]| CreateWebhookRequest {
            agent: resp.webhook.agent.clone(),
            input: Value::Null,
            bounds: Default::default(),
            user_id: None,
            events: s(events),
            kind: kind.into(),
            senders: s(senders),
        };
        for req in [
            mk("email", &[], &[]),
            mk("email", &["nonsense"], &[]),
            mk("email", &["@corp.com"], &["push"]),
            mk("", &["@corp.com"], &[]),
            mk("sms", &[], &[]),
        ] {
            let err = crate::schedules::create_webhook(State(state.clone()), Json(req))
                .await
                .unwrap_err();
            assert_eq!(err.status(), StatusCode::BAD_REQUEST);
        }
        let view = serde_json::to_value(&resp.webhook).unwrap();
        assert_eq!(view["kind"], "email");
        assert_eq!(view["senders"], json!(["@corp.com"]));
    }
}
