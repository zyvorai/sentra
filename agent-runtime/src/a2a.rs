// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A2A (agent-to-agent) server side: an agent card, and the JSON-RPC methods `message/send`, `tasks/get`
//! and `tasks/cancel`, mapped onto sessions.
//!
//! - Off unless `ZYVOR_AGENT_A2A_URL` is set to the public base URL of this runtime; the card's `url`
//!   is built from it, so a card never points somewhere unverified.
//! - A task is a session: its id is the session id. `message/send` starts a session whose input is
//!   `{"task": <text>, "a2a": {"message_id", "context_id"}}` and returns at once (no blocking, no
//!   streaming); the caller polls `tasks/get`. The message id makes a retry the same session.
//! - Only text parts are accepted. A task is only visible through the agent it was started on, and only
//!   if it was started over A2A, so this cannot be used to read other sessions.
//! - The routes sit behind the gateway's admin rule. The card says `bearer` auth; nothing here is public.

use crate::{
    app::{cancel_session, create_session, ApiResult},
    evals::{final_result, text_of},
    model::{CreateSessionRequest, SessionRecord, SessionStatus},
    AppState,
};
use axum::{
    body::Bytes,
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

const PROTOCOL: &str = "0.3.0";
const MAX_TEXT: usize = 100_000;
/// The largest `data` part, as serialized JSON.
const MAX_DATA: usize = 16_384;

// JSON-RPC and A2A error codes.
const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const INTERNAL: i64 = -32603;
const TASK_NOT_FOUND: i64 = -32001;
const NOT_CANCELABLE: i64 = -32002;
const CONTENT_TYPE_UNSUPPORTED: i64 = -32005;

fn task_url(base: &str, agent: &str) -> String {
    format!("{}/v1/a2a/{agent}", base.trim_end_matches('/'))
}

/// The card for `agent`, whose A2A endpoint is under `base`.
pub fn agent_card(agent: &crate::model::AgentRecord, base: &str) -> Value {
    let mut skills: Vec<Value> = agent
        .manifest
        .skills
        .iter()
        .map(|s| json!({"id": s, "name": s, "description": format!("Skill pack {s}"), "tags": []}))
        .collect();
    if skills.is_empty() {
        skills.push(json!({
            "id": "run", "name": "Run a task",
            "description": format!("Send {} a task as text and read its result.", agent.name),
            "tags": [],
        }));
    }
    let mut card = json!({
        "protocolVersion": PROTOCOL,
        "name": agent.name,
        "description": format!("{}, run and governed by Sentra", agent.name),
        "url": task_url(base, &agent.name),
        "preferredTransport": "JSONRPC",
        "version": agent.version,
        "capabilities": {"streaming": false, "pushNotifications": false, "stateTransitionHistory": false},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": skills,
        "securitySchemes": {"bearer": {"type": "http", "scheme": "bearer"}},
        "security": [{"bearer": []}],
    });
    if let Some(owner) = &agent.manifest.owner {
        card["provider"] = json!({"organization": owner, "url": base});
    }
    card
}

/// `GET /v1/agents/{name}/.well-known/agent-card.json`
pub(crate) async fn card(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let Some(base) = state.config.a2a_url.as_deref() else {
        return Err(crate::app::ApiError::not_found("A2A is not enabled"));
    };
    let Some(agent) = state.store.get_agent(&name).await else {
        return Err(crate::app::ApiError::not_found("agent not found"));
    };
    Ok(Json(agent_card(&agent, base)))
}

pub fn task_state(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Creating => "submitted",
        SessionStatus::Running | SessionStatus::Hibernating | SessionStatus::Hibernated => {
            "working"
        }
        SessionStatus::Completed => "completed",
        SessionStatus::Failed | SessionStatus::Expired => "failed",
        SessionStatus::Cancelled => "canceled",
    }
}

/// True when the session has an approval no one has decided yet.
async fn has_pending_approval(state: &AppState, id: Uuid) -> bool {
    state
        .store
        .list_approvals()
        .await
        .iter()
        .any(|a| a.session_id == id && a.status == crate::model::ApprovalStatus::Pending)
}

fn text_message(role: &str, text: &str) -> Value {
    json!({"kind": "message", "role": role, "messageId": Uuid::new_v4(), "parts": [{"kind": "text", "text": text}]})
}

