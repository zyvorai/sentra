// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Tool calls of a coding-agent CLI, reported by hooks inside the guest (`tool_hooks` in the manifest).
//! (docs/merion/design/cli-tool-hooks.md)
//!
//! `guest/tool-hook.mjs` asks `POST /v1/tool-gate` before each tool runs. The host records the call, judges it with the
//! same rules and conditions as the MCP gateway, holds it for a person when a rule asks (see `tool_approval`), and
//! answers allow or deny. **This is not a security boundary.** The hook and the CLI run in the guest: what is reported
//! here is the guest's word, and a guest that does not cooperate is not stopped by it. Egress rules and changeset review
//! remain the boundary.

use crate::{
    audit::AuditPhase,
    mcp_gateway::{judge_rules, RuleAction, ToolRule, Verdict},
    model::{AgentManifest, AgentRuntimeKind, SessionRecord},
    tool_conditions::{call_key, Facts, MAX_CONDITIONS},
    AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use std::sync::Arc;

/// The "server" CLI tool calls are counted under, so history conditions can name them.
const CLI: &str = "cli";
const MAX_RULES: usize = 64;
const MAX_TOOL_NAME: usize = 256;
const MAX_SUMMARY_CHARS: usize = 500;
/// A file write carries the whole file.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

pub const HOOK_SCRIPT: &str = include_str!("../guest/tool-hook.mjs");
pub const GUEST_HOOK: &str = "/opt/zyvor/tool-hook.mjs";
pub const GUEST_CONFIG: &str = "/opt/zyvor/tool-hook.json";
/// Written by the start hook; the harness stops a run that reaches the model's reply without it.
pub const GUEST_MARKER: &str = "/tmp/zyvor-tool-hooks.active";
/// A drop-in, so a template's own managed settings are left as they are.
pub const GUEST_SETTINGS_DIR: &str = "/etc/claude-code/managed-settings.d";
pub const GUEST_SETTINGS: &str = "/etc/claude-code/managed-settings.d/50-sentra-tool-hooks.json";

/// `tool_hooks` in the agent manifest. Present, with or without rules, turns the hooks on.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ToolHooks {
    /// `deny` and `require_approval` rules over the CLI's tool names (`Bash`, `Write`, `mcp__*`); conditions look at
    /// the tool's input. A call no rule matches is allowed and recorded.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<ToolRule>,
}

/// Deploy-time checks.
pub fn validate(manifest: &AgentManifest) -> Result<(), String> {
    let Some(hooks) = &manifest.tool_hooks else {
        return Ok(());
    };
    // Accepting it for a CLI that runs no hooks would look like a control and be none.
    if manifest.runtime != AgentRuntimeKind::Claude {
        return Err("tool_hooks is only supported for the claude runtime".into());
    }
    if hooks.rules.len() > MAX_RULES {
        return Err(format!("tool_hooks.rules: at most {MAX_RULES}"));
    }
    for (index, rule) in hooks.rules.iter().enumerate() {
        let n = index + 1;
        if rule.tool.trim().is_empty() {
            return Err(format!("tool_hooks rule {n}: empty tool"));
        }
        if rule.action == RuleAction::RequireJustification {
            return Err(format!(
                "tool_hooks rule {n}: a CLI tool call carries no justification; use deny or require_approval"
            ));
        }
        if rule.when.len() > MAX_CONDITIONS {
            return Err(format!(
                "tool_hooks rule {n}: at most {MAX_CONDITIONS} conditions"
            ));
        }
        for condition in &rule.when {
            condition
                .validate()
                .map_err(|e| format!("tool_hooks rule {n}: {e}"))?;
        }
    }
    Ok(())
}

