// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Who an agent is in the organisation, and who it may call.
//!
//! A manifest can name a `department`, a `role` and who the agent `reports_to`; `GET /v1/org` lays them out
//! (departments, a reporting line per agent, and the problems in it). Those three are records for people to read.
//!
//! `may_call` is the one that decides something. When it is set, the agent may start a task on another agent over
//! A2A only if that agent is listed. The check is made by the receiving side, from the caller's signed identity
//! token (`identity.rs`), and the egress broker attaches that token to the agent's calls to this runtime's own A2A
//! address whenever `may_call` is set, so an agent cannot leave it off. A call with no identity token is an
//! operator's or an outside client's and is not limited here: it has already passed the runtime's own auth.

use crate::{
    identity,
    model::{AgentManifest, AgentRecord},
    AppState,
};
use axum::{extract::State, Json};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub const MAX_MAY_CALL: usize = 64;
const MAX_LABEL: usize = 80;

fn plain_label(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= MAX_LABEL && !s.chars().any(char::is_control)
}

/// Deploy-time checks that do not need to know the agent's own name.
pub fn validate_shape(m: &AgentManifest) -> Result<(), String> {
    for (field, value) in [("department", &m.department), ("role", &m.role)] {
        if let Some(v) = value {
            if !plain_label(v) {
                return Err(format!(
                    "{field} must be 1 to {MAX_LABEL} characters of plain text"
                ));
            }
        }
    }
    if let Some(boss) = &m.reports_to {
        if !crate::agui::valid_agent_name(boss) {
            return Err("reports_to must be an agent name (lowercase letters, digits, '-')".into());
        }
    }
    if let Some(list) = &m.may_call {
        if list.len() > MAX_MAY_CALL {
            return Err(format!("may_call may list at most {MAX_MAY_CALL} agents"));
        }
        let mut seen = BTreeSet::new();
        for name in list {
            if !crate::agui::valid_agent_name(name) {
                return Err(format!(
                    "may_call entry {name:?} is not an agent name (lowercase letters, digits, '-')"
                ));
            }
            if !seen.insert(name) {
                return Err(format!("may_call lists {name:?} twice"));
            }
        }
    }
    Ok(())
}

/// Deploy-time checks that need the agent's own name.
pub fn validate_links(name: &str, m: &AgentManifest) -> Result<(), String> {
    if m.reports_to.as_deref() == Some(name) {
        return Err("an agent cannot report to itself".into());
    }
    if m.may_call
        .as_ref()
        .is_some_and(|l| l.iter().any(|n| n == name))
    {
        return Err("may_call must not list the agent itself".into());
    }
    Ok(())
}

/// May `caller` start a task on `target`? An agent with no `may_call` has no limit.
pub fn may_call(caller: &AgentRecord, target: &str) -> bool {
    caller
        .manifest
        .may_call
        .as_ref()
        .is_none_or(|list| list.iter().any(|n| n == target))
}

/// The host part of the runtime's own A2A address, lowercased: the audience of an identity token sent to it.
pub fn a2a_host(state: &AppState) -> Option<String> {
    let url = url::Url::parse(state.config.a2a_url.as_deref()?).ok()?;
    url.host_str().map(str::to_ascii_lowercase)
}

/// Decide whether a request to `target` over A2A may go ahead, given its identity header (if any).
pub async fn check_caller(
    state: &Arc<AppState>,
    identity_header: Option<&str>,
    target: &str,
) -> Result<(), String> {
    let Some(token) = identity_header else {
        return Ok(());
    };
    let (Some(seed), Some(audience)) = (state.config.recording_key, a2a_host(state)) else {
        return Err("the caller sent an identity, but agent identity is not enabled here".into());
    };
    let claimed = identity::claimed_agent(token).ok_or("the caller's identity is not valid")?;
    identity::verify(
        token,
        &identity::public_key(&seed, &claimed),
        &audience,
        chrono::Utc::now().timestamp(),
    )
    .map_err(|e| format!("the caller's identity is not valid: {e}"))?;
    let caller = state
        .store
        .get_agent(&claimed)
        .await
        .ok_or("the calling agent is not deployed")?;
    if may_call(&caller, target) {
        Ok(())
    } else {
        Err(format!("agent {claimed} may not call agent {target}"))
    }
}

