// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Agent bill of materials: what one deployed agent version is made of, as a CycloneDX 1.6 document.
//!
//! The agent is the root component (its deployment digest is the hash), and its parts are listed under it: the
//! FluxVM template, each pinned skill (with the skill version's own digest), the model it is wired to, and the hosts
//! it may reach as services. Settings that change what the agent can do (egress mode, DLP, confinement and so on) are
//! `sentra:` properties. It lists names and hosts only: never a credential value, a URL path or query, or any
//! prompt. MCP servers are configured per runtime, not per agent version, so they are not part of this document.

use crate::{
    app::{ApiError, ApiResult},
    model::{
        AgentManifest, AgentRecord, AgentRuntimeKind, Confidential, Confinement, EgressMode,
        InnerContainer,
    },
    AppState,
};
use axum::{
    extract::{Path, State},
    Json,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::sync::Arc;

/// A skill pinned by the manifest and what the skill store says about it.
pub struct SkillPart {
    pub name: String,
    pub version: String,
    /// SHA-256 of the stored skill version; `None` when the store no longer has it.
    pub digest: Option<String>,
    pub scope: Option<String>,
}

fn prop(name: &str, value: impl Into<String>) -> Value {
    json!({ "name": format!("sentra:{name}"), "value": value.into() })
}

fn sha256(hex: &str) -> Value {
    json!([{ "alg": "SHA-256", "content": hex }])
}

/// The host of a URL, or `None` for anything that does not parse or has no host.
fn host_of(url: &str) -> Option<String> {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
}

fn runtime_name(kind: AgentRuntimeKind) -> &'static str {
    match kind {
        AgentRuntimeKind::Node => "node",
        AgentRuntimeKind::Claude => "claude",
        AgentRuntimeKind::Codex => "codex",
        AgentRuntimeKind::Gemini => "gemini",
        AgentRuntimeKind::Opencode => "opencode",
    }
}

/// Splits `name@version`; a skill the manifest names without a version is returned with an empty one.
pub fn split_skill(spec: &str) -> (String, String) {
    match spec.split_once('@') {
        Some((n, v)) => (n.to_string(), v.to_string()),
        None => (spec.to_string(), String::new()),
    }
}

