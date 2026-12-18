// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A2A client: a session calls an external A2A agent the operator has registered, through the egress broker.
//!
//! An agent calls `POST /v1/a2a-remote/{remote}` on the broker port (the same port and session headers as
//! `/v1/egress` and `/v1/mcp/{server}`) with `{"message": "<text>"}` to send a task, or `{"task_id": "<id>"}` to
//! read one back. The gateway builds the JSON-RPC (`message/send`, `tasks/get`) itself and hands it to the
//! ordinary egress broker, so the agent's host rules, approval mode, DLP, taint, guard, tool-call budget and loop
//! breaker all apply exactly as for any other brokered request. A registry entry is necessary, not sufficient:
//! the remote's host must also be allowed for the agent.
//!
//! - The registry holds the remote's JSON-RPC endpoint (`https`, or `http` to a loopback address). There is no
//!   credential field: nothing the broker holds, and no session token, is sent to the remote.
//! - The broker never follows redirects, pins the connection to a validated address (private and loopback
//!   targets need `allow_private_networks`) and has its own timeout; on top of that a call has its own total
//!   time limit and the reply is capped at `MAX_REPLY` bytes.
//! - The journal (`a2a.call`) records the remote name, host, method, status and sizes, never the text.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    model::EgressRequest,
    AppState,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const MAX_NAME: usize = 64;
const MAX_REMOTE_BYTES: usize = 8 * 1024;
/// The longest message text an agent may send.
const MAX_TEXT: usize = 100_000;
/// The largest reply read from a remote.
pub const MAX_REPLY: usize = 1024 * 1024;
const DEFAULT_TIMEOUT: u64 = 120;
const MAX_TIMEOUT: u64 = 600;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct A2aRemote {
    /// Set from the path, never from the body.
    #[serde(default)]
    pub name: String,
    /// The remote's A2A JSON-RPC endpoint (the `url` of its agent card): `https`, or `http` to a loopback address.
    pub url: String,
    /// Total time one call may take, approval waits included. 1 to 600; default 120.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
}

impl A2aRemote {
    pub fn parse(name: &str, text: &str) -> Result<Self, String> {
        if text.len() > MAX_REMOTE_BYTES {
            return Err(format!(
                "remote definition exceeds {MAX_REMOTE_BYTES} bytes"
            ));
        }
        if name.is_empty()
            || name.len() > MAX_NAME
            || !name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err("name must be 1 to 64 characters of a-z, 0-9 and -".into());
        }
        let mut r: Self =
            serde_json::from_str(text).map_err(|e| format!("remote is not valid: {e}"))?;
        r.name = name.to_string();
        let url = url::Url::parse(&r.url).map_err(|e| format!("url is not valid: {e}"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err("url may not carry credentials".into());
        }
        let loopback = match url.host() {
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            None => false,
        };
        match url.scheme() {
            "https" => {}
            "http" if loopback => {}
            _ => return Err("url must be https, or http to a loopback address".into()),
        }
        if r.timeout_seconds.is_some_and(|t| t == 0 || t > MAX_TIMEOUT) {
            return Err(format!("timeout_seconds must be 1 to {MAX_TIMEOUT}"));
        }
        Ok(r)
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(self.timeout_seconds.unwrap_or(DEFAULT_TIMEOUT))
    }
}

/// What an agent sends: a message to start a task, or the id of a task to read.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CallBody {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    context_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
}