/// The org view of a set of agents. `problems` lists what looks wrong: a reporting line to an agent that is not
/// deployed, a loop in the reporting lines, a `may_call` entry that is not deployed.
pub fn tree(agents: &[AgentRecord]) -> Value {
    let names: BTreeSet<&str> = agents.iter().map(|a| a.name.as_str()).collect();
    let boss_of: BTreeMap<&str, &str> = agents
        .iter()
        .filter_map(|a| Some((a.name.as_str(), a.manifest.reports_to.as_deref()?)))
        .collect();
    let mut problems = Vec::new();
    let mut departments: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut unassigned = Vec::new();
    let mut edges = Vec::new();
    for a in agents {
        let m = &a.manifest;
        let row = json!({
            "name": a.name, "version": a.version, "role": m.role,
            "reports_to": m.reports_to, "owner": m.owner,
            "may_call": m.may_call,
        });
        match &m.department {
            Some(d) => departments.entry(d.clone()).or_default().push(row),
            None => unassigned.push(row),
        }
        if let Some(boss) = &m.reports_to {
            if !names.contains(boss.as_str()) {
                problems.push(json!({"agent": a.name, "problem": format!("reports to {boss}, which is not deployed")}));
            } else {
                // A walk longer than the number of agents has gone round a loop.
                let (mut at, mut steps) = (a.name.as_str(), 0);
                while let Some(next) = boss_of.get(at) {
                    at = next;
                    steps += 1;
                    if at == a.name || steps > agents.len() {
                        break;
                    }
                }
                if at == a.name && steps > 0 {
                    problems.push(json!({"agent": a.name, "problem": "its reporting line loops back to itself"}));
                }
            }
        }
        for to in m.may_call.iter().flatten() {
            edges.push(json!({"from": a.name, "to": to}));
            if !names.contains(to.as_str()) {
                problems.push(json!({"agent": a.name, "problem": format!("may call {to}, which is not deployed")}));
            }
        }
    }
    json!({
        "departments": departments.into_iter()
            .map(|(name, agents)| json!({"name": name, "agents": agents}))
            .collect::<Vec<_>>(),
        "unassigned": unassigned,
        "edges": edges,
        "problems": problems,
    })
}

/// `GET /v1/org`: departments, reporting lines, allowed calls and what looks wrong in them.
pub(crate) async fn org(State(state): State<Arc<AppState>>) -> Json<Value> {
    Json(tree(&state.store.list_agents().await))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(name: &str, extra: Value) -> AgentRecord {
        let mut manifest = json!({"template": "t"});
        manifest
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        AgentRecord {
            name: name.into(),
            version: "v1".into(),
            digest_sha256: String::new(),
            manifest: serde_json::from_value(manifest).unwrap(),
            created_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn labels_and_names_are_checked_at_deploy() {
        let ok = agent(
            "a",
            json!({"department": "support", "role": "triage", "reports_to": "lead", "may_call": ["x", "y"]}),
        );
        assert!(validate_shape(&ok.manifest).is_ok());
        for (field, bad) in [
            ("department", json!("  ")),
            ("role", json!("x".repeat(81))),
            ("department", json!("a\nb")),
            ("reports_to", json!("Not A Name")),
            ("may_call", json!(["ok", "Bad Name"])),
            ("may_call", json!(["dup", "dup"])),
        ] {
            let m = agent("a", json!({ field: bad.clone() }));
            assert!(validate_shape(&m.manifest).is_err(), "{field} = {bad}");
        }
        let many: Vec<String> = (0..65).map(|i| format!("a{i}")).collect();
        assert!(validate_shape(&agent("a", json!({"may_call": many})).manifest).is_err());
        assert!(validate_links("a", &agent("a", json!({"reports_to": "a"})).manifest).is_err());
        assert!(validate_links("a", &agent("a", json!({"may_call": ["a"]})).manifest).is_err());
        assert!(validate_links("a", &ok.manifest).is_ok());
    }

    #[test]
    fn no_may_call_means_no_limit_and_an_empty_list_means_none() {
        let open = agent("a", json!({}));
        let closed = agent("b", json!({"may_call": []}));
        let some = agent("c", json!({"may_call": ["x"]}));
        assert!(may_call(&open, "anything"));
        assert!(!may_call(&closed, "x"));
        assert!(may_call(&some, "x") && !may_call(&some, "y"));
    }

    #[test]
    fn the_tree_groups_by_department_and_reports_what_is_wrong() {
        let agents = vec![
            agent(
                "lead",
                json!({"department": "support", "role": "lead", "may_call": ["worker", "ghost"]}),
            ),
            agent(
                "worker",
                json!({"department": "support", "reports_to": "lead"}),
            ),
            agent("loner", json!({"reports_to": "nobody"})),
            agent("p", json!({"reports_to": "q"})),
            agent("q", json!({"reports_to": "p"})),
        ];
        let t = tree(&agents);
        assert_eq!(t["departments"][0]["name"], "support");
        assert_eq!(t["departments"][0]["agents"].as_array().unwrap().len(), 2);
        assert_eq!(t["unassigned"].as_array().unwrap().len(), 3);
        assert_eq!(t["edges"].as_array().unwrap().len(), 2);
        let problems: Vec<String> = t["problems"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                format!(
                    "{}: {}",
                    p["agent"].as_str().unwrap(),
                    p["problem"].as_str().unwrap()
                )
            })
            .collect();
        assert!(
            problems.contains(&"loner: reports to nobody, which is not deployed".to_string()),
            "{problems:?}"
        );
        assert!(
            problems.contains(&"lead: may call ghost, which is not deployed".to_string()),
            "{problems:?}"
        );
        assert!(
            problems
                .iter()
                .any(|p| p.starts_with("p: its reporting line loops")),
            "{problems:?}"
        );
        assert!(
            problems
                .iter()
                .any(|p| p.starts_with("q: its reporting line loops")),
            "{problems:?}"
        );
        assert!(
            !problems.iter().any(|p| p.starts_with("worker")),
            "{problems:?}"
        );
    }
}
