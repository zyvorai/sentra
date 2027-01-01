// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! The MCP gateway: tool servers the operator has registered, reached through the egress broker.
//! (docs/merion/design/mcp-gateway.md)
//!
//! An agent calls `POST /v1/mcp/{server}` on the broker port with a JSON-RPC body. The gateway checks the server is
//! registered, the JSON-RPC method is one it relays, a `tools/call` names a tool the operator listed, and the
//! session is under the server's rate limit; it journals the call (names only, never arguments) and then hands the
//! request to the ordinary egress broker, so the agent's host rules, body rules, DLP, taint and approvals all still
//! apply. A registry entry is necessary, not sufficient.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    model::{EgressRequest, Reach, SessionRecord},
    tool_conditions::{call_key, name_matches, Condition, Facts, MAX_CONDITIONS},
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
use sha2::Digest;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use uuid::Uuid;

/// JSON-RPC methods the gateway relays. Everything else (sampling, resources, prompts, completion, unknown) is refused.
const RELAYED: [&str; 5] = [
    "initialize",
    "notifications/initialized",
    "ping",
    "tools/list",
    "tools/call",
];
const MAX_NAME: usize = 64;
const MAX_TOOLS: usize = 256;
const MAX_RATE: u32 = 6000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct McpServer {
    /// Set from the path, never from the body.
    #[serde(default)]
    pub name: String,
    /// `https`, or `http` to a loopback address.
    pub url: String,
    /// Name of a vault credential the broker attaches. The agent never sees its value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
    /// Tools a `tools/call` may name. Empty means no tool can be called.
    #[serde(default)]
    pub tools: Vec<String>,
    /// Calls per session per minute (any relayed method). No limit when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_calls_per_minute: Option<u32>,
    /// Calls per agent per minute, over all of its sessions (any relayed method). No limit when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_calls_per_minute_per_agent: Option<u32>,
    /// Which agents may use this server, by the reach of the manifest their session runs (see [`Reach`]). Empty
    /// means any. Enforced even with `dry_run`, which only covers `rules`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_reach: Vec<Reach>,
    /// Per-tool rules on top of `tools`. A listed tool with no matching rule is allowed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<ToolRule>,
    /// When true the rules never block or hold: a call a rule would have refused or held goes through and is journaled
    /// as `would_deny` / `would_require_justification` / `would_require_approval`, so a policy can be tried first.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dry_run: bool,
    /// Tool-definition pinning (see `mcp_pins`): a listed tool whose definition looks planted, or differs from the
    /// one an admin approved, is left out of `tools/list` and refused in `tools/call` until an admin approves it.
    /// Definitions are scanned and recorded either way; this turns on the enforcement.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pin_tools: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuleAction {
    /// Refuse the call (403).
    Deny,
    /// Refuse unless `params._meta.justification` gives a reason of 10 to 300 characters; the reason is journaled.
    RequireJustification,
    /// Hold the call until a person approves it (see `tool_approval`).
    RequireApproval,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ToolRule {
    /// A tool name, or a prefix ending in `*` (`delete_*`).
    pub tool: String,
    pub action: RuleAction,
    /// Conditions that must all hold for the rule to apply. Empty means every call of the tool.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub when: Vec<Condition>,
}

impl ToolRule {
    fn matches(&self, tool: &str) -> bool {
        name_matches(&self.tool, tool)
    }

    /// Whether every condition holds for this call. One condition that is definitely false settles it; otherwise one
    /// that cannot be evaluated is an error, so the order of conditions never matters.
    fn applies(&self, arguments: Option<&Value>, facts: &Facts) -> Result<bool, String> {
        let mut failed = None;
        for condition in &self.when {
            match condition.holds(arguments, facts) {
                Ok(true) => {}
                Ok(false) => return Ok(false),
                Err(why) => failed = Some(why),
            }
        }
        match failed {
            Some(why) => Err(why),
            None => Ok(true),
        }
    }
}

const MAX_RULES: usize = 64;
const JUSTIFICATION_MIN: usize = 10;
const JUSTIFICATION_MAX: usize = 300;

/// What the rules make of one `tools/call`.
#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Deny(String),
    /// A rule asked for a reason and this call gave one.
    Justified(String),
    NeedsJustification(String),
    /// A person must approve this call. Carries the reason the call gave, if any.
    NeedsApproval(Option<String>),
}

/// Pure: judge a `tools/call` of `tool` against the server's rules. Deny beats everything; a rule whose conditions
/// cannot be evaluated refuses the call; then a required reason, then a required approval.
pub fn judge(server: &McpServer, tool: &str, body: &Value, facts: &Facts) -> Verdict {
    judge_rules(
        &server.rules,
        tool,
        body.pointer("/params/arguments"),
        body.pointer("/params/_meta/justification")
            .and_then(Value::as_str),
        facts,
    )
}

