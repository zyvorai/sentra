// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Controls map: which of Sentra's controls each deployed agent has switched on, and which published risk each
//! control speaks to (OWASP Top 10 for Agentic Applications 2026, EU AI Act articles, NIST AI RMF functions).
//!
//! This is Sentra's own reading, written down so an auditor can follow it. It is not a certification and not legal
//! advice, and a control being on does not mean a risk is closed: the report says so in `disclaimer`. Status comes
//! only from the deployed manifest and the runtime's own state, never from a guess about what an agent does.

use crate::{
    app::{ApiError, ApiResult},
    audit::ChainStatus,
    model::{AgentManifest, Confidential, Confinement, EgressMode, InnerContainer},
    AppState,
};
use axum::{extract::State, Json};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub const FORMAT: &str = "sentra.controls/1";

pub const DISCLAIMER: &str = "Sentra's own mapping of controls to published risks. It is not a certification or legal advice, \
and a control being on does not mean the risk is closed. Status is read from each agent's deployed manifest.";

/// A published framework a control can be mapped to.
pub struct Framework {
    pub id: &'static str,
    pub name: &'static str,
    /// Where the reference list comes from.
    pub source: &'static str,
}

pub const FRAMEWORKS: &[Framework] = &[
    Framework {
        id: "owasp-agentic-2026",
        name: "OWASP Top 10 for Agentic Applications 2026",
        source: "https://genai.owasp.org/top-10-for-agentic-applications-2026/",
    },
    Framework {
        id: "eu-ai-act",
        name: "EU AI Act (Regulation 2024/1689)",
        source: "https://eur-lex.europa.eu/eli/reg/2024/1689/oj",
    },
    Framework {
        id: "nist-ai-rmf",
        name: "NIST AI Risk Management Framework 1.0",
        source: "https://www.nist.gov/itl/ai-risk-management-framework",
    },
];

