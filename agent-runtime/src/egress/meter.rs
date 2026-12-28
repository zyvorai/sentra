// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Checks and accounting for a provider's own model API, as a coding CLI calls it: the operator's budget and the
//! agent's `input_pii` rule before the request leaves, and one `model.call` row after, which usage, cost and budgets read.

use super::{apply_input_guardrail, header};
use crate::{
    audit::AuditPhase,
    guardrails::InputPiiMode,
    model::{AgentManifest, EgressRequest, SessionRecord},
    model_usage::{self, Call, Kind},
    store::Store,
    AppState,
};
use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc, time::Instant};

/// The model call this request is, if it is one.
pub(super) fn classify(
    state: &AppState,
    manifest: &AgentManifest,
    request: &EgressRequest,
) -> Option<Call> {
    let url = url::Url::parse(&request.url).ok()?;
    let mut hosts = state.config.model_hosts.clone();
    if let Some(socket) = &manifest.model_socket {
        hosts.extend(
            url::Url::parse(&socket.base_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string)),
        );
    }
    let fabric = request.credential.as_deref().is_some_and(|name| {
        state
            .credentials
            .descriptor(name)
            .is_some_and(|d| d.kind.eq_ignore_ascii_case("fabric"))
    });
    if fabric {
        hosts.extend(url.host_str().map(str::to_string));
    }
    model_usage::classify(&request.method, &url, &hosts)
}

fn json_body(request: &EgressRequest) -> Option<Value> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(request.body_base64.as_deref()?)
        .ok()?;
    serde_json::from_slice(&raw).ok()
}

fn compressed(request: &EgressRequest) -> bool {
    request.headers.iter().any(|(n, v)| {
        n.eq_ignore_ascii_case("content-encoding") && !v.eq_ignore_ascii_case("identity")
    })
}

/// Everything that may refuse or rewrite a model call before it is sent.
pub(super) async fn check(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    session: &SessionRecord,
    manifest: &AgentManifest,
    call: &Call,
    request: EgressRequest,
) -> Result<EgressRequest, (StatusCode, String)> {
    let guardrails = manifest.guardrails.as_ref();
    let mode = guardrails.map_or(InputPiiMode::Off, |g| g.input_pii);
    // A body the check cannot read is not let past a rule that would rewrite or stop it.
    if matches!(mode, InputPiiMode::Redact | InputPiiMode::Block)
        && request.body_base64.is_some()
        && (compressed(&request) || json_body(&request).is_none())
    {
        let _ = state
            .store
            .audit
            .append(
                Some(session.id),
                AuditPhase::Denied,
                "guardrail.block",
                Some(call.host.clone()),
                json!({ "kind": "input_pii", "path": "native", "matched": ["unreadable"] }),
            )
            .await;
        return Err((
            StatusCode::FORBIDDEN,
            "model request blocked by guardrail: its body is not plain JSON, so it cannot be checked for personal data".into(),
        ));
    }
    let mut request =
        apply_input_guardrail(state, headers, peer, guardrails, request, "native").await?;
    // Counting tokens is not billed.
    if call.kind == Kind::Input {
        return Ok(request);
    }
    let id = header(headers, "x-zyvor-session-id")
        .ok()
        .and_then(|id| uuid::Uuid::parse_str(id).ok());
    crate::model_call::check_agent_budget(state, &session.agent, id)
        .await
        .map_err(|why| (StatusCode::TOO_MANY_REQUESTS, why))?;
    if !crate::model_call::has_cost_budget(state, &session.agent, id)
        .await
        .map_err(|why| (StatusCode::TOO_MANY_REQUESTS, why))?
    {
        return Ok(request);
    }
    // Spend that would only be billed later cannot be held to a cost cap.
    let body = json_body(&request);
    if call.kind == Kind::Batch || body.as_ref().is_some_and(|b| b["background"] == true) {
        return Err((
            StatusCode::FORBIDDEN,
            "batch and background model calls report no usage, so they are refused while a cost budget applies".into(),
        ));
    }
    // A chat completion stream reports usage only when asked to.
    if let Some(mut body) = body.filter(|b| {
        call.chat_completions && b["stream"] == true && b["stream_options"]["include_usage"] != true
    }) {
        if !body["stream_options"].is_object() {
            body["stream_options"] = json!({});
        }
        body["stream_options"]["include_usage"] = json!(true);
        if let Ok(bytes) = serde_json::to_vec(&body) {
            request.body_base64 = Some(base64::engine::general_purpose::STANDARD.encode(bytes));
            request
                .headers
                .retain(|n, _| !n.eq_ignore_ascii_case("content-length"));
        }
    }
    Ok(request)
}

/// One model call that was sent: writes its `model.call` row once, on `finish` or, failing that, when dropped, so a
/// call that reached a provider always counts.
pub(crate) struct Meter {
    store: Arc<Store>,
    session: uuid::Uuid,
    host: String,
    model: Option<String>,
    embeddings: bool,
    sent: Instant,
    /// The provider's status, once it answered.
    pub status: Option<u16>,
    written: bool,
}

impl Meter {
    pub(super) fn new(
        state: &AppState,
        session: uuid::Uuid,
        call: &Call,
        request: &EgressRequest,
    ) -> Self {
        let model = json_body(request)
            .and_then(|b| b.get("model").and_then(Value::as_str).map(str::to_string))
            .or_else(|| call.model.clone());
        Self {
            store: state.store.clone(),
            session,
            host: call.host.clone(),
            model,
            embeddings: call.embeddings,
            sent: Instant::now(),
            status: None,
            written: false,
        }
    }

    fn row(&mut self, body: &[u8], incomplete: bool) -> (AuditPhase, Value) {
        self.written = true;
        let used = model_usage::usage(body);
        let completion = used
            .completion
            .or_else(|| (self.embeddings && used.prompt.is_some()).then_some(0));
        let mut detail = json!({
            "host": self.host,
            "model": self.model.clone().or(used.model),
            "path": "native",
            "latency_ms": self.sent.elapsed().as_millis() as u64,
            "status": self.status,
            "prompt_tokens": used.prompt,
            "completion_tokens": completion,
        });
        for (key, value) in [
            ("cache_read_tokens", used.cache_read),
            ("cache_write_tokens", used.cache_write),
        ] {
            if let Some(v) = value {
                detail[key] = json!(v);
            }
        }
        if incomplete {
            detail["incomplete"] = json!(true);
        }
        // A provider that answered success did the work, whatever became of the answer afterwards.
        let phase = if self.status.is_some_and(|s| (200..300).contains(&s)) {
            AuditPhase::Performed
        } else {
            AuditPhase::Failed
        };
        (phase, detail)
    }

    async fn append(
        store: Arc<Store>,
        session: uuid::Uuid,
        host: String,
        (phase, detail): (AuditPhase, Value),
    ) {
        if let Err(error) = store
            .audit
            .append(Some(session), phase, "model.call", Some(host), detail)
            .await
        {
            tracing::error!(%error, "failed to write model call audit entry");
        }
    }

    pub(super) async fn finish(mut self, body: &[u8], incomplete: bool) {
        let row = self.row(body, incomplete);
        Self::append(self.store.clone(), self.session, self.host.clone(), row).await;
    }
}

impl Drop for Meter {
    fn drop(&mut self) {
        if self.written {
            return;
        }
        let row = self.row(&[], true);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(Self::append(
                self.store.clone(),
                self.session,
                self.host.clone(),
                row,
            ));
        }
    }
}