fn plain_id(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 100
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// The JSON-RPC request for a call, and its method name.
fn rpc_body(body: &CallBody) -> Result<(&'static str, Value), String> {
    match (&body.message, &body.task_id) {
        (Some(text), None) => {
            if text.trim().is_empty() || text.chars().count() > MAX_TEXT {
                return Err(format!("message must have 1 to {MAX_TEXT} characters"));
            }
            let mut message = json!({
                "kind": "message", "role": "user", "messageId": uuid::Uuid::new_v4(),
                "parts": [{"kind": "text", "text": text}],
            });
            match body.context_id.as_deref() {
                None => {}
                Some(c) if plain_id(c) => message["contextId"] = json!(c),
                Some(_) => return Err("context_id is not valid".into()),
            }
            Ok((
                "message/send",
                json!({"jsonrpc": "2.0", "id": 1, "method": "message/send", "params": {"message": message}}),
            ))
        }
        (None, Some(id)) if body.context_id.is_none() => {
            if !plain_id(id) {
                return Err("task_id is not valid".into());
            }
            Ok((
                "tasks/get",
                json!({"jsonrpc": "2.0", "id": 1, "method": "tasks/get", "params": {"id": id}}),
            ))
        }
        _ => Err("send either message (with an optional context_id) or task_id".into()),
    }
}

/// The text a reply carries: artifact parts, the status message, or the parts of a direct message.
fn reply_text(result: &Value) -> String {
    fn parts(v: Option<&Value>, out: &mut Vec<String>) {
        for p in v.and_then(Value::as_array).into_iter().flatten() {
            if p.get("kind").and_then(Value::as_str) == Some("text") {
                if let Some(t) = p.get("text").and_then(Value::as_str) {
                    out.push(t.to_string());
                }
            }
        }
    }
    let mut out = Vec::new();
    for a in result
        .get("artifacts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        parts(a.get("parts"), &mut out);
    }
    parts(result.pointer("/status/message/parts"), &mut out);
    parts(result.get("parts"), &mut out);
    out.join("\n")
}

/// `POST /v1/a2a-remote/{remote}` on the broker port.
pub async fn call(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    crate::egress::MaybePeer(peer): crate::egress::MaybePeer,
    Json(body): Json<CallBody>,
) -> Response {
    let deny = |status: StatusCode, message: String| {
        (status, Json(json!({ "error": message }))).into_response()
    };
    let session = match crate::egress::authenticate_session(&state, &headers).await {
        Ok(s) => s,
        Err((status, message)) => return deny(status, message),
    };
    let Some(remote) = state.store.get_a2a_remote(&name).await else {
        return deny(StatusCode::NOT_FOUND, "no such A2A remote".into());
    };
    let host = url::Url::parse(&remote.url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    // Never the message or the reply: names, sizes and the outcome.
    let journal = |phase: AuditPhase, detail: Value| {
        let state = state.clone();
        let (session, remote, host) = (session.id, remote.name.clone(), host.clone());
        async move {
            let mut detail = detail;
            detail["host"] = json!(host);
            if let Err(error) = state
                .store
                .audit
                .append(Some(session), phase, "a2a.call", Some(remote), detail)
                .await
            {
                tracing::error!(%error, "failed to write a2a audit entry");
            }
        }
    };
    let (method, rpc) = match rpc_body(&body) {
        Ok(v) => v,
        Err(reason) => {
            journal(AuditPhase::Denied, json!({ "reason": reason })).await;
            return deny(StatusCode::BAD_REQUEST, reason);
        }
    };
    let payload = rpc.to_string();
    let request_bytes = payload.len();
    let request = EgressRequest {
        url: remote.url.clone(),
        method: "POST".into(),
        headers: [
            ("content-type".to_string(), "application/json".to_string()),
            ("accept".to_string(), "application/json".to_string()),
        ]
        .into(),
        body_base64: Some(base64::engine::general_purpose::STANDARD.encode(payload.as_bytes())),
        credential: None,
    };
    let sent = tokio::time::timeout(
        remote.timeout(),
        crate::egress::proxy_inner(&state, &headers, request, peer),
    )
    .await;
    let value = match sent {
        Err(_) => {
            let reason = format!(
                "the remote did not answer within {}s",
                remote.timeout().as_secs()
            );
            journal(
                AuditPhase::Failed,
                json!({ "method": method, "request_bytes": request_bytes, "reason": "timeout" }),
            )
            .await;
            return deny(StatusCode::GATEWAY_TIMEOUT, reason);
        }
        Ok(Err((status, message))) => {
            let phase = if status.is_server_error() {
                AuditPhase::Failed
            } else {
                AuditPhase::Denied
            };
            journal(
                phase,
                json!({ "method": method, "request_bytes": request_bytes, "reason": message }),
            )
            .await;
            return deny(status, message);
        }
        Ok(Ok(v)) => v,
    };
    let status = value.get("status").and_then(Value::as_u64).unwrap_or(0);
    let raw = value
        .get("body_base64")
        .and_then(Value::as_str)
        .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
        .unwrap_or_default();
    let response_bytes = raw.len();
    let sizes = json!({ "method": method, "status": status, "request_bytes": request_bytes, "response_bytes": response_bytes });
    let refuse = |status: StatusCode, reason: String, mut detail: Value| {
        detail["reason"] = json!(reason);
        let journal = journal(AuditPhase::Failed, detail);
        async move {
            journal.await;
            deny(status, reason)
        }
    };
    if (300..400).contains(&status) {
        return refuse(
            StatusCode::BAD_GATEWAY,
            "the remote answered with a redirect; redirects are not followed".into(),
            sizes,
        )
        .await;
    }
    if !(200..300).contains(&status) {
        return refuse(
            StatusCode::BAD_GATEWAY,
            format!("the remote answered HTTP {status}"),
            sizes,
        )
        .await;
    }
    if response_bytes > MAX_REPLY {
        return refuse(
            StatusCode::BAD_GATEWAY,
            format!("the reply is larger than {MAX_REPLY} bytes"),
            sizes,
        )
        .await;
    }
    let reply: Value = match serde_json::from_slice::<Value>(&raw) {
        Ok(v) if v.get("jsonrpc").is_some() => v,
        _ => {
            return refuse(
                StatusCode::BAD_GATEWAY,
                "the remote did not answer with a JSON-RPC response".into(),
                sizes,
            )
            .await
        }
    };
    let result = reply.get("result").cloned();
    let error = reply.get("error").cloned();
    let text = result.as_ref().map(reply_text).unwrap_or_default();
    let mut detail = sizes;
    detail["rpc_error"] = json!(error.is_some());
    journal(AuditPhase::Performed, detail).await;
    (
        StatusCode::OK,
        Json(json!({ "remote": remote.name, "status": status, "text": text, "result": result, "error": error })),
    )
        .into_response()
}

pub(crate) async fn list_remotes(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "remotes": state.store.list_a2a_remotes().await }))
}