/// Reference ids and titles per framework, so a mapping can only name something that exists.
pub const REFERENCES: &[(&str, &str, &str)] = &[
    ("owasp-agentic-2026", "ASI01", "Agent Goal Hijack"),
    (
        "owasp-agentic-2026",
        "ASI02",
        "Tool Misuse and Exploitation",
    ),
    (
        "owasp-agentic-2026",
        "ASI03",
        "Identity and Privilege Abuse",
    ),
    (
        "owasp-agentic-2026",
        "ASI04",
        "Agentic Supply Chain Vulnerabilities",
    ),
    (
        "owasp-agentic-2026",
        "ASI05",
        "Unexpected Code Execution (RCE)",
    ),
    ("owasp-agentic-2026", "ASI06", "Memory & Context Poisoning"),
    (
        "owasp-agentic-2026",
        "ASI07",
        "Insecure Inter-Agent Communication",
    ),
    ("owasp-agentic-2026", "ASI08", "Cascading Failures"),
    (
        "owasp-agentic-2026",
        "ASI09",
        "Human-Agent Trust Exploitation",
    ),
    ("owasp-agentic-2026", "ASI10", "Rogue Agents"),
    ("eu-ai-act", "Art. 9", "Risk management system"),
    ("eu-ai-act", "Art. 12", "Record-keeping"),
    ("eu-ai-act", "Art. 14", "Human oversight"),
    (
        "eu-ai-act",
        "Art. 15",
        "Accuracy, robustness and cybersecurity",
    ),
    ("nist-ai-rmf", "GOVERN", "Govern"),
    ("nist-ai-rmf", "MAP", "Map"),
    ("nist-ai-rmf", "MEASURE", "Measure"),
    ("nist-ai-rmf", "MANAGE", "Manage"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// On for this agent.
    Enforced,
    /// On, with a gap the detail names.
    Partial,
    /// Available but not switched on for this agent.
    Off,
    /// The agent does not use the thing this control guards (no credentials, no skills).
    NotApplicable,
}

pub struct Control {
    pub id: &'static str,
    pub title: &'static str,
    pub summary: &'static str,
    /// `(framework id, reference id)`; both must appear in [`REFERENCES`].
    pub maps: &'static [(&'static str, &'static str)],
    assess: fn(&AgentManifest) -> (Status, String),
}

fn count(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

fn on_or_off(on: bool, detail_on: &str, detail_off: &str) -> (Status, String) {
    if on {
        (Status::Enforced, detail_on.into())
    } else {
        (Status::Off, detail_off.into())
    }
}

pub const CONTROLS: &[Control] = &[
    Control {
        id: "egress-allowlist",
        title: "Outbound requests only to named hosts",
        summary: "Every request leaves through the egress broker. A host outside the allowlist is refused, or held for a person under `ask`.",
        maps: &[
            ("owasp-agentic-2026", "ASI02"),
            ("owasp-agentic-2026", "ASI01"),
            ("eu-ai-act", "Art. 15"),
            ("nist-ai-rmf", "MANAGE"),
        ],
        assess: |m| {
            let hosts = count(m.egress_allow_hosts.len(), "allowed host");
            let mode = match m.egress_mode {
                EgressMode::Deny => "others refused",
                EgressMode::Ask => "others held for a person",
                EgressMode::Sentinel => "others screened by a reviewer model",
            };
            if m.allow_private_networks {
                (
                    Status::Partial,
                    format!("{hosts}, {mode}; private and loopback networks are reachable"),
                )
            } else {
                (Status::Enforced, format!("{hosts}, {mode}"))
            }
        },
    },
    Control {
        id: "request-rules",
        title: "Per-host limits on methods, paths and body size",
        summary: "A host with a rule accepts only the listed methods and path prefixes, up to a body size.",
        maps: &[("owasp-agentic-2026", "ASI02"), ("nist-ai-rmf", "MANAGE")],
        assess: |m| {
            on_or_off(
                !m.egress_rules.is_empty(),
                &count(m.egress_rules.len(), "host rule"),
                "no per-host rules: allowed hosts are unrestricted",
            )
        },
    },
    Control {
        id: "human-approval",
        title: "A person decides what the agent may not do alone",
        summary: "Requests outside policy, tainted writes and changesets wait for an approval that is journaled with who decided and when.",
        maps: &[
            ("eu-ai-act", "Art. 14"),
            ("owasp-agentic-2026", "ASI09"),
            ("nist-ai-rmf", "GOVERN"),
        ],
        assess: |m| match m.egress_mode {
            EgressMode::Ask => (Status::Enforced, "unlisted hosts wait for a person".into()),
            EgressMode::Sentinel => (
                Status::Enforced,
                "unlisted hosts are screened, then wait for a person".into(),
            ),
            EgressMode::Deny => (
                Status::Partial,
                "unlisted hosts are refused outright; approvals still apply to tainted writes and changesets".into(),
            ),
        },
    },
    Control {
        id: "secret-scan",
        title: "Secret-shaped strings are held before they leave",
        summary: "A request carrying a key, token or private key is held for a person's decision.",
        maps: &[
            ("owasp-agentic-2026", "ASI03"),
            ("owasp-agentic-2026", "ASI02"),
            ("eu-ai-act", "Art. 15"),
        ],
        assess: |m| on_or_off(m.dlp, "on", "off: a secret in a request is not held"),
    },
    Control {
        id: "taint",
        title: "Untrusted reads restrict later writes",
        summary: "After reading from a host that is not trusted, brokered writes need approval until an operator clears the session.",
        maps: &[
            ("owasp-agentic-2026", "ASI01"),
            ("owasp-agentic-2026", "ASI06"),
            ("nist-ai-rmf", "MANAGE"),
        ],
        assess: |m| match &m.taint {
            Some(t) => (
                Status::Enforced,
                count(t.trusted_hosts.len(), "trusted host"),
            ),
            None => (Status::Off, "off: reading hostile content does not restrict writes".into()),
        },
    },
    Control {
        id: "response-guardrails",
        title: "Responses are checked for injection and personal data",
        summary: "A brokered response is flagged or blocked for injection phrases, and personal data is flagged or redacted. A heuristic, not a guarantee.",
        maps: &[
            ("owasp-agentic-2026", "ASI01"),
            ("owasp-agentic-2026", "ASI06"),
            ("eu-ai-act", "Art. 15"),
        ],
        assess: |m| match &m.guardrails {
            Some(g) if !g.responses_off() => (Status::Enforced, "on".into()),
            _ => (Status::Off, "off".into()),
        },
    },
    Control {
        id: "run-limits",
        title: "Caps on writes, calls, repeats, lifetime and concurrency",
        summary: "A session stops or pauses at its write, call or repeat cap; a run has a lifetime; an agent has a concurrency cap.",
        maps: &[
            ("owasp-agentic-2026", "ASI08"),
            ("owasp-agentic-2026", "ASI10"),
            ("eu-ai-act", "Art. 9"),
            ("nist-ai-rmf", "MANAGE"),
        ],
        assess: |m| {
            let mut set = Vec::new();
            if let Some(s) = &m.sequence {
                if s.max_writes.is_some() {
                    set.push("writes");
                }
                if s.max_tool_calls.is_some() {
                    set.push("tool calls");
                }
                if s.max_repeats.is_some() {
                    set.push("repeats");
                }
            }
            if m.ttl_seconds.is_some() {
                set.push("lifetime");
            }
            if m.max_concurrent_sessions.is_some() {
                set.push("concurrency");
            }
            match set.len() {
                0 => (Status::Off, "no caps set".into()),
                n if n >= 3 => (Status::Enforced, format!("caps on {}", set.join(", "))),
                _ => (Status::Partial, format!("caps on {} only", set.join(", "))),
            }
        },
    },
    Control {
        id: "credential-broker",
        title: "Credentials stay outside the sandbox",
        summary: "The broker adds a credential to an allowed request. The agent never holds the secret.",
        maps: &[("owasp-agentic-2026", "ASI03"), ("eu-ai-act", "Art. 15")],
        assess: |m| {
            if m.credentials.is_empty() {
                (Status::NotApplicable, "the agent uses no credentials".into())
            } else {
                (Status::Enforced, count(m.credentials.len(), "credential"))
            }
        },
    },
    Control {
        id: "sandbox-confinement",
        title: "Isolated sandbox, confined to the broker",
        summary: "Each run has its own FluxVM sandbox. `strict` confinement drops all traffic except to the broker; `strict` inner container runs the worker unprivileged.",
        maps: &[
            ("owasp-agentic-2026", "ASI05"),
            ("eu-ai-act", "Art. 15"),
            ("nist-ai-rmf", "MANAGE"),
        ],
        assess: |m| {
            let confined = m.confinement == Confinement::Strict;
            let inner = m.inner_container == InnerContainer::Strict;
            let hardware = m.confidential != Confidential::Off;
            let mut on = vec!["sandbox"];
            if confined {
                on.push("strict confinement");
            }
            if inner {
                on.push("unprivileged worker");
            }
            if hardware {
                on.push("encrypted VM");
            }
            let status = if confined && inner {
                Status::Enforced
            } else {
                Status::Partial
            };
            (status, on.join(", "))
        },
    },
    Control {
        id: "pinned-skills",
        title: "Skills are pinned at deploy",
        summary: "Each skill is an exact `name@version`, so a later change to a skill does not reach a deployed agent.",
        maps: &[("owasp-agentic-2026", "ASI04"), ("nist-ai-rmf", "MAP")],
        assess: |m| {
            let n = m.skills.len();
            if n == 0 {
                (Status::NotApplicable, "the agent mounts no skills".into())
            } else if m.skills.iter().all(|s| s.contains('@')) {
                (Status::Enforced, count(n, "pinned skill"))
            } else {
                (Status::Partial, format!("{} not pinned to a version", count(n, "skill")))
            }
        },
    },
    Control {
        id: "agent-identity",
        title: "Calls carry the agent's signed identity",
        summary: "Hosts named in `identity_hosts` receive a short-lived signed token naming the calling agent.",
        maps: &[
            ("owasp-agentic-2026", "ASI03"),
            ("owasp-agentic-2026", "ASI07"),
        ],
        assess: |m| {
            on_or_off(
                !m.identity_hosts.is_empty(),
                &count(m.identity_hosts.len(), "host"),
                "no host receives the agent's identity",
            )
        },
    },
    Control {
        id: "agent-calls",
        title: "Which agents it may call is listed",
        summary: "`may_call` limits agent-to-agent calls, checked on the receiving side from the caller's signed identity.",
        maps: &[("owasp-agentic-2026", "ASI07"), ("owasp-agentic-2026", "ASI08")],
        assess: |m| match &m.may_call {
            Some(list) => (Status::Enforced, count(list.len(), "agent")),
            None => (Status::Off, "no limit on which agents it may call".into()),
        },
    },
    Control {
        id: "named-owner",
        title: "A named person or team answers for the agent",
        summary: "The owner is shown in the registry and written to the audit log when a session starts.",
        maps: &[
            ("eu-ai-act", "Art. 14"),
            ("nist-ai-rmf", "GOVERN"),
            ("owasp-agentic-2026", "ASI10"),
        ],
        assess: |m| match m.owner.as_deref().map(str::trim) {
            Some(o) if !o.is_empty() => (Status::Enforced, "set".into()),
            _ => (Status::Off, "no owner".into()),
        },
    },
    Control {
        id: "memory-consent",
        title: "Memory changes are the person's decision",
        summary: "An agent may only propose memory entries; the person it runs for accepts or rejects each, and can undo.",
        maps: &[("owasp-agentic-2026", "ASI06"), ("eu-ai-act", "Art. 14")],
        assess: |m| {
            if m.memory {
                (Status::Enforced, "proposals need the person's yes".into())
            } else {
                (Status::NotApplicable, "the agent does not use memory".into())
            }
        },
    },
];

/// Controls that belong to the runtime, not to one agent. They are reported once.
/// `(framework id, reference id)` pairs a control maps to.
type Maps = &'static [(&'static str, &'static str)];

pub const RUNTIME_CONTROLS: &[(&str, &str, Maps)] = &[
    (
        "emergency-stop",
        "Emergency stop and per-agent pause",
        &[
            ("owasp-agentic-2026", "ASI10"),
            ("eu-ai-act", "Art. 14"),
            ("nist-ai-rmf", "MANAGE"),
        ],
    ),
    (
        "tamper-evident-audit",
        "Hash-chained audit journal",
        &[
            ("eu-ai-act", "Art. 12"),
            ("nist-ai-rmf", "MEASURE"),
            ("owasp-agentic-2026", "ASI10"),
        ],
    ),
];

fn maps_json(maps: &[(&str, &str)]) -> Vec<Value> {
    maps.iter()
        .map(|(framework, id)| {
            let title = REFERENCES
                .iter()
                .find(|(f, r, _)| f == framework && r == id)
                .map(|(_, _, t)| *t);
            json!({ "framework": framework, "ref": id, "title": title })
        })
        .collect()
}

/// One agent's status for every control, and the tally.
pub fn assess_agent(manifest: &AgentManifest) -> (Value, Value) {
    let mut tally = std::collections::BTreeMap::<&'static str, u32>::new();
    let mut controls = serde_json::Map::new();
    for c in CONTROLS {
        let (status, detail) = (c.assess)(manifest);
        let key = match status {
            Status::Enforced => "enforced",
            Status::Partial => "partial",
            Status::Off => "off",
            Status::NotApplicable => "not_applicable",
        };
        *tally.entry(key).or_default() += 1;
        controls.insert(c.id.into(), json!({ "status": status, "detail": detail }));
    }
    (Value::Object(controls), json!(tally))
}

/// The whole report. `agents` are the live deployments.
pub fn report(
    agents: &[(String, String, AgentManifest)],
    chain: &ChainStatus,
    halted: bool,
) -> Value {
    let agent_rows: Vec<Value> = agents
        .iter()
        .map(|(name, version, manifest)| {
            let (controls, tally) = assess_agent(manifest);
            json!({
                "name": name, "version": version, "owner": manifest.owner,
                "controls": controls, "tally": tally,
            })
        })
        .collect();
    json!({
        "format": FORMAT,
        "disclaimer": DISCLAIMER,
        "frameworks": FRAMEWORKS.iter().map(|f| json!({
            "id": f.id, "name": f.name, "source": f.source,
        })).collect::<Vec<_>>(),
        "controls": CONTROLS.iter().map(|c| json!({
            "id": c.id, "title": c.title, "summary": c.summary, "maps": maps_json(c.maps),
        })).collect::<Vec<_>>(),
        "runtime": [
            {
                "id": RUNTIME_CONTROLS[0].0, "title": RUNTIME_CONTROLS[0].1,
                "maps": maps_json(RUNTIME_CONTROLS[0].2),
                "status": Status::Enforced,
                "detail": if halted { "an emergency stop is active now" } else { "available; no stop is active" },
            },
            {
                "id": RUNTIME_CONTROLS[1].0, "title": RUNTIME_CONTROLS[1].1,
                "maps": maps_json(RUNTIME_CONTROLS[1].2),
                "status": if chain.chain_ok { Status::Enforced } else { Status::Off },
                "detail": if chain.chain_ok {
                    format!("{} entries, chain verified", chain.entries)
                } else {
                    format!("chain broken at entry {}", chain.broken_at.map_or_else(|| "?".into(), |s| s.to_string()))
                },
            },
        ],
        "agents": agent_rows,
    })
}

/// Collects what the report needs from the running state.
pub(crate) async fn build_report(state: &AppState) -> Result<Value, ApiError> {
    let agents: Vec<_> = state
        .store
        .list_agents()
        .await
        .into_iter()
        .map(|a| (a.name, a.version, a.manifest))
        .collect();
    let chain = state
        .store
        .audit
        .verify()
        .await
        .map_err(ApiError::internal)?;
    let halt = state.store.halt.snapshot().await;
    let halted = halt.all.is_some() || !halt.agents.is_empty();
    Ok(report(&agents, &chain, halted))
}

/// `GET /v1/controls` (operator): the controls, the published risks they map to, and each deployed agent's status.
pub(crate) async fn get_controls(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    Ok(Json(build_report(&state).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(extra: Value) -> AgentManifest {
        let mut base = json!({ "template": "node22-agent" });
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(base).expect("manifest")
    }

    #[test]
    fn every_mapping_names_a_real_framework_and_reference() {
        let mut ids = std::collections::BTreeSet::new();
        let all = CONTROLS
            .iter()
            .map(|c| (c.id, c.maps))
            .chain(RUNTIME_CONTROLS.iter().map(|(id, _, maps)| (*id, *maps)));
        for (id, maps) in all {
            assert!(ids.insert(id), "duplicate control id {id}");
            assert!(!maps.is_empty(), "{id} maps to nothing");
            for (framework, reference) in maps {
                assert!(
                    FRAMEWORKS.iter().any(|f| f.id == *framework),
                    "{id}: unknown framework {framework}"
                );
                assert!(
                    REFERENCES
                        .iter()
                        .any(|(f, r, _)| f == framework && r == reference),
                    "{id}: unknown reference {framework} {reference}"
                );
            }
        }
    }

    #[test]
    fn a_bare_agent_has_the_basics_and_not_the_options() {
        let (controls, tally) = assess_agent(&manifest(json!({})));
        assert_eq!(controls["egress-allowlist"]["status"], "enforced");
        assert_eq!(controls["secret-scan"]["status"], "off");
        assert_eq!(controls["taint"]["status"], "off");
        assert_eq!(controls["credential-broker"]["status"], "not_applicable");
        assert_eq!(controls["human-approval"]["status"], "partial");
        let total: u64 = tally
            .as_object()
            .unwrap()
            .values()
            .map(|v| v.as_u64().unwrap())
            .sum();
        assert_eq!(total as usize, CONTROLS.len());
    }

    #[test]
    fn a_hardened_agent_enforces_more() {
        let hardened = manifest(json!({
            "egress_allow_hosts": ["api.example.com"],
            "egress_mode": "ask",
            "dlp": true,
            "taint": { "trusted_hosts": ["api.example.com"] },
            "sequence": { "max_writes": 5, "max_tool_calls": 50, "max_repeats": 4 },
            "confinement": "strict",
            "inner_container": "strict",
            "owner": "platform-team",
            "identity_hosts": ["api.example.com"],
            "may_call": [],
        }));
        let (controls, _) = assess_agent(&hardened);
        for id in [
            "human-approval",
            "secret-scan",
            "taint",
            "run-limits",
            "sandbox-confinement",
            "named-owner",
            "agent-identity",
            "agent-calls",
        ] {
            assert_eq!(controls[id]["status"], "enforced", "{id}");
        }
    }

    #[test]
    fn private_networks_and_unpinned_skills_are_partial() {
        let (controls, _) = assess_agent(&manifest(json!({
            "allow_private_networks": true,
            "skills": ["notes", "pdf@1.2.0"],
        })));
        assert_eq!(controls["egress-allowlist"]["status"], "partial");
        assert_eq!(controls["pinned-skills"]["status"], "partial");
    }

    #[test]
    fn the_report_flags_a_broken_chain_and_an_active_stop() {
        let chain = ChainStatus {
            entries: 10,
            chain_ok: false,
            broken_at: Some(4),
        };
        let r = report(&[], &chain, true);
        assert_eq!(r["runtime"][1]["status"], "off");
        assert!(r["runtime"][1]["detail"].as_str().unwrap().contains("4"));
        assert!(r["runtime"][0]["detail"]
            .as_str()
            .unwrap()
            .contains("active"));
        assert!(r["disclaimer"]
            .as_str()
            .unwrap()
            .contains("not a certification"));
    }
}