/// The same judgement over any list of rules (the CLI tool hooks use it too).
pub(crate) fn judge_rules(
    rules: &[ToolRule],
    tool: &str,
    arguments: Option<&Value>,
    justification: Option<&str>,
    facts: &Facts,
) -> Verdict {
    let mut actions = Vec::new();
    let mut unevaluable = None;
    for (index, rule) in rules.iter().enumerate() {
        if !rule.matches(tool) {
            continue;
        }
        match rule.applies(arguments, facts) {
            Ok(true) => actions.push(rule.action),
            Ok(false) => {}
            Err(why) => unevaluable = Some((index + 1, why)),
        }
    }
    if actions.contains(&RuleAction::Deny) {
        return Verdict::Deny(format!("tool {tool} is denied by policy"));
    }
    if let Some((number, why)) = unevaluable {
        return Verdict::Deny(format!(
            "tool {tool} is refused: rule {number} could not be evaluated ({why})"
        ));
    }
    let reason = justification
        .map(str::trim)
        .filter(|r| (JUSTIFICATION_MIN..=JUSTIFICATION_MAX).contains(&r.chars().count()))
        .map(str::to_string);
    let wants_reason = actions.contains(&RuleAction::RequireJustification);
    if wants_reason && reason.is_none() {
        return Verdict::NeedsJustification(format!(
            "tool {tool} needs a reason: add params._meta.justification ({JUSTIFICATION_MIN} to {JUSTIFICATION_MAX} characters)"
        ));
    }
    if actions.contains(&RuleAction::RequireApproval) {
        return Verdict::NeedsApproval(reason);
    }
    match reason {
        Some(r) if wants_reason => Verdict::Justified(r),
        _ => Verdict::Allow,
    }
}

fn facts(session: &SessionRecord) -> Facts {
    Facts {
        tainted: !session.tainted_by.is_empty(),
        calls: session.mcp_calls.clone(),
    }
}

/// An MCP server registration is a URL plus a few lists; larger bodies are refused before parsing.
pub const MAX_SERVER_BYTES: usize = 64 * 1024;