/// The A2A task for a session; `result` is its final result once it has one.
pub fn task_of(session: &SessionRecord, result: Option<&Value>, waiting: bool) -> Value {
    let context = session
        .input
        .pointer("/a2a/context_id")
        .and_then(Value::as_str)
        .map_or_else(|| session.id.to_string(), str::to_string);
    // A person has to decide an approval in Sentra; the caller cannot answer it, and the message says so.
    let waiting = waiting && !session.status.is_terminal();
    let state = if waiting {
        "input-required"
    } else {
        task_state(session.status)
    };
    let mut status = json!({"state": state, "timestamp": session.updated_at.to_rfc3339()});
    if waiting {
        status["message"] = text_message(
            "agent",
            "waiting for a person to approve a step in Sentra; there is nothing to send here",
        );
    }
    if matches!(
        session.status,
        SessionStatus::Failed | SessionStatus::Expired
    ) {
        let why = session
            .error
            .clone()
            .unwrap_or_else(|| format!("the run ended as {:?}", session.status).to_lowercase());
        status["message"] = text_message("agent", &why);
    }
    let mut task =
        json!({"kind": "task", "id": session.id, "contextId": context, "status": status});
    if session.status == SessionStatus::Completed {
        if let Some(result) = result {
            task["artifacts"] = json!([{
                "artifactId": format!("{}-result", session.id),
                "name": "result",
                "parts": [{"kind": "text", "text": text_of(result)}],
            }]);
        }
    }
    task
}

fn ok(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn err(id: &Value, code: i64, message: impl Into<String>) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message.into()}})
}

/// What a message carries: its text (text parts joined by a newline) and at most one JSON object (a `data` part).
/// Only `role: user`. A file part, a second data part or a data part that is not an object up to `MAX_DATA` bytes is
/// refused; a message may be data only.
fn message_content(msg: &Value) -> Result<(String, Option<Value>), (i64, String)> {
    if msg.get("role").and_then(Value::as_str) != Some("user") {
        return Err((INVALID_PARAMS, "message.role must be \"user\"".into()));
    }
    let parts = msg
        .get("parts")
        .and_then(Value::as_array)
        .filter(|p| !p.is_empty())
        .ok_or((
            INVALID_PARAMS,
            "message.parts must be a non-empty list".into(),
        ))?;
    let mut text = String::new();
    let mut data: Option<Value> = None;
    for p in parts {
        match p.get("kind").and_then(Value::as_str) {
            Some("text") => {
                let t = p
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or((INVALID_PARAMS, "a text part needs a string text".into()))?;
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(t);
            }
            Some("data") => {
                let d = p
                    .get("data")
                    .filter(|d| d.is_object())
                    .ok_or((INVALID_PARAMS, "a data part needs a JSON object".into()))?;
                if data.is_some() {
                    return Err((INVALID_PARAMS, "at most one data part is supported".into()));
                }
                if d.to_string().len() > MAX_DATA {
                    return Err((
                        INVALID_PARAMS,
                        format!("a data part may be at most {MAX_DATA} bytes"),
                    ));
                }
                data = Some(d.clone());
            }
            _ => {
                return Err((
                    CONTENT_TYPE_UNSUPPORTED,
                    "only text and data parts are supported".into(),
                ));
            }
        }
    }
    if text.chars().count() > MAX_TEXT || (text.trim().is_empty() && data.is_none()) {
        return Err((
            INVALID_PARAMS,
            format!("the message must have 1 to {MAX_TEXT} characters of text or a data part"),
        ));
    }
    Ok((text, data))
}

fn plain_id(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 100
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// A task started over A2A on this agent, or the JSON-RPC error that says it is not there.
async fn find_task(
    state: &AppState,
    agent: &str,
    params: &Value,
) -> Result<SessionRecord, (i64, String)> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or((INVALID_PARAMS, "id must be a task id".into()))?;
    state
        .store
        .get_session(id)
        .await
        .filter(|s| s.agent == agent && s.input.get("a2a").is_some())
        .ok_or((TASK_NOT_FOUND, "task not found".into()))
}

/// The session input: the text as `task`, the data part (if any) as `data`, and the A2A ids.
fn input_for(
    text: &str,
    data: Option<Value>,
    message_id: &str,
    context_id: &Option<String>,
) -> Value {
    let mut input =
        json!({"task": text, "a2a": {"message_id": message_id, "context_id": context_id}});
    if let Some(d) = data {
        input["data"] = d;
    }
    input
}