/// The managed settings that register the hooks.
pub fn managed_settings() -> String {
    let hook = |phase: &str, timeout: u32| json!({"type": "command", "command": format!("node {GUEST_HOOK} {phase} {GUEST_CONFIG}"), "timeout": timeout});
    let mut pre = hook("pre", 360);
    // Newer CLIs also block when the hook itself fails or times out.
    pre["onFailure"] = json!("block");
    json!({"hooks": {
        "SessionStart": [{"hooks": [hook("start", 30)]}],
        "PreToolUse": [{"matcher": "*", "hooks": [pre]}],
        "PostToolUse": [{"matcher": "*", "hooks": [hook("post", 30)]}],
    }})
    .to_string()
}

/// What the hook script reads in the guest.
pub fn guest_config(broker: &str, session: &SessionRecord) -> String {
    json!({
        "broker": broker,
        "session_id": session.id,
        "capability": session.capability_token,
        "marker": GUEST_MARKER,
    })
    .to_string()
}

#[derive(Debug, Deserialize)]
pub struct GateRequest {
    event: String,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    tool_use_id: Option<String>,
    #[serde(default)]
    input: Option<Value>,
}

/// `POST /v1/tool-gate` on the broker router.
pub async fn gate(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    crate::egress::MaybePeer(peer): crate::egress::MaybePeer,
    Json(request): Json<GateRequest>,
) -> Response {
    match handle(&state, &headers, peer, request).await {
        Ok(answer) => Json(answer).into_response(),
        Err((status, message)) => (status, Json(json!({ "error": message }))).into_response(),
    }
}

async fn handle(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<std::net::SocketAddr>,
    request: GateRequest,
) -> Result<Value, (StatusCode, String)> {
    let session = crate::egress::authenticate_session(state, headers).await?;
    crate::egress::require_session_source(state, &session, peer).await?;
    let agent = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
        .map_err(|_| {
            (
                StatusCode::FORBIDDEN,
                "the agent version could not be read".to_string(),
            )
        })?;
    let Some(hooks) = agent.manifest.tool_hooks.as_ref() else {
        return Err((
            StatusCode::NOT_FOUND,
            "tool hooks are not on for this agent".into(),
        ));
    };
    if request.event == "started" {
        event(state, &session, json!({"phase": "started"})).await;
        return Ok(json!({"decision": "allow"}));
    }
    let tool = request
        .tool
        .filter(|t| !t.is_empty() && t.len() <= MAX_TOOL_NAME && !t.chars().any(char::is_control))
        .ok_or((StatusCode::BAD_REQUEST, "a tool name is needed".to_string()))?;
    let call_id = request.tool_use_id.filter(|id| id.len() <= MAX_TOOL_NAME);
    match request.event.as_str() {
        "post" => {
            event(
                state,
                &session,
                json!({"phase": "finished", "tool": tool, "tool_use_id": call_id}),
            )
            .await;
            Ok(json!({"decision": "allow"}))
        }
        "pre" => {
            let input = request.input.unwrap_or_else(|| json!({}));
            let outcome = if session.agent_paused_reason.is_some()
                || state.store.halt.blocked(&session.agent).await.is_some()
            {
                Err("the agent is paused or halted".to_string())
            } else {
                decide(state, &session, hooks, &tool, &input).await
            };
            let (decision, reason, approved_by_person) = match outcome {
                Ok(approved) => ("allow", None, approved),
                Err(reason) => ("deny", Some(reason), false),
            };
            let digest = hex::encode(sha2::Sha256::digest(input.to_string().as_bytes()));
            let phase = match (decision, approved_by_person) {
                ("deny", _) => AuditPhase::Denied,
                (_, true) => AuditPhase::Approved,
                _ => AuditPhase::Planned,
            };
            if let Err(error) = state
                .store
                .audit
                .append(
                    Some(session.id),
                    phase,
                    "tool.gate",
                    Some(tool.clone()),
                    json!({"tool": tool, "decision": decision, "reason": reason,
                           "input_sha256": digest, "reported_by": "guest_hook"}),
                )
                .await
            {
                tracing::error!(%error, "failed to write tool audit entry");
            }
            event(
                state,
                &session,
                json!({"phase": "requested", "tool": tool, "tool_use_id": call_id,
                       "summary": summary(&input), "decision": decision, "reason": reason,
                       "approved_by_person": approved_by_person}),
            )
            .await;
            Ok(json!({"decision": decision, "reason": reason}))
        }
        _ => Err((StatusCode::BAD_REQUEST, "unknown event".into())),
    }
}