impl McpServer {
    pub fn parse(name: &str, text: &str) -> Result<Self, String> {
        if text.len() > MAX_SERVER_BYTES {
            return Err(format!(
                "server definition exceeds {MAX_SERVER_BYTES} bytes"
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
        let mut s: Self =
            serde_json::from_str(text).map_err(|e| format!("server is not valid: {e}"))?;
        s.name = name.to_string();
        let url = url::Url::parse(&s.url).map_err(|e| format!("url is not valid: {e}"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err("url may not carry credentials; use `credential`".into());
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
        if s.tools.len() > MAX_TOOLS || s.tools.iter().any(|t| t.trim().is_empty()) {
            return Err(format!("tools: at most {MAX_TOOLS}, none empty"));
        }
        if s.rules.len() > MAX_RULES || s.rules.iter().any(|r| r.tool.trim().is_empty()) {
            return Err(format!(
                "rules: at most {MAX_RULES}, none with an empty tool"
            ));
        }
        for (index, rule) in s.rules.iter().enumerate() {
            if rule.when.len() > MAX_CONDITIONS {
                return Err(format!(
                    "rule {}: at most {MAX_CONDITIONS} conditions",
                    index + 1
                ));
            }
            for condition in &rule.when {
                condition
                    .validate()
                    .map_err(|e| format!("rule {}: {e}", index + 1))?;
            }
        }
        for (field, limit) in [
            ("max_calls_per_minute", s.max_calls_per_minute),
            (
                "max_calls_per_minute_per_agent",
                s.max_calls_per_minute_per_agent,
            ),
        ] {
            if limit.is_some_and(|n| n == 0 || n > MAX_RATE) {
                return Err(format!("{field} must be 1 to {MAX_RATE}"));
            }
        }
        Ok(s)
    }
}

/// What the gateway makes of a request body.
#[derive(Debug, PartialEq, Eq)]
pub enum Call {
    /// A relayed method; `tool` is set for `tools/call`.
    Relay {
        method: String,
        tool: Option<String>,
    },
    Refuse(String),
}

/// Pure check of a JSON-RPC body against a server's allowlist.
pub fn check(server: &McpServer, body: &Value) -> Call {
    let Some(object) = body.as_object() else {
        return Call::Refuse("batches and non-objects are not relayed".into());
    };
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Call::Refuse("not a JSON-RPC 2.0 request".into());
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return Call::Refuse("no method".into());
    };
    if !RELAYED.contains(&method) {
        return Call::Refuse(format!("method {method} is not relayed"));
    }
    if method != "tools/call" {
        return Call::Relay {
            method: method.into(),
            tool: None,
        };
    }
    let tool = object
        .get("params")
        .and_then(|p| p.get("name"))
        .and_then(Value::as_str);
    match tool {
        Some(t) if server.tools.iter().any(|allowed| allowed == t) => Call::Relay {
            method: method.into(),
            tool: Some(t.into()),
        },
        Some(t) => Call::Refuse(format!("tool {t} is not listed for this server")),
        None => Call::Refuse("tools/call names no tool".into()),
    }
}

type Window = VecDeque<Instant>;
/// Whose calls a window counts, and on which server.
#[derive(PartialEq, Eq, Hash)]
enum Caller {
    Session(Uuid),
    Agent(String),
}

fn windows() -> &'static Mutex<HashMap<(Caller, String), Window>> {
    static W: OnceLock<Mutex<HashMap<(Caller, String), Window>>> = OnceLock::new();
    W.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Records a call and returns `None` while the session and its agent are both under the server's per-minute limits;
/// otherwise says which is spent and records nothing.
pub fn over_rate(
    session: Uuid,
    agent: &str,
    server: &McpServer,
    now: Instant,
) -> Option<&'static str> {
    let limits: Vec<_> = [
        (
            server.max_calls_per_minute,
            Caller::Session(session),
            "session",
        ),
        (
            server.max_calls_per_minute_per_agent,
            Caller::Agent(agent.to_string()),
            "agent",
        ),
    ]
    .into_iter()
    .filter_map(|(limit, caller, who)| Some((limit?, (caller, server.name.clone()), who)))
    .collect();
    if limits.is_empty() {
        return None;
    }
    let fresh = |t: &Instant| now.duration_since(*t) < Duration::from_secs(60);
    let mut all = windows().lock().unwrap_or_else(|e| e.into_inner());
    // A session that is gone leaves a window behind; keep the map small.
    if all.len() > 4096 {
        all.retain(|_, w| w.back().is_some_and(fresh));
    }
    for (limit, key, who) in &limits {
        if let Some(w) = all.get_mut(key) {
            while w.front().is_some_and(|t| !fresh(t)) {
                w.pop_front();
            }
            if w.len() >= *limit as usize {
                return Some(who);
            }
        }
    }
    for (_, key, _) in limits {
        all.entry(key).or_default().push_back(now);
    }
    None
}

/// Why this session's agent may not use `server` at all, if its reach is not one the server allows. A manifest that
/// cannot be read is refused.
async fn reach_refusal(
    state: &AppState,
    session: &SessionRecord,
    server: &McpServer,
) -> Option<String> {
    if server.allowed_reach.is_empty() {
        return None;
    }
    let Ok(agent) = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
    else {
        return Some("this server is limited by reach, and the agent's cannot be read".into());
    };
    let reach = agent.manifest.reach();
    (!server.allowed_reach.contains(&reach))
        .then(|| format!("agents with {reach} reach may not use this server"))
}

/// `POST /v1/mcp/{server}` on the broker router.
pub async fn relay(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    crate::egress::MaybePeer(peer): crate::egress::MaybePeer,
    Json(body): Json<Value>,
) -> Response {
    let deny = |status: StatusCode, message: String| {
        (status, Json(json!({ "error": message }))).into_response()
    };
    let session = match crate::egress::authenticate_session(&state, &headers).await {
        Ok(s) => s,
        Err((status, message)) => return deny(status, message),
    };
    let Some(server) = state.store.get_mcp_server(&name).await else {
        return deny(StatusCode::NOT_FOUND, "no such MCP server".into());
    };
    let journal = |phase: AuditPhase, detail: Value| {
        let state = state.clone();
        let (session, server) = (session.id, server.name.clone());
        async move {
            tool_event(&state, session, &server, phase, &detail).await;
            if let Err(error) = state
                .store
                .audit
                .append(Some(session), phase, "mcp.call", Some(server), detail)
                .await
            {
                tracing::error!(%error, "failed to write mcp audit entry");
            }
        }
    };
    let (method, tool) = match check(&server, &body) {
        Call::Relay { method, tool } => (method, tool),
        Call::Refuse(reason) => {
            // a refused `tools/call` still names its tool, so the journal and the event stream can say which
            let tool = (body.get("method").and_then(Value::as_str) == Some("tools/call"))
                .then(|| body.pointer("/params/name").and_then(Value::as_str))
                .flatten();
            journal(
                AuditPhase::Denied,
                json!({ "reason": reason, "method": body.get("method").and_then(Value::as_str).filter(|m| *m == "tools/call"), "tool": tool }),
            )
            .await;
            return deny(StatusCode::FORBIDDEN, reason);
        }
    };
    if let Some(reason) = reach_refusal(&state, &session, &server).await {
        journal(
            AuditPhase::Denied,
            json!({ "policy": "allowed_reach", "reason": reason, "method": method, "tool": tool }),
        )
        .await;
        return deny(StatusCode::FORBIDDEN, reason);
    }
    if let (Some(t), "tools/call") = (tool.as_deref(), method.as_str()) {
        // A project's tool limit is not part of the server's rules, so their dry run does not lift it.
        let refused = state
            .store
            .projects
            .tool_refusal(&session.tool_limits, &session.agent, &server.name, t)
            .await;
        if let Some(reason) = refused {
            journal(
                AuditPhase::Denied,
                json!({ "tool": t, "policy": "project_allowed_tools", "reason": reason }),
            )
            .await;
            return deny(StatusCode::FORBIDDEN, reason);
        }
        let refusal = match judge(&server, t, &body, &facts(&session)) {
            Verdict::Allow => None,
            // Held further down, after the checks that could refuse the call without bothering anyone.
            Verdict::NeedsApproval(_) if !server.dry_run => None,
            Verdict::NeedsApproval(_) => Some((
                "would_require_approval",
                format!("tool {t} would be held for a person"),
            )),
            Verdict::Justified(reason) => {
                journal(
                    AuditPhase::Approved,
                    json!({ "tool": t, "policy": "require_justification", "justification": reason }),
                )
                .await;
                None
            }
            Verdict::Deny(reason) => Some(("would_deny", reason)),
            Verdict::NeedsJustification(reason) => Some(("would_require_justification", reason)),
        };
        if let Some((would, reason)) = refusal {
            if server.dry_run {
                journal(
                    AuditPhase::Planned,
                    json!({ "dry_run": true, "would": would, "tool": t, "reason": reason }),
                )
                .await;
            } else {
                journal(
                    AuditPhase::Denied,
                    json!({ "tool": t, "policy": would.trim_start_matches("would_"), "reason": reason }),
                )
                .await;
                return deny(StatusCode::FORBIDDEN, reason);
            }
        }
    }
    if let Some(who) = over_rate(session.id, &session.agent, &server, Instant::now()) {
        let reason =
            format!("rate limit for this server reached for this {who}; try again shortly");
        journal(
            AuditPhase::Denied,
            json!({ "reason": reason, "method": method, "tool": tool }),
        )
        .await;
        return deny(StatusCode::TOO_MANY_REQUESTS, reason);
    }
    if let (true, Some(t), "tools/call") = (server.pin_tools, tool.as_deref(), method.as_str()) {
        let held = state
            .store
            .list_mcp_pins(&server.name)
            .await
            .into_iter()
            .find(|p| p.tool == t && p.blocked());
        if let Some(pin) = held {
            let reason = format!(
                "tool {t} is held back: its definition is {} and an admin has not approved it",
                pin.status()
            );
            journal(
                AuditPhase::Denied,
                json!({ "tool": t, "policy": "pin_tools", "status": pin.status(), "findings": pin.findings }),
            )
            .await;
            return deny(StatusCode::FORBIDDEN, reason);
        }
    }
    let server = match tool.as_deref() {
        Some(t) if method == "tools/call" => {
            match admit(&state, session.id, server.clone(), t, &body).await {
                Ok(current) => current,
                Err((status, policy, reason)) => {
                    journal(
                        AuditPhase::Denied,
                        json!({ "tool": t, "policy": policy, "reason": reason }),
                    )
                    .await;
                    return deny(status, reason);
                }
            }
        }
        _ => server.clone(),
    };
    let request = EgressRequest {
        url: server.url.clone(),
        method: "POST".into(),
        headers: [("content-type".to_string(), "application/json".to_string())].into(),
        body_base64: Some(
            base64::engine::general_purpose::STANDARD.encode(body.to_string().as_bytes()),
        ),
        credential: server.credential.clone(),
    };
    match crate::egress::proxy_inner(&state, &headers, request, peer).await {
        Ok(mut value) => {
            if method == "tools/list" {
                watch_listing(&state, &server, session.id, &mut value).await;
            }
            journal(
                AuditPhase::Performed,
                json!({ "method": method, "tool": tool, "status": value.get("status") }),
            )
            .await;
            (StatusCode::OK, Json(value)).into_response()
        }
        Err((status, message)) => {
            journal(
                AuditPhase::Denied,
                json!({ "method": method, "tool": tool, "reason": message }),
            )
            .await;
            deny(status, message)
        }
    }
}

type Refusal = (StatusCode, &'static str, String);

/// The last word before a `tools/call` is sent. It judges the call against the server as registered now and the
/// session's history as it is now, and records the call in that history in the same step, so two calls in flight cannot
/// both slip under a history rule. A call that needs a person is held here, then judged again: a rule or a listing that
/// changed while it waited still applies.
async fn admit(
    state: &AppState,
    session_id: Uuid,
    registered: McpServer,
    tool: &str,
    body: &Value,
) -> Result<McpServer, Refusal> {
    let refuse = |policy, reason: String| Err((StatusCode::FORBIDDEN, policy, reason));
    let mut approved = false;
    loop {
        let Some(server) = state.store.get_mcp_server(&registered.name).await else {
            return refuse("registry", "the server was removed".into());
        };
        // An approval is for one destination and one credential.
        if server.url != registered.url || server.credential != registered.credential {
            return refuse(
                "registry",
                "the server's registration changed; call again".into(),
            );
        }
        if let Call::Refuse(reason) = check(&server, body) {
            return refuse("registry", reason);
        }
        let Some(current) = state.store.get_session(session_id).await else {
            return refuse("session", "the session has ended".into());
        };
        if let Some(reason) = reach_refusal(state, &current, &server).await {
            return refuse("allowed_reach", reason);
        }
        if server.pin_tools {
            let held = state
                .store
                .list_mcp_pins(&server.name)
                .await
                .into_iter()
                .any(|p| p.tool == tool && p.blocked());
            if held {
                return refuse("pin_tools", format!("tool {tool} is held back"));
            }
        }
        let mut verdict = Verdict::Allow;
        let session = state
            .store
            .update_session(session_id, |s| {
                verdict = judge(&server, tool, body, &facts(s));
                let admitted = server.dry_run
                    || match verdict {
                        Verdict::Allow | Verdict::Justified(_) => true,
                        Verdict::NeedsApproval(_) => approved,
                        Verdict::Deny(_) | Verdict::NeedsJustification(_) => false,
                    };
                if admitted && !s.status.is_terminal() {
                    let n = s.mcp_calls.entry(call_key(&server.name, tool)).or_insert(0);
                    *n = n.saturating_add(1);
                }
            })
            .await
            .map_err(|error| {
                tracing::error!(%error, "failed to record a tool call");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "history",
                    "the call could not be recorded, so it was not sent".to_string(),
                )
            })?;
        if session.status.is_terminal() {
            return refuse("session", "the session has ended".into());
        }
        if server.dry_run {
            return Ok(server);
        }
        match verdict {
            Verdict::Allow | Verdict::Justified(_) => return Ok(server),
            Verdict::Deny(reason) => return refuse("deny", reason),
            Verdict::NeedsJustification(reason) => return refuse("require_justification", reason),
            Verdict::NeedsApproval(_) if approved => return Ok(server),
            Verdict::NeedsApproval(justification) => {
                let ask = approval_ask(&server.name, tool, body, justification.as_deref())
                    .map_err(|why| (StatusCode::FORBIDDEN, "require_approval", why))?;
                crate::tool_approval::hold(state, &session, ask)
                    .await
                    .map_err(|(status, why)| (status, "require_approval", why))?;
                approved = true;
            }
        }
    }
}

/// What the approver sees. Refuses a call whose arguments cannot be shown in full.
fn approval_ask(
    server: &str,
    tool: &str,
    body: &Value,
    justification: Option<&str>,
) -> Result<crate::tool_approval::ToolAsk, String> {
    let arguments = body
        .pointer("/params/arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let raw = arguments.to_string();
    let preview = crate::preview::tool_call(server, tool, &arguments, justification)
        .map_err(|e| e.to_string())?;
    let mut planned = json!({
        "server": server,
        "tool": tool,
        "arguments_bytes": raw.len(),
        "arguments_sha256": hex::encode(sha2::Sha256::digest(raw.as_bytes())),
    });
    if let Some(j) = justification {
        planned["justification"] = json!(j);
    }
    Ok(crate::tool_approval::ToolAsk {
        subject: call_key(server, tool),
        planned,
        prompt: format!("Agent wants to call {tool} on MCP server {server}"),
        preview,
    })
}

/// Tells the session's event stream (and so AG-UI) that a tool call finished or was refused: its server, tool and outcome only.
/// Nothing for a call still in flight, a dry-run, or anything that is not a named `tools/call`.
async fn tool_event(
    state: &AppState,
    session: Uuid,
    server: &str,
    phase: AuditPhase,
    detail: &Value,
) {
    let outcome = match phase {
        AuditPhase::Performed => "performed",
        AuditPhase::Denied => "refused",
        _ => return,
    };
    let Some(tool) = detail.get("tool").and_then(Value::as_str) else {
        return;
    };
    if detail.get("method").and_then(Value::as_str) == Some("tools/list") {
        return;
    }
    let mut data =
        json!({"id": Uuid::new_v4(), "server": server, "tool": tool, "outcome": outcome});
    if phase == AuditPhase::Denied {
        if let Some(reason) = detail.get("reason").and_then(Value::as_str) {
            data["reason"] = json!(reason);
        }
    }
    if let Err(error) = state
        .store
        .append_event(session, "host.tool_call", data)
        .await
    {
        tracing::warn!(%error, "could not record a tool call event");
    }
}

/// Reads a `tools/list` answer: records each definition's hash, audits tools that look planted or changed, and, with
/// `pin_tools`, removes held-back tools from what the agent receives. Anything it cannot parse passes through.
async fn watch_listing(state: &AppState, server: &McpServer, session: Uuid, value: &mut Value) {
    if value.get("status").and_then(Value::as_u64) != Some(200) {
        return;
    }
    let Some(raw) = value
        .get("body_base64")
        .and_then(Value::as_str)
        .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
    else {
        return;
    };
    let Ok(mut doc) = serde_json::from_slice::<Value>(&raw) else {
        return;
    };
    let Some(tools) = doc
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .cloned()
    else {
        return;
    };
    let (changes, pins) = match state.store.observe_mcp_tools(&server.name, &tools).await {
        Ok(r) => r,
        Err(error) => {
            tracing::error!(%error, "failed to record MCP tool definitions");
            return;
        }
    };
    for c in &changes {
        let _ = state
            .store
            .audit
            .append(
                Some(session),
                AuditPhase::Denied,
                "mcp.tool_flagged",
                Some(server.name.clone()),
                json!({ "tool": c.tool, "status": c.status, "findings": c.findings,
                        "definition": c.seen, "enforced": server.pin_tools }),
            )
            .await;
    }
    if !server.pin_tools {
        return;
    }
    let mut kept = tools;
    if crate::mcp_pins::strip_blocked(&mut kept, &pins) == 0 {
        return;
    }
    doc["result"]["tools"] = Value::Array(kept);
    value["body_base64"] = json!(base64::engine::general_purpose::STANDARD.encode(doc.to_string()));
    if let Some(h) = value.get_mut("headers").and_then(Value::as_object_mut) {
        h.retain(|k, _| !k.eq_ignore_ascii_case("content-length"));
    }
    if let Some(l) = value.get_mut("header_list").and_then(Value::as_array_mut) {
        l.retain(|p| {
            !p.get(0)
                .and_then(Value::as_str)
                .is_some_and(|n| n.eq_ignore_ascii_case("content-length"))
        });
    }
}

// ---- operator routes (public router) ----

/// `GET /v1/mcp/servers/{name}/pins`: each listed tool with its status, findings and definition hashes.
pub(crate) async fn list_pins(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let Some(server) = state.store.get_mcp_server(&name).await else {
        return Err(ApiError::not_found("no such MCP server"));
    };
    let tools: Vec<Value> = state
        .store
        .list_mcp_pins(&name)
        .await
        .into_iter()
        .map(|p| {
            json!({ "tool": p.tool, "status": p.status(), "blocked": p.blocked(),
                    "findings": p.findings, "approved": p.approved, "seen": p.seen })
        })
        .collect();
    Ok(Json(
        json!({ "server": name, "pin_tools": server.pin_tools, "tools": tools }),
    ))
}

/// `POST /v1/mcp/servers/{name}/pins/{tool}/approve`: accept the definition the server lists now.
pub(crate) async fn approve_pin(
    State(state): State<Arc<AppState>>,
    Path((name, tool)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    if state.store.get_mcp_server(&name).await.is_none() {
        return Err(ApiError::not_found("no such MCP server"));
    }
    let Some((pin, previous)) = state
        .store
        .approve_mcp_pin(&name, &tool)
        .await
        .map_err(ApiError::internal)?
    else {
        return Err(ApiError::not_found(
            "that tool has not been listed by the server",
        ));
    };
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.mcp_tool.approved",
            Some(name),
            json!({ "tool": tool, "approved": pin.approved, "previous": previous, "findings": pin.findings }),
        )
        .await;
    Ok(Json(
        json!({ "tool": pin.tool, "status": pin.status(), "approved": pin.approved }),
    ))
}

pub(crate) async fn list_servers(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({ "servers": state.store.list_mcp_servers().await }))
}

/// `GET /v1/mcp/servers/{name}/dry-run`: calls the server's rules would have refused while `dry_run` was on,
/// newest first, with a count per tool.
pub(crate) async fn dry_run_report(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    if state.store.get_mcp_server(&name).await.is_none() {
        return Err(ApiError::not_found("no such MCP server"));
    }
    let entries = state
        .store
        .audit
        .list(None, usize::MAX)
        .await
        .map_err(ApiError::internal)?;
    let hits: Vec<_> = entries
        .iter()
        .rev()
        .filter(|e| {
            e.action == "mcp.call"
                && e.subject.as_deref() == Some(name.as_str())
                && e.detail.get("dry_run") == Some(&json!(true))
        })
        .collect();
    let mut by_tool = std::collections::BTreeMap::<String, u64>::new();
    for e in &hits {
        let tool = e.detail.get("tool").and_then(Value::as_str).unwrap_or("?");
        *by_tool.entry(tool.to_string()).or_insert(0) += 1;
    }
    Ok(Json(json!({
        "server": name,
        "would_have_blocked": hits.len(),
        "by_tool": by_tool,
        "items": hits.iter().take(200).map(|e| json!({
            "at": e.at, "session_id": e.session_id,
            "tool": e.detail.get("tool"), "would": e.detail.get("would"),
        })).collect::<Vec<_>>(),
    })))
}

pub(crate) async fn get_server(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    state
        .store
        .get_mcp_server(&name)
        .await
        .map(|s| Json(json!(s)))
        .ok_or_else(|| ApiError::not_found("no such MCP server"))
}

pub(crate) async fn put_server(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    body: String,
) -> ApiResult<Json<Value>> {
    let server = McpServer::parse(&name, &body).map_err(ApiError::bad_request)?;
    state
        .store
        .save_mcp_server(server.clone())
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.mcp_server.set",
            Some(server.name.clone()),
            json!({ "url": server.url, "tools": server.tools, "credential": server.credential,
                    "max_calls_per_minute": server.max_calls_per_minute,
                    "max_calls_per_minute_per_agent": server.max_calls_per_minute_per_agent,
                    "allowed_reach": server.allowed_reach,
                    "rules": server.rules, "dry_run": server.dry_run, "pin_tools": server.pin_tools }),
        )
        .await;
    Ok(Json(json!(server)))
}

pub(crate) async fn delete_server(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let removed = state
        .store
        .delete_mcp_server(&name)
        .await
        .map_err(ApiError::internal)?;
    if !removed {
        return Err(ApiError::not_found("no such MCP server"));
    }
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "merion.mcp_server.removed",
            Some(name),
            json!({}),
        )
        .await;
    Ok(Json(json!({ "removed": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> McpServer {
        McpServer::parse(
            "files",
            r#"{"url":"https://mcp.example/rpc","tools":["read_file","list_dir"],"max_calls_per_minute":2}"#,
        )
        .unwrap()
    }

    fn ruled(rules: &str) -> McpServer {
        McpServer::parse(
            "files",
            &format!(r#"{{"url":"https://mcp.example/rpc","tools":["read_file","delete_file","delete_dir"],"rules":{rules}}}"#),
        )
        .unwrap()
    }

    fn call(tool: &str, justification: Option<&str>) -> Value {
        let mut params = json!({ "name": tool });
        if let Some(j) = justification {
            params["_meta"] = json!({ "justification": j });
        }
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":params})
    }

    #[test]
    fn deny_rules_match_by_name_or_prefix_and_beat_justification() {
        let s = ruled(
            r#"[{"tool":"delete_*","action":"deny"},{"tool":"delete_file","action":"require_justification"}]"#,
        );
        assert!(matches!(
            judge(
                &s,
                "delete_file",
                &call("delete_file", Some("cleaning up old logs")),
                &Facts::default()
            ),
            Verdict::Deny(_)
        ));
        assert!(matches!(
            judge(
                &s,
                "delete_dir",
                &call("delete_dir", None),
                &Facts::default()
            ),
            Verdict::Deny(_)
        ));
        assert_eq!(
            judge(&s, "read_file", &call("read_file", None), &Facts::default()),
            Verdict::Allow
        );
    }

    #[test]
    fn a_justification_rule_wants_a_reason_of_sensible_length() {
        let s = ruled(r#"[{"tool":"delete_file","action":"require_justification"}]"#);
        assert!(matches!(
            judge(
                &s,
                "delete_file",
                &call("delete_file", None),
                &Facts::default()
            ),
            Verdict::NeedsJustification(_)
        ));
        assert!(matches!(
            judge(
                &s,
                "delete_file",
                &call("delete_file", Some("too short")),
                &Facts::default()
            ),
            Verdict::NeedsJustification(_)
        ));
        assert!(matches!(
            judge(
                &s,
                "delete_file",
                &call("delete_file", Some(&"x".repeat(301))),
                &Facts::default()
            ),
            Verdict::NeedsJustification(_)
        ));
        assert_eq!(
            judge(
                &s,
                "delete_file",
                &call("delete_file", Some("  removing the stale export  ")),
                &Facts::default()
            ),
            Verdict::Justified("removing the stale export".into())
        );
    }

    #[test]
    fn conditions_narrow_a_rule_and_deny_still_wins() {
        let s = ruled(
            r#"[{"tool":"delete_*","action":"require_approval","when":[{"arg":"/path","op":"not_starts_with","value":"/tmp/"}]},
                {"tool":"delete_file","action":"deny","when":[{"arg":"/path","op":"starts_with","value":"/etc/"}]},
                {"tool":"delete_dir","action":"deny","when":[{"tainted":true}]}]"#,
        );
        let with = |tool: &str, args: Value| json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":tool,"arguments":args}});
        let clean = Facts::default();
        let verdict = |tool: &str, args: Value| judge(&s, tool, &with(tool, args), &clean);
        assert_eq!(
            verdict("delete_file", json!({"path":"/tmp/x"})),
            Verdict::Allow
        );
        assert_eq!(
            verdict("delete_file", json!({"path":"/home/x"})),
            Verdict::NeedsApproval(None)
        );
        assert!(matches!(
            verdict("delete_file", json!({"path":"/etc/passwd"})),
            Verdict::Deny(_)
        ));
        // Cannot be evaluated: refused, whatever the action of the rule.
        for args in [
            json!({}),
            json!({"path":7}),
            json!({"path":"/tmp/../etc"}),
            json!("/tmp/x"),
        ] {
            assert!(
                matches!(verdict("delete_file", args.clone()), Verdict::Deny(_)),
                "{args}"
            );
        }
        let tainted = Facts {
            tainted: true,
            ..Facts::default()
        };
        assert!(matches!(
            judge(
                &s,
                "delete_dir",
                &with("delete_dir", json!({"path":"/tmp/x"})),
                &tainted
            ),
            Verdict::Deny(_)
        ));
    }

    #[test]
    fn rules_are_validated_and_optional() {
        assert!(server().rules.is_empty() && !server().dry_run);
        assert!(McpServer::parse(
            "a",
            r#"{"url":"https://a.example","rules":[{"tool":" ","action":"deny"}]}"#
        )
        .is_err());
        assert!(McpServer::parse(
            "a",
            r#"{"url":"https://a.example","rules":[{"tool":"x","action":"allow"}]}"#
        )
        .is_err());
        assert!(McpServer::parse(
            "a",
            r#"{"url":"https://a.example","rules":[{"tool":"x","action":"deny","when":[{"arg":"/a","op":"gt","value":"1"}]}]}"#
        )
        .is_err());
        let s = ruled(r#"[{"tool":"x","action":"deny"}]"#);
        let again: McpServer = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(s, again);
    }

    #[test]
    fn parse_rejects_oversized_and_deeply_nested_bodies() {
        let big = format!(
            r#"{{"url":"https://a.example","tools":["{}"]}}"#,
            "t".repeat(MAX_SERVER_BYTES)
        );
        let err = McpServer::parse("a", &big).unwrap_err();
        assert!(err.contains("exceeds"), "{err}");
        let deep = format!("{}1{}", "[".repeat(5000), "]".repeat(5000));
        assert!(McpServer::parse("a", &deep).is_err());
    }

    #[test]
    fn registration_is_validated() {
        assert!(McpServer::parse("Files", r#"{"url":"https://a.example"}"#).is_err());
        assert!(McpServer::parse("a", r#"{"url":"http://a.example"}"#).is_err());
        assert!(McpServer::parse("a", r#"{"url":"http://127.0.0.1:9/x"}"#).is_ok());
        assert!(McpServer::parse("a", r#"{"url":"https://u:p@a.example"}"#).is_err());
        assert!(McpServer::parse("a", r#"{"url":"https://a.example","bogus":1}"#).is_err());
        assert!(McpServer::parse(
            "a",
            r#"{"url":"https://a.example","max_calls_per_minute":0}"#
        )
        .is_err());
        assert!(McpServer::parse("a", r#"{"url":"https://a.example","tools":[" "]}"#).is_err());
        assert_eq!(server().name, "files", "the name comes from the path");
    }

    #[test]
    fn only_listed_tools_and_relayed_methods_pass() {
        let s = server();
        let call = |v: Value| check(&s, &v);
        assert_eq!(
            call(
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{}}})
            ),
            Call::Relay {
                method: "tools/call".into(),
                tool: Some("read_file".into())
            }
        );
        assert!(matches!(
            call(
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_all"}})
            ),
            Call::Refuse(_)
        ));
        assert!(matches!(
            call(json!({"jsonrpc":"2.0","id":1,"method":"tools/call"})),
            Call::Refuse(_)
        ));
        assert!(matches!(
            call(json!({"jsonrpc":"2.0","id":1,"method":"sampling/createMessage"})),
            Call::Refuse(_)
        ));
        assert!(matches!(
            call(json!([{"jsonrpc":"2.0","method":"ping"}])),
            Call::Refuse(_)
        ));
        assert!(matches!(
            call(json!({"id":1,"method":"ping"})),
            Call::Refuse(_)
        ));
        assert!(matches!(
            call(json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})),
            Call::Relay { tool: None, .. }
        ));
    }

    #[test]
    fn rate_limits_count_per_session_and_per_agent_and_recover() {
        let limited = |per_session: &str, per_agent: &str, name: &str| {
            McpServer::parse(
                name,
                &format!(r#"{{"url":"https://mcp.example/rpc"{per_session}{per_agent}}}"#),
            )
            .unwrap()
        };
        let s = limited(r#","max_calls_per_minute":2"#, "", "rate-s");
        let (a, b, t0) = (Uuid::new_v4(), Uuid::new_v4(), Instant::now());
        assert_eq!(over_rate(a, "bot", &s, t0), None);
        assert_eq!(over_rate(a, "bot", &s, t0), None);
        assert_eq!(
            over_rate(a, "bot", &s, t0),
            Some("session"),
            "third in a minute"
        );
        assert_eq!(
            over_rate(b, "bot", &s, t0),
            None,
            "another session has its own"
        );
        let other = limited(r#","max_calls_per_minute":2"#, "", "rate-other");
        assert_eq!(over_rate(a, "bot", &other, t0), None, "another server too");
        assert_eq!(over_rate(a, "bot", &s, t0 + Duration::from_secs(61)), None);

        let both = limited(
            r#","max_calls_per_minute":2"#,
            r#","max_calls_per_minute_per_agent":3"#,
            "rate-both",
        );
        let (c, d, e) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        assert_eq!(over_rate(c, "bot", &both, t0), None);
        assert_eq!(over_rate(c, "bot", &both, t0), None);
        assert_eq!(over_rate(c, "bot", &both, t0), Some("session"));
        assert_eq!(
            over_rate(d, "bot", &both, t0),
            None,
            "the refusal was not counted"
        );
        assert_eq!(
            over_rate(d, "bot", &both, t0),
            Some("agent"),
            "new sessions do not reset it"
        );
        assert_eq!(over_rate(e, "bot", &both, t0), Some("agent"));
        assert_eq!(over_rate(e, "other-bot", &both, t0), None);
        assert_eq!(over_rate(a, "bot", &limited("", "", "rate-none"), t0), None);
    }

    #[test]
    fn reach_and_agent_limit_are_validated() {
        let parse = |extra: &str| {
            McpServer::parse(
                "x",
                &format!(r#"{{"url":"https://mcp.example/rpc",{extra}}}"#),
            )
        };
        let s = parse(r#""allowed_reach":["sealed","scoped"]"#).unwrap();
        assert_eq!(s.allowed_reach, [Reach::Sealed, Reach::Scoped]);
        assert!(parse(r#""allowed_reach":["everything"]"#).is_err());
        assert!(parse(r#""max_calls_per_minute_per_agent":0"#).is_err());
        assert!(parse(r#""max_calls_per_minute_per_agent":6001"#).is_err());
    }
}