/// The CycloneDX document for one agent version. `serial` and `now` are passed in so a test can fix them.
pub fn build(
    agent: &AgentRecord,
    skills: &[SkillPart],
    serial: uuid::Uuid,
    now: DateTime<Utc>,
    runtime_version: &str,
) -> Value {
    let m: &AgentManifest = &agent.manifest;
    let root = format!("agent:{}@{}", agent.name, agent.version);
    let mut components = Vec::new();
    let mut depends = Vec::new();

    let template_ref = format!("template:{}", m.template);
    components.push(json!({
        "bom-ref": template_ref, "type": "platform", "name": m.template,
        "description": "FluxVM sandbox template the agent runs in",
    }));
    depends.push(template_ref);

    for s in skills {
        let r = format!("skill:{}@{}", s.name, s.version);
        let mut c = json!({
            "bom-ref": r, "type": "library", "name": s.name,
            "purl": format!("pkg:generic/{}@{}", s.name, s.version),
        });
        if !s.version.is_empty() {
            c["version"] = json!(s.version);
        }
        match &s.digest {
            Some(d) => c["hashes"] = sha256(d),
            None => {
                c["properties"] = json!([prop("unresolved", "the skill store has no such version")])
            }
        }
        if let Some(scope) = &s.scope {
            let mut props = c["properties"].as_array().cloned().unwrap_or_default();
            props.push(prop("scope", scope.clone()));
            c["properties"] = json!(props);
        }
        components.push(c);
        depends.push(r);
    }

    let mut services = Vec::new();
    if let Some(sock) = &m.model_socket {
        let model = sock.model.clone().unwrap_or_else(|| "unspecified".into());
        let r = format!("model:{model}");
        let mut props = vec![prop(
            "model-credential-attached",
            sock.credential.is_some().to_string(),
        )];
        if let Some(h) = host_of(&sock.base_url) {
            props.push(prop("model-endpoint-host", h));
        }
        if let Some(chain) = &sock.fallback_chain {
            props.push(prop("model-fallback-chain", chain.clone()));
        }
        props.push(prop("model-cache", sock.cache_secs.is_some().to_string()));
        components.push(json!({
            "bom-ref": r, "type": "machine-learning-model", "name": model, "properties": props,
        }));
        depends.push(r);
    }
    for host in &m.egress_allow_hosts {
        let r = format!("egress:{host}");
        services.push(json!({
            "bom-ref": r, "name": host,
            "description": "host the agent may reach through the egress broker",
        }));
        depends.push(r);
    }

    let mut props = vec![
        prop("runtime", runtime_name(m.runtime)),
        prop("deployment-digest-sha256", agent.digest_sha256.clone()),
        prop(
            "egress-mode",
            match m.egress_mode {
                EgressMode::Deny => "deny",
                EgressMode::Ask => "ask",
                EgressMode::Sentinel => "sentinel",
            },
        ),
        prop(
            "allow-private-networks",
            m.allow_private_networks.to_string(),
        ),
        prop("dlp", m.dlp.to_string()),
        prop("taint", m.taint.is_some().to_string()),
        prop(
            "confinement",
            if m.confinement == Confinement::Strict {
                "strict"
            } else {
                "off"
            },
        ),
        prop(
            "inner-container",
            if m.inner_container == InnerContainer::Strict {
                "strict"
            } else {
                "off"
            },
        ),
        prop(
            "confidential",
            match m.confidential {
                Confidential::Off => "off",
                Confidential::Auto => "auto",
                Confidential::Required => "required",
            },
        ),
        prop(
            "guardrails",
            m.guardrails
                .as_ref()
                .is_some_and(|g| !g.is_off())
                .to_string(),
        ),
        prop(
            "created-at",
            agent.created_at.to_rfc3339_opts(SecondsFormat::Secs, true),
        ),
    ];
    if let Some(owner) = m.owner.as_deref().filter(|o| !o.trim().is_empty()) {
        props.push(prop("owner", owner));
    }
    // Credential names are references to vault entries, not secrets.
    for name in &m.credentials {
        props.push(prop("credential", name.clone()));
    }

    json!({
        "bomFormat": "CycloneDX",
        "specVersion": "1.6",
        "serialNumber": format!("urn:uuid:{serial}"),
        "version": 1,
        "metadata": {
            "timestamp": now.to_rfc3339_opts(SecondsFormat::Secs, true),
            "tools": { "components": [{
                "type": "application", "name": "sentra-agent-runtime", "version": runtime_version,
            }] },
            "component": {
                "bom-ref": root, "type": "application", "name": agent.name, "version": agent.version,
                "hashes": sha256(&agent.digest_sha256),
                "properties": props,
            },
        },
        "components": components,
        "services": services,
        "dependencies": [{ "ref": root, "dependsOn": depends }],
    })
}

