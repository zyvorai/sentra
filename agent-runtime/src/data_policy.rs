// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Data sensitivity: the operator classifies guest paths and content, and the host refuses to carry what is protected.
//!
//! The rules come from `ZYVOR_AGENT_DATA_POLICY_FILE`, read again at every decision. They are checked where the host itself
//! moves an agent's data. Path rules: before a changeset is applied, and before files are committed and pushed to Git.
//! Content rules (literal markers and pattern detectors): the files of a Git publication, brokered egress requests and
//! host-side model calls, and the events a session reports before they are stored.
//!
//! **This is not a guest file sandbox, and matching is not understanding.** What the agent reads or writes inside its cell
//! is not seen here, and encoded, compressed or reworded content is not recognised.
//!
//! Every doubt refuses: a configured file that cannot be read, a change list that is not in the expected shape, or a path
//! that is not in plain absolute form. Every decision about classified data is journaled as `data.access`.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    changeset_policy::glob,
    model::SessionRecord,
    AppState,
};
use axum::{
    extract::{Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc};
use uuid::Uuid;

pub const ACTION: &str = "data.access";
const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_RULES: usize = 500;
/// Paths named in one journal entry; `paths_total` says how many there were.
const MAX_LOGGED_PATHS: usize = 100;
const KINDS: [&str; 3] = ["added", "modified", "deleted"];
const MAX_MARKERS: usize = 100;
const DETECTORS: [&str; 5] = ["card", "ssn", "email", "phone", "secret"];
/// What replaces a string of a session event that a content rule refuses.
pub const WITHHELD: &str = "[withheld by the data policy]";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    /// Applying a changeset that adds, modifies or deletes the path.
    Write,
    /// Committing and pushing the file to a Git remote.
    Publish,
    /// Sending content in a brokered request or a host-side model call. Content rules only.
    Egress,
    /// Storing content that a session reports: results, progress, proposals, cards. Content rules only.
    Output,
}

fn deny_both() -> Vec<Access> {
    vec![Access::Write, Access::Publish]
}

fn deny_content() -> Vec<Access> {
    vec![Access::Publish, Access::Egress, Access::Output]
}

/// Classifies content, wherever it is found, by what it says.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContentRule {
    pub id: String,
    pub label: String,
    /// Literal text, matched without regard to case.
    #[serde(default)]
    pub markers: Vec<String>,
    /// Pattern detectors: `card`, `ssn`, `email`, `phone`, `secret`.
    #[serde(default)]
    pub detectors: Vec<String>,
    /// What is refused; `publish`, `egress` and `output` when absent. Empty classifies and journals without refusing.
    #[serde(default = "deny_content")]
    pub deny: Vec<Access>,
    #[serde(default)]
    pub allow_agents: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    #[serde(default)]
    pub content: Vec<ContentRule>,
}

