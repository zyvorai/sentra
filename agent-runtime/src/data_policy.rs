// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Data sensitivity: the operator classifies guest paths, and the host refuses to carry protected files out of a cell.
//!
//! The rules come from `ZYVOR_AGENT_DATA_POLICY_FILE`, read again at every decision. They are checked where the host itself
//! moves an agent's files: before a changeset is applied, and before files are committed and pushed to Git.
//!
//! **This is not a guest file sandbox.** What the agent reads, writes or sends from inside its cell is not seen here.
//!
//! Every doubt refuses: a configured file that cannot be read, a change list that is not in the expected shape, or a path
//! that is not in plain absolute form. Every decision about a classified path is journaled as `data.access`.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    changeset_policy::glob,
    model::SessionRecord,
    AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const ACTION: &str = "data.access";
const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_RULES: usize = 500;
/// Paths named in one journal entry; `paths_total` says how many there were.
const MAX_LOGGED_PATHS: usize = 100;
const KINDS: [&str; 3] = ["added", "modified", "deleted"];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    /// Applying a changeset that adds, modifies or deletes the path.
    Write,
    /// Committing and pushing the file to a Git remote.
    Publish,
}

fn deny_both() -> Vec<Access> {
    vec![Access::Write, Access::Publish]
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub id: String,
    /// The sensitivity, in the operator's own words: `restricted`, `confidential`, ...
    pub label: String,
    /// Absolute guest paths. One without `*` covers the path and everything under it; `*` matches any run of
    /// characters, `/` included.
    pub paths: Vec<String>,
    /// What is refused; both when absent. Empty classifies and journals without refusing.
    #[serde(default = "deny_both")]
    pub deny: Vec<Access>,
    /// Agents this rule does not refuse. Their access is still journaled.
    #[serde(default)]
    pub allow_agents: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataPolicy {
    pub rules: Vec<Rule>,
}

/// Absolute, and without `.`, `..` or empty segments: the only form a rule can be matched against.
fn plain(path: &str) -> bool {
    path.strip_prefix('/').is_some_and(|rest| {
        rest.split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
    })
}

impl Rule {
    fn covers(&self, path: &str, deleted: bool) -> bool {
        self.paths.iter().any(|p| {
            let matched = if p.contains('*') {
                glob(p, path)
            } else {
                path.strip_prefix(p.as_str())
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            };
            // Deleting a directory removes what is under it.
            let literal = p.split('*').next().unwrap_or_default();
            matched || (deleted && literal.starts_with(&format!("{path}/")))
        })
    }
}

/// What the rules say about one set of files.
#[derive(Debug, Default, PartialEq)]
pub struct Verdict {
    pub rules: BTreeSet<String>,
    pub labels: BTreeSet<String>,
    /// Classified paths.
    pub paths: BTreeSet<String>,
    /// Classified paths this agent is refused.
    pub denied: BTreeSet<String>,
}

impl DataPolicy {
    pub fn parse(raw: &[u8]) -> Result<Self, String> {
        if raw.len() > MAX_FILE_BYTES {
            return Err(format!("the file is over {MAX_FILE_BYTES} bytes"));
        }
        let policy: Self = serde_json::from_slice(raw).map_err(|e| e.to_string())?;
        if policy.rules.len() > MAX_RULES {
            return Err(format!("more than {MAX_RULES} rules"));
        }
        for r in &policy.rules {
            if r.id.trim().is_empty() || r.label.trim().is_empty() {
                return Err("every rule needs an id and a label".into());
            }
            let bad = |p: &String| {
                let p = p.trim_start_matches('*');
                p.contains("//") || p.split('/').any(|s| s == "." || s == "..")
            };
            if r.paths.is_empty()
                || r.paths.iter().any(|p| {
                    !(p.starts_with('/') || p.starts_with('*')) || p.ends_with('/') || bad(p)
                })
            {
                return Err(format!(
                    "rule {}: paths must be absolute or start with `*`, without `.`, `..` or a trailing `/`",
                    r.id
                ));
            }
        }
        Ok(policy)
    }

    /// `files` are `(path, deleted)`.
    pub fn judge<'a>(
        &self,
        agent: &str,
        access: Access,
        files: impl IntoIterator<Item = (&'a str, bool)>,
    ) -> Verdict {
        let mut v = Verdict::default();
        for (path, deleted) in files {
            for r in self.rules.iter().filter(|r| r.covers(path, deleted)) {
                v.rules.insert(r.id.clone());
                v.labels.insert(r.label.clone());
                v.paths.insert(path.to_string());
                if r.deny.contains(&access) && !r.allow_agents.iter().any(|a| a == agent) {
                    v.denied.insert(path.to_string());
                }
            }
        }
        v
    }
}

/// The files of a FluxVM change list as `(path, deleted)`. Anything unexpected is an error.
pub fn changed_files(changes: &Value) -> Result<Vec<(&str, bool)>, String> {
    let map = changes.as_object().ok_or("changes not reported")?;
    if let Some(k) = map
        .keys()
        .find(|k| !KINDS.contains(&k.as_str()) && *k != "unchanged")
    {
        return Err(format!("unknown change kind {k}"));
    }
    if !KINDS.iter().any(|k| map.contains_key(*k)) {
        return Err("changes not reported".into());
    }
    let mut files = Vec::new();
    for kind in KINDS {
        // A kind with nothing in it may be left out.
        let Some(list) = map.get(kind) else { continue };
        let list = list
            .as_array()
            .ok_or_else(|| format!("{kind} is not a list"))?;
        for item in list {
            let path = item.as_str().ok_or("a changed path is not text")?;
            let path = path.strip_suffix('/').unwrap_or(path);
            if !plain(path) {
                return Err(format!("{path} is not a plain absolute path"));
            }
            files.push((path, kind == "deleted"));
        }
    }
    Ok(files)
}

/// The check the host makes before it applies or publishes `files`. Off when no file is configured. Refuses with 403;
/// `files` is an `Err` when the change list itself could not be read.
pub(crate) async fn enforce(
    state: &AppState,
    session: &SessionRecord,
    access: Access,
    stage: &str,
    changeset: &str,
    files: Result<Vec<(&str, bool)>, String>,
) -> ApiResult<()> {
    let Some(file) = &state.config.data_policy_file else {
        return Ok(());
    };
    let judged = async {
        let raw = tokio::fs::read(file)
            .await
            .map_err(|e| format!("the data policy cannot be read: {e}"))?;
        let policy =
            DataPolicy::parse(&raw).map_err(|e| format!("the data policy is not valid: {e}"))?;
        Ok::<_, String>(policy.judge(&session.agent, access, files?))
    }
    .await;
    let base = json!({
        "access": access, "stage": stage, "agent": session.agent, "changeset_id": changeset,
    });
    let (phase, extra, refusal) = match judged {
        Err(why) => (
            AuditPhase::Denied,
            json!({ "reason": why }),
            Some(why.clone()),
        ),
        Ok(v) if v.paths.is_empty() => return Ok(()),
        Ok(v) => {
            let refused = !v.denied.is_empty();
            let named = if refused { &v.denied } else { &v.paths };
            let extra = json!({
                "rules": v.rules, "labels": v.labels, "paths_total": named.len(),
                "paths": named.iter().take(MAX_LOGGED_PATHS).collect::<Vec<_>>(),
            });
            let refusal = refused.then(|| {
                format!(
                    "{} file(s) are protected from {} by rule(s) {}",
                    v.denied.len(),
                    if access == Access::Write {
                        "changes"
                    } else {
                        "publishing"
                    },
                    v.rules.into_iter().collect::<Vec<_>>().join(", ")
                )
            });
            let phase = if refused {
                AuditPhase::Denied
            } else {
                AuditPhase::Approved
            };
            (phase, extra, refusal)
        }
    };
    let mut detail = base;
    if let (Some(d), Value::Object(extra)) = (detail.as_object_mut(), extra) {
        d.extend(extra);
    }
    // Access that cannot be recorded does not happen.
    state
        .store
        .audit
        .append(
            Some(session.id),
            phase,
            ACTION,
            Some(changeset.to_string()),
            detail,
        )
        .await
        .map_err(ApiError::internal)?;
    match refusal {
        Some(why) => Err(ApiError::forbidden(format!("data policy: {why}"))),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> DataPolicy {
        DataPolicy::parse(
            br#"{"rules":[
                {"id":"hr","label":"restricted","paths":["/work/hr"],"allow_agents":["hr-bot"]},
                {"id":"keys","label":"secret","paths":["*.pem"]},
                {"id":"src","label":"internal","paths":["/work/src/*"],"deny":["publish"]}]}"#,
        )
        .unwrap()
    }

    fn denied(agent: &str, access: Access, path: &str, deleted: bool) -> bool {
        !policy()
            .judge(agent, access, [(path, deleted)])
            .denied
            .is_empty()
    }

    #[test]
    fn rules_cover_directories_globs_and_their_deletion() {
        for p in ["/work/hr", "/work/hr/pay.csv", "/a/b/key.pem"] {
            assert!(denied("a", Access::Write, p, false), "{p}");
        }
        for p in ["/work/hrx", "/work/readme"] {
            assert!(!denied("a", Access::Write, p, false), "{p}");
        }
        assert!(denied("a", Access::Write, "/work", true), "parent deleted");
        assert!(!denied("a", Access::Write, "/work", false));
        assert!(!denied("a", Access::Write, "/wor", true));
    }

    #[test]
    fn an_allowed_agent_and_an_unlisted_access_are_classified_but_not_refused() {
        assert!(!denied(
            "hr-bot",
            Access::Publish,
            "/work/hr/pay.csv",
            false
        ));
        assert!(!denied("a", Access::Write, "/work/src/main.rs", false));
        assert!(denied("a", Access::Publish, "/work/src/main.rs", false));
        let v = policy().judge("hr-bot", Access::Write, [("/work/hr/x", false)]);
        assert_eq!(v.labels.into_iter().collect::<Vec<_>>(), ["restricted"]);
        // One permissive rule does not lift another's refusal.
        assert!(denied("hr-bot", Access::Write, "/work/hr/k.pem", false));
    }

    #[test]
    fn bad_policies_and_change_lists_are_errors() {
        for bad in [
            r#"{}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":[]}]}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":["work"]}]}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":["/work/"]}]}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":["/work/../x"]}]}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":["/w"],"deny":["read"]}]}"#,
            r#"{"rules":[{"id":"a","label":"l","paths":["/w"],"allow":[]}]}"#,
        ] {
            assert!(DataPolicy::parse(bad.as_bytes()).is_err(), "{bad}");
        }
        for path in [
            "work/a",
            "/work/./hr/a",
            "/work//hr",
            "/work/x/../hr",
            "",
            "/",
        ] {
            let changes = json!({"added":[path],"modified":[],"deleted":[]});
            assert!(changed_files(&changes).is_err(), "{path}");
        }
        assert!(changed_files(&json!({"modified":["/a"]})).is_ok());
        for bad in [
            json!(null),
            json!({}),
            json!({"added": "/a"}),
            json!({"added": [1]}),
        ] {
            assert!(changed_files(&bad).is_err(), "{bad}");
        }
        let extra = json!({"added":[],"modified":[],"deleted":[],"renamed":[]});
        assert!(changed_files(&extra).is_err());
    }
}