async fn send(state: &Arc<AppState>, agent: &str, params: &Value) -> Result<Value, (i64, String)> {
    let msg = params
        .get("message")
        .ok_or((INVALID_PARAMS, "message is required".into()))?;
    let (text, data) = message_content(msg)?;
    let message_id = msg
        .get("messageId")
        .and_then(Value::as_str)
        .filter(|m| plain_id(m))
        .ok_or((
            INVALID_PARAMS,
            "message.messageId must be 1 to 100 letters, digits, '-', '_', '.' or ':'".into(),
        ))?;
    let context_id = match msg.get("contextId") {
        None | Some(Value::Null) => None,
        Some(Value::String(c)) if plain_id(c) => Some(c.clone()),
        Some(_) => return Err((INVALID_PARAMS, "message.contextId is not valid".into())),
    };
    let req = CreateSessionRequest {
        agent: agent.to_string(),
        input: input_for(&text, data, message_id, &context_id),
        ttl_seconds: None,
        request_id: Some(format!("a2a-{message_id}")),
        start_policy: Default::default(),
        parent_session_id: None,
        rerun_of: None,
        user_id: None,
    };
    match create_session(State(state.clone()), Json(req)).await {
        Ok((_, Json(view))) => {
            let record = state.store.get_session(view.id).await;
            match record {
                Some(r) => Ok(task_of(&r, None, false)),
                None => Err((INTERNAL, "the task was not stored".into())),
            }
        }
        Err(e) => Err((
            match e.status().as_u16() {
                400 | 409 | 423 | 429 => INVALID_REQUEST,
                404 => INVALID_REQUEST,
                _ => INTERNAL,
            },
            e.message().to_string(),
        )),
    }
}