/// The content rules that matched, and whether any of them refuses.
#[derive(Debug, Default, PartialEq)]
pub struct Found {
    pub rules: BTreeSet<String>,
    pub labels: BTreeSet<String>,
    /// The matched rules that refuse this access to this agent.
    pub denied: BTreeSet<String>,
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
        if policy.rules.len() + policy.content.len() > MAX_RULES {
            return Err(format!("more than {MAX_RULES} rules"));
        }
        for r in &policy.content {
            if r.id.trim().is_empty() || r.label.trim().is_empty() {
                return Err("every rule needs an id and a label".into());
            }
            if r.markers.is_empty() && r.detectors.is_empty() {
                return Err(format!("rule {}: needs markers or detectors", r.id));
            }
            if r.markers.len() > MAX_MARKERS
                || r.markers
                    .iter()
                    .any(|m| !(4..=200).contains(&m.trim().len()))
            {
                return Err(format!(
                    "rule {}: at most {MAX_MARKERS} markers of 4 to 200 bytes",
                    r.id
                ));
            }
            if let Some(d) = r
                .detectors
                .iter()
                .find(|d| !DETECTORS.contains(&d.as_str()))
            {
                return Err(format!("rule {}: unknown detector {d}", r.id));
            }
            if r.deny.contains(&Access::Write) {
                return Err(format!("rule {}: content rules cannot deny write", r.id));
            }
        }
        for r in &policy.rules {
            if r.id.trim().is_empty() || r.label.trim().is_empty() {
                return Err("every rule needs an id and a label".into());
            }
            if r.deny
                .iter()
                .any(|a| matches!(a, Access::Egress | Access::Output))
            {
                return Err(format!(
                    "rule {}: path rules can only deny write and publish",
                    r.id
                ));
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

    /// Adds to `found` the content rules that `text` matches.
    pub fn scan(&self, agent: &str, access: Access, text: &str, found: &mut Found) {
        if self.content.is_empty() || text.is_empty() {
            return;
        }
        let lower = text.to_lowercase();
        let wants = |d: &str| {
            self.content
                .iter()
                .any(|r| r.detectors.iter().any(|x| x == d))
        };
        let mut hits: BTreeSet<&str> = BTreeSet::new();
        if DETECTORS.iter().any(|d| wants(d)) {
            hits.extend(crate::guardrails::scan_input(text).keys().copied());
            if wants("secret") && !crate::l7::scan(text).is_empty() {
                hits.insert("secret");
            }
        }
        for r in &self.content {
            if r.markers.iter().any(|m| lower.contains(&m.to_lowercase()))
                || r.detectors.iter().any(|d| hits.contains(d.as_str()))
            {
                found.rules.insert(r.id.clone());
                found.labels.insert(r.label.clone());
                if r.deny.contains(&access) && !r.allow_agents.iter().any(|a| a == agent) {
                    found.denied.insert(r.id.clone());
                }
            }
        }
    }

    /// Whether some content rule would refuse this agent this access.
    fn guards(&self, agent: &str, access: Access) -> bool {
        self.content
            .iter()
            .any(|r| r.deny.contains(&access) && !r.allow_agents.iter().any(|a| a == agent))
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
        let policy = read(file).await?;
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

async fn read(file: &std::path::Path) -> Result<DataPolicy, String> {
    let raw = tokio::fs::read(file)
        .await
        .map_err(|e| format!("the data policy cannot be read: {e}"))?;
    DataPolicy::parse(&raw).map_err(|e| format!("the data policy is not valid: {e}"))
}

/// The configured policy, or `None` when no file is set.
pub(crate) async fn load(state: &AppState) -> Result<Option<DataPolicy>, String> {
    match &state.config.data_policy_file {
        Some(file) => read(file).await.map(Some),
        None => Ok(None),
    }
}

/// One `data.access` entry about content. `detail` gains the agent, access, stage and what matched.
async fn journal(
    state: &AppState,
    session: &SessionRecord,
    access: Access,
    stage: &str,
    subject: &str,
    refused: bool,
    mut detail: Value,
) -> anyhow::Result<()> {
    detail["access"] = json!(access);
    detail["stage"] = json!(stage);
    detail["agent"] = json!(session.agent);
    let phase = if refused {
        AuditPhase::Denied
    } else {
        AuditPhase::Approved
    };
    state
        .store
        .audit
        .append(
            Some(session.id),
            phase,
            ACTION,
            Some(subject.to_string()),
            detail,
        )
        .await?;
    Ok(())
}

fn refusal(found: &Found) -> String {
    format!(
        "data policy: the content is protected by rule(s) {}",
        found.denied.iter().cloned().collect::<Vec<_>>().join(", ")
    )
}

/// Refuse `text`, or what `extra` says, and journal it. `Err` is the message for the caller.
async fn settle(
    state: &AppState,
    session: &SessionRecord,
    access: Access,
    stage: &str,
    subject: &str,
    mut detail: Value,
    judged: Result<Found, String>,
) -> Result<(), String> {
    let why = match judged {
        Ok(found) if found.rules.is_empty() => return Ok(()),
        Ok(found) => {
            detail["rules"] = json!(found.rules);
            detail["labels"] = json!(found.labels);
            (!found.denied.is_empty()).then(|| refusal(&found))
        }
        Err(why) => {
            detail["reason"] = json!(why);
            Some(format!("data policy: {why}"))
        }
    };
    // Access that cannot be recorded does not happen.
    journal(
        state,
        session,
        access,
        stage,
        subject,
        why.is_some(),
        detail,
    )
    .await
    .map_err(|e| format!("data policy: the access could not be recorded: {e}"))?;
    why.map_or(Ok(()), Err)
}

/// Content rules over text the host is about to send for a session.
pub(crate) async fn enforce_text(
    state: &AppState,
    session: &SessionRecord,
    stage: &str,
    host: &str,
    text: &str,
) -> Result<(), String> {
    let judged = match load(state).await {
        Ok(None) => return Ok(()),
        Ok(Some(policy)) => {
            let mut found = Found::default();
            policy.scan(&session.agent, Access::Egress, text, &mut found);
            Ok(found)
        }
        Err(why) => Err(why),
    };
    let detail = json!({ "host": host });
    settle(state, session, Access::Egress, stage, host, detail, judged).await
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%')
            .then(|| s.get(i + 1..i + 3))
            .flatten()
            .filter(|h| h.bytes().all(|c| c.is_ascii_hexdigit()))
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match hex {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The strings and keys of a JSON document, unescaped.
fn json_text(v: &Value, out: &mut String) {
    let mut push = |s: &str| {
        out.push('\n');
        out.push_str(s);
    };
    match v {
        Value::String(s) => push(s),
        Value::Array(a) => a.iter().for_each(|v| json_text(v, out)),
        Value::Object(o) => {
            for (k, v) in o {
                out.push('\n');
                out.push_str(k);
                json_text(v, out);
            }
        }
        _ => {}
    }
}

/// What of a request the content rules read: URL, header values and body, each also with its usual encodings undone.
fn request_text<'a>(
    url: &url::Url,
    headers: impl Iterator<Item = (&'a String, &'a String)>,
    body: Option<&[u8]>,
) -> (String, bool) {
    let mut text = format!("{}\n{}", url.as_str(), percent_decode(url.as_str()));
    for (k, v) in url.query_pairs() {
        text.push_str(&format!("\n{k}={v}"));
    }
    let (mut compressed, mut form) = (false, false);
    for (name, value) in headers {
        text.push('\n');
        text.push_str(value);
        if name.eq_ignore_ascii_case("content-encoding") {
            compressed |= !value.trim().eq_ignore_ascii_case("identity");
        }
        if name.eq_ignore_ascii_case("content-type") {
            form |= value.contains("x-www-form-urlencoded");
        }
    }
    if let Some(body) = body {
        text.push('\n');
        text.push_str(&String::from_utf8_lossy(body));
        if let Ok(v) = serde_json::from_slice::<Value>(body) {
            json_text(&v, &mut text);
        }
        if form {
            for (k, v) in url::form_urlencoded::parse(body) {
                text.push_str(&format!("\n{k}={v}"));
            }
        }
    }
    (text, compressed && body.is_some_and(|b| !b.is_empty()))
}

/// Content rules over one brokered request, before anything is asked, credentialed or sent.
pub(crate) async fn enforce_request<'a>(
    state: &AppState,
    session: &SessionRecord,
    method: &str,
    url: &url::Url,
    headers: impl Iterator<Item = (&'a String, &'a String)>,
    body: Option<&[u8]>,
) -> Result<(), String> {
    let policy = load(state).await;
    if matches!(&policy, Ok(None)) {
        return Ok(());
    }
    let judged = policy.and_then(|policy| {
        let mut found = Found::default();
        let Some(policy) = policy.filter(|p| !p.content.is_empty()) else {
            return Ok(found);
        };
        let (text, compressed) = request_text(url, headers, body);
        if compressed && policy.guards(&session.agent, Access::Egress) {
            return Err("a compressed request body cannot be checked".to_string());
        }
        policy.scan(&session.agent, Access::Egress, &text, &mut found);
        Ok(found)
    });
    let host = url.host_str().unwrap_or_default();
    let detail = json!({ "host": host, "method": method });
    settle(
        state,
        session,
        Access::Egress,
        "request",
        host,
        detail,
        judged,
    )
    .await
}

/// Content rules over the files of a Git publication, `(repository path, content)`.
pub(crate) async fn enforce_contents(
    state: &AppState,
    session: &SessionRecord,
    stage: &str,
    changeset: &str,
    files: &[(String, Vec<u8>)],
) -> ApiResult<()> {
    let mut found = Found::default();
    let mut paths = Vec::new();
    let judged = match load(state).await {
        Ok(None) => return Ok(()),
        Ok(Some(policy)) => {
            for (path, bytes) in files {
                let mut one = Found::default();
                let text = format!("{path}\n{}", String::from_utf8_lossy(bytes));
                policy.scan(&session.agent, Access::Publish, &text, &mut one);
                if !one.rules.is_empty() && paths.len() < MAX_LOGGED_PATHS {
                    paths.push(path.clone());
                }
                found.rules.extend(one.rules);
                found.labels.extend(one.labels);
                found.denied.extend(one.denied);
            }
            Ok(found)
        }
        Err(why) => Err(why),
    };
    let detail = json!({ "changeset_id": changeset, "paths": paths });
    settle(
        state,
        session,
        Access::Publish,
        stage,
        changeset,
        detail,
        judged,
    )
    .await
    .map_err(ApiError::forbidden)
}

/// Replaces each refused string of `v`. A refused object key withholds its whole object.
fn withhold(policy: &DataPolicy, agent: &str, v: &mut Value, found: &mut Found) {
    let check = |s: &str, found: &mut Found| {
        let mut one = Found::default();
        policy.scan(agent, Access::Output, s, &mut one);
        let refused = !one.denied.is_empty();
        found.rules.extend(one.rules);
        found.labels.extend(one.labels);
        found.denied.extend(one.denied);
        refused
    };
    match v {
        Value::String(s) => {
            if check(s, found) {
                *s = WITHHELD.into();
            }
        }
        Value::Array(a) => {
            for v in a {
                withhold(policy, agent, v, found);
            }
        }
        Value::Object(o) => {
            let mut bad_key = false;
            for k in o.keys() {
                bad_key |= check(k, found);
            }
            if bad_key {
                *v = json!({ "withheld": WITHHELD });
            } else {
                for v in o.values_mut() {
                    withhold(policy, agent, v, found);
                }
            }
        }
        _ => {}
    }
}

/// Content rules over an event a session reports, before the host stores or acts on it. An error means the decision
/// could not be recorded, and the event must not be taken in.
pub(crate) async fn screen_event(
    state: &AppState,
    policy: Option<&DataPolicy>,
    session: &SessionRecord,
    kind: &str,
    data: &mut Value,
) -> anyhow::Result<()> {
    let Some(policy) = policy else { return Ok(()) };
    let mut found = Found::default();
    withhold(policy, &session.agent, data, &mut found);
    if found.rules.is_empty() {
        return Ok(());
    }
    // The event kind is the sandbox's own string: it is not copied into the journal if it matches too.
    let mut kind_found = Found::default();
    policy.scan(&session.agent, Access::Output, kind, &mut kind_found);
    let kind = if kind_found.rules.is_empty() && kind.len() <= 64 {
        kind
    } else {
        "event"
    };
    let detail = json!({ "rules": found.rules, "labels": found.labels });
    journal(
        state,
        session,
        Access::Output,
        kind,
        kind,
        !found.denied.is_empty(),
        detail,
    )
    .await
}

#[derive(Debug, Deserialize)]
pub(crate) struct OverviewQuery {
    session_id: Option<Uuid>,
    limit: Option<usize>,
}

/// `GET /v1/data-policy` (operator): the rules in force and the latest decisions about classified data.
pub(crate) async fn overview(
    State(state): State<Arc<AppState>>,
    Query(q): Query<OverviewQuery>,
) -> ApiResult<Json<Value>> {
    let (policy, error) = match load(&state).await {
        Ok(policy) => (policy, None),
        Err(why) => (None, Some(why)),
    };
    let mut decisions = state
        .store
        .audit
        .list(q.session_id, usize::MAX)
        .await
        .map_err(ApiError::internal)?;
    decisions.retain(|e| e.action == ACTION);
    decisions.reverse();
    decisions.truncate(q.limit.unwrap_or(100).clamp(1, 500));
    Ok(Json(json!({
        "configured": state.config.data_policy_file.is_some(),
        "error": error,
        "rules": policy.as_ref().map(|p| p.rules.as_slice()).unwrap_or_default(),
        "content": policy.as_ref().map(|p| p.content.as_slice()).unwrap_or_default(),
        "decisions": decisions,
    })))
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

    fn content() -> DataPolicy {
        DataPolicy::parse(
            br#"{"rules":[],"content":[
                {"id":"mark","label":"confidential","markers":["Project Nightjar"],"allow_agents":["lead"]},
                {"id":"pii","label":"personal","detectors":["ssn"],"deny":["egress"]},
                {"id":"key","label":"secret","detectors":["secret"]}]}"#,
        )
        .unwrap()
    }

    fn found(agent: &str, access: Access, text: &str) -> Found {
        let mut f = Found::default();
        content().scan(agent, access, text, &mut f);
        f
    }

    #[test]
    fn content_rules_match_markers_in_any_case_and_detectors() {
        let f = found("a", Access::Output, "about PROJECT NIGHTJAR today");
        assert_eq!(f.denied.iter().collect::<Vec<_>>(), ["mark"]);
        assert!(found("lead", Access::Output, "project nightjar")
            .denied
            .is_empty());
        assert!(found("a", Access::Egress, "ssn 123-45-6789")
            .denied
            .contains("pii"));
        let publish = found("a", Access::Publish, "ssn 123-45-6789");
        assert!(publish.rules.contains("pii") && publish.denied.is_empty());
        for key in ["-----BEGIN RSA PRIVATE KEY-----", "AKIAIOSFODNN7EXAMPLE"] {
            assert!(
                found("a", Access::Publish, key).denied.contains("key"),
                "{key}"
            );
        }
        assert_eq!(
            found("a", Access::Output, "project night"),
            Found::default()
        );
    }

    #[test]
    fn a_request_is_read_with_its_encodings_undone() {
        let url = url::Url::parse("https://x.test/Project%20Nightjar?q=a+b").unwrap();
        let headers = std::collections::BTreeMap::from([(
            "content-type".to_string(),
            "application/x-www-form-urlencoded".to_string(),
        )]);
        let (text, compressed) = request_text(&url, headers.iter(), Some(b"n=12%33"));
        assert!(text.contains("/Project Nightjar") && text.contains("q=a b"));
        assert!(text.contains("n=123") && !compressed);
        let (text, _) = request_text(
            &url,
            std::iter::empty(),
            Some(br#"{"a":["\u004eightjar"]}"#),
        );
        assert!(text.contains("Nightjar\n") || text.ends_with("Nightjar"));
        assert_eq!(percent_decode("%é%4"), "%é%4");
    }

    #[test]
    fn refused_strings_are_withheld_and_the_rest_of_an_event_stays() {
        let mut data = json!({"a": ["fine", "Project Nightjar plan"], "n": 3,
            "o": {"project nightjar": 1}});
        let mut f = Found::default();
        withhold(&content(), "a", &mut data, &mut f);
        assert_eq!(
            data,
            json!({"a": ["fine", WITHHELD], "n": 3, "o": {"withheld": WITHHELD}})
        );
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
            r#"{"rules":[{"id":"a","label":"l","paths":["/w"],"deny":["egress"]}]}"#,
            r#"{"rules":[],"content":[{"id":"a","label":"l"}]}"#,
            r#"{"rules":[],"content":[{"id":"a","label":"l","markers":["ab"]}]}"#,
            r#"{"rules":[],"content":[{"id":"a","label":"l","detectors":["dob"]}]}"#,
            r#"{"rules":[],"content":[{"id":"a","label":"l","markers":["abcd"],"deny":["write"]}]}"#,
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
