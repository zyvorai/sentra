// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Relaying a server-sent-event response to the sandbox as it arrives.
//!
//! Only the harness's model shim asks for this (`x-sentra-stream: 1`). Every check on the request runs first, unchanged,
//! in `proxy_attempt`. A response is relayed only when nothing has to see all of it before the agent does: it is a 2xx
//! `text/event-stream`, not compressed, and the agent's guardrails neither block injection nor redact personal data
//! (either of those keeps the whole-body path). Flag-only guardrails, the loop breaker and the journal rows run on the
//! accumulated body when the upstream ends.
//!
//! The upstream is read by its own task, so a sandbox that stops reading or goes away does not stop the accounting.

use super::{apply_guardrails, journal_model_call, meter::Meter, watch_loop, AuditTarget};
use crate::{
    audit::AuditPhase,
    guardrails::{Guardrails, InjectionMode, PiiMode},
    model::{AgentManifest, EgressRequest, SessionRecord},
    AppState,
};
use axum::{
    body::{Body, Bytes},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::Engine;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

/// The request header the harness shim sends to say it can take a streamed answer.
pub(crate) const REQUEST_HEADER: &str = "x-sentra-stream";
/// A streamed answer: one line of JSON (`status`, `headers`, `header_list`, `receipt_id`), then the body as it arrives.
pub(crate) const CONTENT_TYPE: &str = "application/vnd.sentra.stream";

/// The same ceiling as a buffered response.
const MAX_BYTES: usize = 16 * 1024 * 1024;
/// Longest silence from the upstream before the stream is cut.
const IDLE: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 120 });
/// Longest a single streamed response may last.
const TOTAL: Duration = Duration::from_secs(30 * 60);
const TICK: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 1000 });

/// An upstream response whose body has not been read yet.
pub(crate) struct Live {
    pub response: reqwest::Response,
    /// Set for a call to a provider's own model API.
    pub meter: Option<Meter>,
    pub session: SessionRecord,
    pub manifest: AgentManifest,
    pub method: String,
    pub host: String,
    pub path: String,
    /// Set for a call to the agent's model socket, whose `model.call` row is written when the stream ends.
    pub model: Option<(EgressRequest, Instant)>,
}

/// Whether these guardrails leave a response free to be relayed as it arrives.
pub(crate) fn allowed_by(guardrails: Option<&Guardrails>) -> bool {
    !guardrails.is_some_and(|g| g.injection == InjectionMode::Block || g.pii == PiiMode::Redact)
}

/// Whether this answer is one to relay: a successful, uncompressed event stream. Anything else is read whole as before.
pub(crate) fn eligible(status: u16, headers: &reqwest::header::HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    (200..300).contains(&status)
        && text("content-type")
            .and_then(|c| c.split(';').next())
            .is_some_and(|c| c.trim().eq_ignore_ascii_case("text/event-stream"))
        && headers
            .get("content-encoding")
            .map(|v| v.to_str().unwrap_or(""))
            .is_none_or(|e| e.eq_ignore_ascii_case("identity"))
}

/// Answer the sandbox now and keep reading. `head` is the broker's reply without a body.
pub(super) async fn relay(
    state: Arc<AppState>,
    target: AuditTarget,
    head: Value,
    live: Live,
) -> Response {
    let status = head.get("status").cloned().unwrap_or(Value::Null);
    // On the record before the first byte is released, in case nothing else can be written later.
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(live.session.id),
            AuditPhase::Planned,
            "egress.stream",
            target.host.clone(),
            json!({ "status": status, "method": target.method, "path": target.path }),
        )
        .await
    {
        tracing::error!(%error, "failed to write stream audit entry");
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Result<Bytes, std::io::Error>>();
    let mut first = head.to_string().into_bytes();
    first.push(b'\n');
    let _ = tx.send(Ok(Bytes::from(first)));
    tokio::spawn(drain(state, target, head, live, tx));
    let body = async_stream::stream! {
        while let Some(chunk) = rx.recv().await {
            yield chunk;
        }
    };
    let mut response = (StatusCode::OK, Body::from_stream(body)).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(CONTENT_TYPE));
    response
}

async fn drain(
    state: Arc<AppState>,
    target: AuditTarget,
    head: Value,
    mut live: Live,
    tx: tokio::sync::mpsc::UnboundedSender<Result<Bytes, std::io::Error>>,
) {
    let status = live.response.status().as_u16();
    let started = Instant::now();
    let mut heard = Instant::now();
    let mut body: Vec<u8> = Vec::new();
    let mut tick = tokio::time::interval(TICK);
    // `None` is a complete response.
    let failure: Option<String> = loop {
        tokio::select! {
            biased;
            _ = tick.tick() => {
                // Ending or killing the session cuts its streams too.
                let gone = state
                    .store
                    .get_session(live.session.id)
                    .await
                    .is_none_or(|s| s.status.is_terminal());
                if gone {
                    break Some("session is no longer active".into());
                }
                if heard.elapsed() >= IDLE {
                    break Some(format!("upstream sent nothing for {} s", IDLE.as_secs()));
                }
                if started.elapsed() >= TOTAL {
                    break Some(format!("upstream response lasted over {} s", TOTAL.as_secs()));
                }
            }
            chunk = live.response.chunk() => match chunk {
                Ok(Some(chunk)) => {
                    if body.len() + chunk.len() > MAX_BYTES {
                        break Some("upstream response exceeds 16 MiB".into());
                    }
                    heard = Instant::now();
                    body.extend_from_slice(&chunk);
                    // A closed channel means the sandbox went away: keep reading so the call is still accounted for.
                    let _ = tx.send(Ok(chunk));
                }
                Ok(None) => break None,
                Err(e) => break Some(format!("reading upstream body: {e}")),
            },
        }
    };
    let body = Bytes::from(body);
    // The count comes first: nothing below may stand between a finished call and its row.
    if let Some(meter) = live.meter.take() {
        meter.finish(&body, failure.is_some()).await;
    }
    let mut headers: BTreeMap<String, String> =
        serde_json::from_value(head["headers"].clone()).unwrap_or_default();
    // Only flag modes reach here (`allowed_by`), so this journals and never changes or refuses anything.
    let _ = apply_guardrails(
        &state,
        &live.session,
        live.manifest.guardrails.as_ref(),
        &live.host,
        &mut headers,
        &mut Vec::new(),
        body.clone(),
    )
    .await;
    watch_loop(
        &state,
        &live.session,
        &live.manifest,
        &live.method,
        &live.host,
        &live.path,
        status,
        &body,
    )
    .await;
    if let Some((request, sent)) = &live.model {
        let at = AuditTarget::from_request(&Default::default(), request);
        let at = AuditTarget {
            session_id: Some(live.session.id),
            ..at
        };
        let reply = Ok(json!({
            "status": status,
            "body_base64": base64::engine::general_purpose::STANDARD.encode(&body),
        }));
        journal_model_call(&state, &at, request, &reply, sent.elapsed()).await;
    }
    match failure {
        None => {
            target
                .record(
                    &state,
                    AuditPhase::Performed,
                    json!({"status": status, "streamed": true}),
                )
                .await;
        }
        Some(reason) => {
            target
                .record(
                    &state,
                    AuditPhase::Failed,
                    json!({"status": status, "streamed": true, "reason": reason}),
                )
                .await;
            // An error, not a clean end, so the reader knows the response is cut short.
            let _ = tx.send(Err(std::io::Error::other(reason)));
        }
    }
}