/// `GET /v1/agents/{name}/versions/{version}/bom`: the CycloneDX 1.6 bill of materials for that deployed version.
pub(crate) async fn get_bom(
    State(state): State<Arc<AppState>>,
    Path((name, version)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    let agent = state
        .store
        .get_agent_version(&name, &version)
        .await
        .map_err(|_| ApiError::not_found("no such agent version"))?;
    let mut parts = Vec::new();
    for spec in agent.manifest.skills.iter() {
        let (skill, skill_version) = split_skill(spec);
        let found = if skill_version.is_empty() {
            None
        } else {
            state
                .store
                .skills
                .get(&skill, Some(&skill_version))
                .await
                .ok()
        };
        parts.push(SkillPart {
            name: skill,
            version: skill_version,
            digest: found.as_ref().map(|b| b.record.digest_sha256.clone()),
            scope: found.and_then(|b| b.record.scope),
        });
    }
    Ok(Json(build(
        &agent,
        &parts,
        uuid::Uuid::new_v4(),
        Utc::now(),
        env!("CARGO_PKG_VERSION"),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(extra: Value) -> AgentRecord {
        let mut m = json!({ "template": "node22-agent" });
        m.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        AgentRecord {
            name: "reader".into(),
            version: "15ab785375eb".into(),
            digest_sha256: "a".repeat(64),
            manifest: serde_json::from_value(m).expect("manifest"),
            created_at: Utc::now(),
        }
    }

    fn bom(a: &AgentRecord, skills: &[SkillPart]) -> Value {
        build(a, skills, uuid::Uuid::nil(), Utc::now(), "0.6.0")
    }

    #[test]
    fn it_is_a_cyclonedx_16_document_rooted_at_the_agent() {
        let b = bom(&agent(json!({})), &[]);
        assert_eq!(b["bomFormat"], "CycloneDX");
        assert_eq!(b["specVersion"], "1.6");
        assert_eq!(
            b["serialNumber"],
            "urn:uuid:00000000-0000-0000-0000-000000000000"
        );
        assert_eq!(b["metadata"]["component"]["name"], "reader");
        assert_eq!(b["metadata"]["component"]["hashes"][0]["alg"], "SHA-256");
        assert_eq!(b["dependencies"][0]["ref"], "agent:reader@15ab785375eb");
        assert_eq!(b["components"][0]["name"], "node22-agent");
    }

    #[test]
    fn skills_carry_their_digest_or_are_flagged_unresolved() {
        let a = agent(json!({ "skills": ["notes@abc123", "pdf@def456"] }));
        let skills = [
            SkillPart {
                name: "notes".into(),
                version: "abc123".into(),
                digest: Some("b".repeat(64)),
                scope: Some("prod".into()),
            },
            SkillPart {
                name: "pdf".into(),
                version: "def456".into(),
                digest: None,
                scope: None,
            },
        ];
        let b = bom(&a, &skills);
        let comps = b["components"].as_array().unwrap();
        let notes = comps.iter().find(|c| c["name"] == "notes").unwrap();
        assert_eq!(notes["purl"], "pkg:generic/notes@abc123");
        assert_eq!(notes["hashes"][0]["content"], "b".repeat(64));
        let pdf = comps.iter().find(|c| c["name"] == "pdf").unwrap();
        assert!(pdf.get("hashes").is_none());
        assert_eq!(pdf["properties"][0]["name"], "sentra:unresolved");
        let deps = b["dependencies"][0]["dependsOn"].as_array().unwrap();
        assert!(deps.contains(&json!("skill:notes@abc123")));
    }

    #[test]
    fn the_model_is_listed_by_host_only_and_hosts_become_services() {
        let a = agent(json!({
            "model_socket": { "base_url": "https://api.example.com/v1/secret-path?x=1", "model": "m-1", "credential": "model-key" },
            "egress_allow_hosts": ["api.example.com", "files.example.com"],
        }));
        let b = bom(&a, &[]);
        let model = b["components"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["type"] == "machine-learning-model")
            .unwrap();
        assert_eq!(model["name"], "m-1");
        let text = model.to_string();
        assert!(text.contains("api.example.com"));
        assert!(
            !text.contains("secret-path") && !text.contains("x=1"),
            "no path or query: {text}"
        );
        assert_eq!(b["services"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn it_names_credentials_but_never_holds_a_value() {
        let a = agent(
            json!({ "credentials": ["github-token"], "owner": "platform-team", "dlp": true, "egress_mode": "ask" }),
        );
        let b = bom(&a, &[]);
        let props = b["metadata"]["component"]["properties"].as_array().unwrap();
        let get = |n: &str| {
            props
                .iter()
                .find(|p| p["name"] == n)
                .map(|p| p["value"].clone())
        };
        assert_eq!(get("sentra:credential"), Some(json!("github-token")));
        assert_eq!(get("sentra:owner"), Some(json!("platform-team")));
        assert_eq!(get("sentra:dlp"), Some(json!("true")));
        assert_eq!(get("sentra:egress-mode"), Some(json!("ask")));
    }

    #[test]
    fn skill_specs_split_on_the_at_sign() {
        assert_eq!(split_skill("notes@abc"), ("notes".into(), "abc".into()));
        assert_eq!(split_skill("notes"), ("notes".into(), String::new()));
    }
}