/// `POST /v1/a2a/{name}`: one JSON-RPC 2.0 request. Always HTTP 200; failures are in the body.
pub(crate) async fn rpc(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Json<Value> {
    let null = Value::Null;
    if state.config.a2a_url.is_none() {
        return Json(err(&null, INVALID_REQUEST, "A2A is not enabled"));
    }
    let Ok(req) = serde_json::from_slice::<Value>(&body) else {
        return Json(err(&null, PARSE_ERROR, "the body is not JSON"));
    };
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    if req.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || !matches!(id, Value::Null | Value::String(_) | Value::Number(_))
    {
        return Json(err(&id, INVALID_REQUEST, "not a JSON-RPC 2.0 request"));
    }
    if state.store.get_agent(&name).await.is_none() {
        return Json(err(&id, INVALID_REQUEST, "agent not found"));
    }
    // A call from another agent carries that agent's signed identity; it may only reach the agents its manifest allows.
    // This covers every method, so an agent cannot read or cancel a task it may not start.
    let identity = headers
        .get(crate::egress::IDENTITY_HEADER)
        .and_then(|v| v.to_str().ok());
    if let Err(message) = crate::org::check_caller(&state, identity, &name).await {
        return Json(err(&id, INVALID_REQUEST, message));
    }
    let params = req.get("params").cloned().unwrap_or(Value::Null);
    let outcome = match req.get("method").and_then(Value::as_str) {
        Some("message/send") => send(&state, &name, &params).await,
        Some("tasks/get") => match find_task(&state, &name, &params).await {
            Ok(s) => {
                let result = if s.status == SessionStatus::Completed {
                    let events = state.store.events_after(s.id, 0).await.unwrap_or_default();
                    Some(final_result(&events).0)
                } else {
                    None
                };
                let waiting = has_pending_approval(&state, s.id).await;
                Ok(task_of(&s, result.as_ref(), waiting))
            }
            Err(e) => Err(e),
        },
        Some("tasks/cancel") => match find_task(&state, &name, &params).await {
            Ok(s) if s.status.is_terminal() => {
                Err((NOT_CANCELABLE, "the task has already ended".into()))
            }
            Ok(s) => match cancel_session(State(state.clone()), Path(s.id)).await {
                Ok(_) => match state.store.get_session(s.id).await {
                    Some(after) => Ok(task_of(&after, None, false)),
                    None => Err((INTERNAL, "the task disappeared".into())),
                },
                Err(e) => Err((NOT_CANCELABLE, e.message().to_string())),
            },
            Err(e) => Err(e),
        },
        Some(m) => Err((METHOD_NOT_FOUND, format!("method {m:?} is not supported"))),
        None => Err((INVALID_REQUEST, "method is required".into())),
    };
    Json(match outcome {
        Ok(result) => ok(&id, result),
        Err((code, message)) => err(&id, code, message),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(owner: Option<&str>, skills: &[&str]) -> crate::model::AgentRecord {
        let mut m: crate::model::AgentManifest =
            serde_json::from_value(json!({"template": "t"})).unwrap();
        m.owner = owner.map(str::to_string);
        m.skills = skills.iter().map(|s| s.to_string()).collect();
        crate::model::AgentRecord {
            name: "inv".into(),
            version: "v9".into(),
            digest_sha256: String::new(),
            manifest: m,
            created_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn the_card_points_at_the_configured_base_and_claims_only_what_is_built() {
        let c = agent_card(
            &agent(Some("platform"), &["pdf"]),
            "https://sentra.example/",
        );
        assert_eq!(c["url"], "https://sentra.example/v1/a2a/inv");
        assert_eq!(c["version"], "v9");
        assert_eq!(c["capabilities"]["streaming"], false);
        assert_eq!(c["capabilities"]["pushNotifications"], false);
        assert_eq!(c["skills"][0]["id"], "pdf");
        assert_eq!(c["provider"]["organization"], "platform");
        assert_eq!(c["security"][0]["bearer"], json!([]));
        let plain = agent_card(&agent(None, &[]), "https://s");
        assert_eq!(plain["skills"][0]["id"], "run");
        assert!(plain.get("provider").is_none());
    }

    #[test]
    fn session_states_map_to_task_states() {
        use SessionStatus::*;
        let got: Vec<&str> = [
            Creating,
            Running,
            Hibernating,
            Hibernated,
            Completed,
            Failed,
            Cancelled,
            Expired,
        ]
        .into_iter()
        .map(task_state)
        .collect();
        assert_eq!(
            got,
            [
                "submitted",
                "working",
                "working",
                "working",
                "completed",
                "failed",
                "canceled",
                "failed"
            ]
        );
    }

    #[test]
    fn a_data_part_is_one_bounded_object_and_reaches_the_input() {
        let (text, data) = message_content(&json!({"role": "user", "parts": [
            {"kind": "text", "text": "summarize"}, {"kind": "data", "data": {"rows": [1, 2], "id": "x"}}]}))
        .unwrap();
        assert_eq!(text, "summarize");
        let input = input_for(&text, data, "m1", &None);
        assert_eq!(input["task"], "summarize");
        assert_eq!(input["data"]["rows"], json!([1, 2]));
        assert_eq!(input["a2a"]["message_id"], "m1");
        // Without a data part there is no `data` key at all.
        assert!(input_for("x", None, "m1", &None).get("data").is_none());
        // A message may be data only.
        assert!(message_content(
            &json!({"role": "user", "parts": [{"kind": "data", "data": {"a": 1}}]})
        )
        .is_ok());
        let bad = |v: Value| message_content(&v).unwrap_err().0;
        // Not an object, two of them, or too big.
        assert_eq!(
            bad(json!({"role": "user", "parts": [{"kind": "data", "data": [1]}]})),
            INVALID_PARAMS
        );
        assert_eq!(
            bad(
                json!({"role": "user", "parts": [{"kind": "data", "data": {"a": 1}}, {"kind": "data", "data": {"b": 2}}]})
            ),
            INVALID_PARAMS
        );
        assert_eq!(
            bad(
                json!({"role": "user", "parts": [{"kind": "data", "data": {"a": "x".repeat(MAX_DATA)}}]})
            ),
            INVALID_PARAMS
        );
    }

    #[test]
    fn only_user_text_messages_are_accepted() {
        let good = json!({"role": "user", "parts": [{"kind": "text", "text": "a"}, {"kind": "text", "text": "b"}]});
        assert_eq!(message_content(&good).unwrap(), ("a\nb".to_string(), None));
        let bad = |v: Value| message_content(&v).unwrap_err().0;
        assert_eq!(
            bad(json!({"role": "agent", "parts": [{"kind": "text", "text": "a"}]})),
            INVALID_PARAMS
        );
        assert_eq!(bad(json!({"role": "user", "parts": []})), INVALID_PARAMS);
        assert_eq!(
            bad(json!({"role": "user", "parts": [{"kind": "file", "file": {}}]})),
            CONTENT_TYPE_UNSUPPORTED
        );
        assert_eq!(
            bad(json!({"role": "user", "parts": [{"kind": "text", "text": "  "}]})),
            INVALID_PARAMS
        );
        assert_eq!(
            bad(
                json!({"role": "user", "parts": [{"kind": "text", "text": "x".repeat(MAX_TEXT + 1)}]})
            ),
            INVALID_PARAMS
        );
    }
}