/// `Ok(true)` when a person approved the call, `Ok(false)` when no rule needed one, `Err` with why it is refused.
async fn decide(
    state: &AppState,
    session: &SessionRecord,
    hooks: &ToolHooks,
    tool: &str,
    input: &Value,
) -> Result<bool, String> {
    let mut approved = false;
    loop {
        // Judged and recorded in one step, so parallel calls cannot both slip under a history rule.
        let mut verdict = Verdict::Allow;
        let current = state
            .store
            .update_session(session.id, |s| {
                let facts = Facts {
                    tainted: !s.tainted_by.is_empty(),
                    calls: s.mcp_calls.clone(),
                };
                verdict = judge_rules(&hooks.rules, tool, Some(input), None, &facts);
                let admitted = verdict == Verdict::Allow
                    || (approved && matches!(verdict, Verdict::NeedsApproval(_)));
                if admitted && !s.status.is_terminal() {
                    let n = s.mcp_calls.entry(call_key(CLI, tool)).or_insert(0);
                    *n = n.saturating_add(1);
                }
            })
            .await
            .map_err(|_| "the call could not be recorded".to_string())?;
        if current.status.is_terminal() {
            return Err("the session has ended".into());
        }
        match verdict {
            Verdict::Allow => return Ok(approved),
            Verdict::NeedsApproval(_) if approved => return Ok(true),
            Verdict::Deny(reason) | Verdict::NeedsJustification(reason) => return Err(reason),
            Verdict::Justified(_) => return Err("justification rules do not apply here".into()),
            Verdict::NeedsApproval(_) => {
                let ask = ask(tool, input)?;
                crate::tool_approval::hold(state, &current, ask)
                    .await
                    .map_err(|(_, why)| why)?;
                approved = true;
            }
        }
    }
}

fn ask(tool: &str, input: &Value) -> Result<crate::tool_approval::ToolAsk, String> {
    let raw = input.to_string();
    let preview =
        crate::preview::tool_call("coding CLI (reported by the guest)", tool, input, None)
            .map_err(|e| e.to_string())?;
    Ok(crate::tool_approval::ToolAsk {
        subject: call_key(CLI, tool),
        planned: json!({"server": CLI, "tool": tool, "reported_by": "guest_hook",
                        "arguments_bytes": raw.len(),
                        "arguments_sha256": hex::encode(sha2::Sha256::digest(raw.as_bytes()))}),
        prompt: format!("Coding agent wants to run its {tool} tool (reported by the guest)"),
        preview,
    })
}

/// One line for the timeline: the command, path or address a tool was given. Left out if it looks like a secret.
fn summary(input: &Value) -> Option<String> {
    let text = ["command", "file_path", "path", "url", "pattern", "query"]
        .iter()
        .find_map(|k| input.get(k).and_then(Value::as_str))?;
    if !crate::l7::scan(text).is_empty() {
        return Some("(withheld: looks like it carries a secret)".into());
    }
    let mut out: String = text
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(MAX_SUMMARY_CHARS)
        .collect();
    if text.chars().count() > MAX_SUMMARY_CHARS {
        out.push('…');
    }
    Some(out)
}