pub(crate) async fn get_remote(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    state
        .store
        .get_a2a_remote(&name)
        .await
        .map(|r| Json(json!(r)))
        .ok_or_else(|| ApiError::not_found("no such A2A remote"))
}

pub(crate) async fn put_remote(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    body: String,
) -> ApiResult<Json<Value>> {
    let remote = A2aRemote::parse(&name, &body).map_err(ApiError::bad_request)?;
    state
        .store
        .save_a2a_remote(remote.clone())
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "a2a.remote.set",
            Some(remote.name.clone()),
            json!({ "url": remote.url, "timeout_seconds": remote.timeout_seconds }),
        )
        .await;
    Ok(Json(json!(remote)))
}

pub(crate) async fn delete_remote(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    if !state
        .store
        .delete_a2a_remote(&name)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::not_found("no such A2A remote"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "a2a.remote.removed",
            Some(name),
            json!({}),
        )
        .await;
    Ok(Json(json!({ "removed": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::egress::ask_tests::{manifest, state_and_session_cfg};
    use crate::model::{EgressMode, SequencePolicy, SessionRecord};
    use axum::{routing::post, Router};
    use std::sync::Mutex;

    #[derive(Clone, Default)]
    struct Seen {
        hits: Arc<Mutex<Vec<(HeaderMap, Value)>>>,
        elsewhere: Arc<Mutex<u32>>,
    }

    /// An in-process A2A server: `/ok`, `/rpcerr`, `/http500`, `/slow`, `/big`, `/redirect` (to `/elsewhere`).
    async fn mock() -> (u16, Seen) {
        let seen = Seen::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let record = |s: Seen, h: HeaderMap, b: Bytes2| async move {
            let v: Value = serde_json::from_slice(&b).unwrap_or(Value::Null);
            s.hits.lock().unwrap().push((h, v.clone()));
            v
        };
        type Bytes2 = axum::body::Bytes;
        let app = Router::new()
            .route(
                "/ok",
                post({
                    let s = seen.clone();
                    move |h: HeaderMap, b: Bytes2| {
                        let s = s.clone();
                        async move {
                            let v = record(s, h, b).await;
                            let result = if v["method"] == "message/send" {
                                json!({"kind": "task", "id": "t-1", "status": {"state": "completed"},
                                       "artifacts": [{"artifactId": "a", "parts": [{"kind": "text", "text": "pong"}]}]})
                            } else {
                                json!({"kind": "task", "id": v["params"]["id"], "status": {"state": "working"}})
                            };
                            Json(json!({"jsonrpc": "2.0", "id": v["id"], "result": result}))
                        }
                    }
                }),
            )
            .route(
                "/rpcerr",
                post(|| async {
                    Json(json!({"jsonrpc": "2.0", "id": 1, "error": {"code": -32001, "message": "task not found"}}))
                }),
            )
            .route(
                "/http500",
                post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "boom") }),
            )
            .route(
                "/slow",
                post(|| async {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    Json(json!({"jsonrpc": "2.0", "id": 1, "result": {}}))
                }),
            )
            .route(
                "/big",
                post(|| async {
                    Json(json!({"jsonrpc": "2.0", "id": 1, "result": {"parts": [{"kind": "text", "text": "x".repeat(MAX_REPLY)}]}}))
                }),
            )
            .route(
                "/redirect",
                post(move || async move {
                    (
                        StatusCode::FOUND,
                        [("location", format!("http://127.0.0.1:{port}/elsewhere"))],
                        "",
                    )
                }),
            )
            .route(
                "/elsewhere",
                post({
                    let s = seen.clone();
                    move || {
                        let s = s.clone();
                        async move {
                            *s.elsewhere.lock().unwrap() += 1;
                            "hit"
                        }
                    }
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (port, seen)
    }

    /// An agent that may reach `hosts`, a session of it, and the remotes `(name, path, timeout)` on `port`.
    async fn world(
        port: u16,
        hosts: Vec<String>,
        max_calls: Option<u32>,
    ) -> (Arc<AppState>, SessionRecord) {
        let (state, session) = state_and_session_cfg(|_| {}).await;
        let mut m = manifest(EgressMode::Deny, Some(30));
        m.egress_allow_hosts = hosts;
        m.allow_private_networks = true;
        m.sequence = max_calls.map(|n| SequencePolicy {
            max_writes: None,
            max_tool_calls: Some(n),
            max_repeats: None,
        });
        let deployed = state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: session.agent.clone(),
                bundle_base64: base64::engine::general_purpose::STANDARD.encode("export default 1"),
                manifest: m,
            })
            .await
            .unwrap();
        let session = state
            .store
            .update_session(session.id, |s| s.agent_version = deployed.version.clone())
            .await
            .unwrap();
        for (name, path, timeout) in [
            ("ok", "ok", None),
            ("rpcerr", "rpcerr", None),
            ("http500", "http500", None),
            ("slow", "slow", Some(1)),
            ("big", "big", None),
            ("redirect", "redirect", None),
        ] {
            let mut def = json!({"url": format!("http://127.0.0.1:{port}/{path}")});
            if let Some(t) = timeout {
                def["timeout_seconds"] = json!(t);
            }
            state
                .store
                .save_a2a_remote(A2aRemote::parse(name, &def.to_string()).unwrap())
                .await
                .unwrap();
        }
        (state, session)
    }

    async fn post_call(
        state: &Arc<AppState>,
        session: &SessionRecord,
        remote: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-zyvor-session-id",
            session.id.to_string().parse().unwrap(),
        );
        headers.insert("x-zyvor-egress-capability", "cap".parse().unwrap());
        let r = call(
            State(state.clone()),
            Path(remote.into()),
            headers,
            crate::egress::MaybePeer(None),
            Json(serde_json::from_value(body).unwrap()),
        )
        .await;
        let status = r.status();
        let bytes = axum::body::to_bytes(r.into_body(), usize::MAX)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn journal(state: &AppState) -> Vec<crate::audit::AuditEntry> {
        state
            .store
            .audit
            .list(None, usize::MAX)
            .await
            .unwrap()
            .into_iter()
            .filter(|e| e.action == "a2a.call")
            .collect()
    }

    #[test]
    fn a_remote_must_be_https_or_loopback_http_without_credentials() {
        let ok = |n: &str, t: &str| A2aRemote::parse(n, t);
        assert!(ok("peer", r#"{"url":"https://agent.example/a2a"}"#).is_ok());
        assert!(ok(
            "peer",
            r#"{"url":"http://127.0.0.1:9/a2a","timeout_seconds":5}"#
        )
        .is_ok());
        for bad in [
            r#"{"url":"http://agent.example/a2a"}"#,
            r#"{"url":"ftp://agent.example/"}"#,
            r#"{"url":"https://u:p@agent.example/"}"#,
            r#"{"url":"https://agent.example/","timeout_seconds":0}"#,
            r#"{"url":"https://agent.example/","timeout_seconds":601}"#,
            r#"{"url":"https://agent.example/","credential":"vault"}"#,
            r#"{"url":"nope"}"#,
        ] {
            assert!(ok("peer", bad).is_err(), "{bad}");
        }
        assert!(ok("Bad Name", r#"{"url":"https://agent.example/"}"#).is_err());
    }

    #[test]
    fn a_call_is_either_a_message_or_a_task_id() {
        let b = |v: Value| serde_json::from_value::<CallBody>(v).unwrap();
        assert_eq!(
            rpc_body(&b(json!({"message": "hi"}))).unwrap().0,
            "message/send"
        );
        assert_eq!(
            rpc_body(&b(json!({"task_id": "t-1"}))).unwrap().0,
            "tasks/get"
        );
        for bad in [
            json!({}),
            json!({"message": "  "}),
            json!({"message": "a", "task_id": "t"}),
            json!({"task_id": "t", "context_id": "c"}),
            json!({"task_id": "bad id!"}),
            json!({"message": "a", "context_id": "bad id!"}),
        ] {
            assert!(rpc_body(&b(bad.clone())).is_err(), "{bad}");
        }
        assert!(serde_json::from_value::<CallBody>(json!({"message": "a", "url": "x"})).is_err());
    }

    #[tokio::test]
    async fn a_call_reaches_the_remote_with_nothing_of_the_sessions_and_journals_sizes_only() {
        let (port, seen) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], None).await;
        let (status, v) = post_call(
            &state,
            &session,
            "ok",
            json!({"message": "secret question 4711"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(v["text"], "pong");
        assert_eq!(v["result"]["id"], "t-1");
        assert!(v["error"].is_null());
        let (status, v) = post_call(&state, &session, "ok", json!({"task_id": "t-1"})).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(v["result"]["status"]["state"], "working");

        let hits = seen.hits.lock().unwrap().clone();
        assert_eq!(hits.len(), 2);
        let (headers, body) = &hits[0];
        assert_eq!(body["method"], "message/send");
        assert_eq!(body["params"]["message"]["role"], "user");
        assert_eq!(
            body["params"]["message"]["parts"][0]["text"],
            "secret question 4711"
        );
        for name in headers.keys() {
            let n = name.as_str();
            assert!(
                !n.starts_with("x-zyvor") && n != "authorization" && n != "cookie",
                "forwarded {n}"
            );
        }
        let entries = journal(&state).await;
        assert_eq!(entries.len(), 2);
        let all = serde_json::to_string(&entries).unwrap();
        assert!(!all.contains("4711") && !all.contains("pong"), "{all}");
        let d = &entries[0].detail;
        assert_eq!(entries[0].subject.as_deref(), Some("ok"));
        assert_eq!(d["host"], "127.0.0.1");
        assert_eq!(d["status"], 200);
        assert_eq!(d["method"], "message/send");
        assert!(d["request_bytes"].as_u64().unwrap() > 0);
        assert!(d["response_bytes"].as_u64().unwrap() > 0);
    }

    #[tokio::test]
    async fn a_remote_that_fails_is_reported_without_pretending_it_worked() {
        let (port, _) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], None).await;
        // A JSON-RPC error is a reply: relayed as `error`.
        let (status, v) = post_call(&state, &session, "rpcerr", json!({"task_id": "x"})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(v["error"]["code"], -32001);
        assert!(v["result"].is_null());
        // An HTTP error is a failed call.
        let (status, v) = post_call(&state, &session, "http500", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(v["error"].as_str().unwrap().contains("500"));
        // An unknown remote and a malformed body.
        let (status, _) = post_call(&state, &session, "nope", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = post_call(&state, &session, "ok", json!({})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn a_slow_remote_times_out_and_an_oversized_reply_is_refused() {
        let (port, _) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], None).await;
        let started = std::time::Instant::now();
        let (status, _) = post_call(&state, &session, "slow", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        assert!(started.elapsed() < Duration::from_secs(10));
        let (status, v) = post_call(&state, &session, "big", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(v["error"].as_str().unwrap().contains("larger"), "{v}");
        let entries = journal(&state).await;
        assert_eq!(entries.len(), 2);
        assert!(entries[1].detail["response_bytes"].as_u64().unwrap() > MAX_REPLY as u64);
    }

    #[tokio::test]
    async fn the_agents_egress_policy_decides_whether_a_remote_can_be_called() {
        let (port, seen) = mock().await;
        // The host is not on the agent's allowlist and the mode is deny.
        let (state, session) = world(port, vec!["other.example".into()], None).await;
        let (status, v) = post_call(&state, &session, "ok", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        assert!(seen.hits.lock().unwrap().is_empty());
        let entries = journal(&state).await;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].phase, AuditPhase::Denied);
        // A wrong capability is refused before anything is looked up.
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-zyvor-session-id",
            session.id.to_string().parse().unwrap(),
        );
        headers.insert("x-zyvor-egress-capability", "wrong".parse().unwrap());
        let r = call(
            State(state.clone()),
            Path("ok".into()),
            headers,
            crate::egress::MaybePeer(None),
            Json(serde_json::from_value(json!({"message": "hi"})).unwrap()),
        )
        .await;
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_private_target_needs_the_agent_to_allow_private_networks() {
        let (port, seen) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], None).await;
        let mut m = manifest(EgressMode::Deny, Some(30));
        m.egress_allow_hosts = vec!["127.0.0.1".into()];
        m.allow_private_networks = false;
        let v = state
            .store
            .deploy_agent(crate::model::DeployAgentRequest {
                name: session.agent.clone(),
                bundle_base64: base64::engine::general_purpose::STANDARD.encode("export default 1"),
                manifest: m,
            })
            .await
            .unwrap();
        let session = state
            .store
            .update_session(session.id, |s| s.agent_version = v.version.clone())
            .await
            .unwrap();
        let (status, _) = post_call(&state, &session, "ok", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(seen.hits.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let (port, seen) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], None).await;
        let (status, v) = post_call(&state, &session, "redirect", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(v["error"].as_str().unwrap().contains("redirect"), "{v}");
        assert_eq!(*seen.elsewhere.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn a_call_counts_against_the_tool_call_budget() {
        let (port, _) = mock().await;
        let (state, session) = world(port, vec!["127.0.0.1".into()], Some(2)).await;
        for _ in 0..2 {
            let (status, _) = post_call(&state, &session, "ok", json!({"message": "hi"})).await;
            assert_eq!(status, StatusCode::OK);
        }
        let (status, v) = post_call(&state, &session, "ok", json!({"message": "hi"})).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{v}");
    }

    #[tokio::test]
    async fn the_registry_is_saved_listed_and_removed_with_a_journal_entry() {
        let (state, _) = state_and_session_cfg(|_| {}).await;
        let put =
            |body: &str| put_remote(State(state.clone()), Path("peer".into()), body.to_string());
        assert!(put(r#"{"url":"http://agent.example/"}"#).await.is_err());
        let _ = put(r#"{"url":"https://agent.example/a2a"}"#).await.unwrap();
        let Json(list) = list_remotes(State(state.clone())).await;
        assert_eq!(list["remotes"][0]["name"], "peer");
        assert!(get_remote(State(state.clone()), Path("peer".into()))
            .await
            .is_ok());
        let _ = delete_remote(State(state.clone()), Path("peer".into()))
            .await
            .unwrap();
        assert!(delete_remote(State(state.clone()), Path("peer".into()))
            .await
            .is_err());
        let actions: Vec<_> = state
            .store
            .audit
            .list(None, usize::MAX)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.action)
            .collect();
        assert!(actions.contains(&"a2a.remote.set".to_string()));
        assert!(actions.contains(&"a2a.remote.removed".to_string()));
    }
}