/// A `host.*` event, so the sandbox cannot write one itself. Its content is still what the guest reported.
async fn event(state: &AppState, session: &SessionRecord, mut data: Value) {
    data["reported_by"] = json!("guest_hook");
    // The summary is the guest's own text, so it is screened like any other session event.
    let screened = match crate::data_policy::load(state).await {
        Ok(policy) => crate::data_policy::screen_event(
            state,
            policy.as_ref(),
            session,
            "host.cli_tool",
            &mut data,
        )
        .await
        .is_ok(),
        Err(_) => false,
    };
    if !screened {
        data["summary"] = Value::Null;
    }
    if let Err(error) = state
        .store
        .append_event(session.id, "host.cli_tool", data)
        .await
    {
        tracing::warn!(%error, "could not record a CLI tool event");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::egress::ask_tests::manifest;

    fn hooked(runtime: AgentRuntimeKind, rules: Value) -> AgentManifest {
        let mut m = manifest(crate::model::EgressMode::Deny, None);
        m.runtime = runtime;
        m.tool_hooks = Some(serde_json::from_value(json!({ "rules": rules })).unwrap());
        m
    }

    #[tokio::test]
    async fn a_protected_summary_is_not_stored() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("data.json");
        std::fs::write(
            &file,
            r#"{"rules":[],"content":[{"id":"mark","label":"confidential","markers":["nightjar"]}]}"#,
        )
        .unwrap();
        let path = file.clone();
        let (state, session) =
            crate::egress::ask_tests::state_and_session_cfg(|c| c.data_policy_file = Some(path))
                .await;
        event(&state, &session, json!({"summary": "cat nightjar.txt"})).await;
        std::fs::write(&file, "{").unwrap();
        event(&state, &session, json!({"summary": "ls"})).await;
        let stored = state.store.events_after(session.id, 0).await.unwrap();
        assert_eq!(stored[0].data["summary"], crate::data_policy::WITHHELD);
        assert_eq!(stored[1].data["summary"], Value::Null);
    }

    #[test]
    fn only_claude_and_only_rules_that_can_be_enforced() {
        let claude = AgentRuntimeKind::Claude;
        assert!(validate(&hooked(claude, json!([]))).is_ok());
        assert!(validate(&hooked(
            claude,
            json!([{"tool":"Bash","action":"require_approval"}])
        ))
        .is_ok());
        for runtime in [AgentRuntimeKind::Codex, AgentRuntimeKind::Node] {
            assert!(validate(&hooked(runtime, json!([]))).is_err());
        }
        for bad in [
            json!([{"tool":"Bash","action":"require_justification"}]),
            json!([{"tool":" ","action":"deny"}]),
            json!([{"tool":"Bash","action":"deny","when":[{"arg":"command","op":"exists"}]}]),
        ] {
            assert!(validate(&hooked(claude, bad.clone())).is_err(), "{bad}");
        }
        let mut off = manifest(crate::model::EgressMode::Deny, None);
        off.runtime = AgentRuntimeKind::Codex;
        assert!(validate(&off).is_ok());
        assert!(serde_json::to_value(&off)
            .unwrap()
            .get("tool_hooks")
            .is_none());
    }

    #[test]
    fn the_managed_settings_register_a_blocking_hook_for_every_tool() {
        let v: Value = serde_json::from_str(&managed_settings()).unwrap();
        let pre = &v["hooks"]["PreToolUse"][0];
        assert_eq!(pre["matcher"], "*");
        assert_eq!(pre["hooks"][0]["onFailure"], "block");
        assert_eq!(pre["hooks"][0]["timeout"], 360);
        assert!(v["hooks"]["SessionStart"].is_array() && v["hooks"]["PostToolUse"].is_array());
    }

    #[test]
    fn a_summary_never_carries_a_secret() {
        assert_eq!(summary(&json!({"command":"ls -l"})), Some("ls -l".into()));
        let s = summary(&json!({"command":"export K=AKIAIOSFODNN7EXAMPLE"})).unwrap();
        assert!(!s.contains("AKIA"), "{s}");
        assert_eq!(summary(&json!({"content":"x"})), None);
    }
}
