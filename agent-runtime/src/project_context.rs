// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Project context: the rules and memory a [project](crate::projects) keeps on the host and hands to every session of it.
//!
//! * **On the host, never in a cell.** One file per project under `projects/context/`. A session gets a copy of the permitted text
//!   in its run request and holds no credential for the store.
//! * **Rules are the operator's. Notes are information.** Only the operator sets rules. Notes (decisions, facts) reach a session
//!   labelled as information, never as rules or instructions.
//! * **A session can only propose.** What it sends stays pending, and is never delivered, until a person approves it.
//! * **Access is checked at every step**, against the project as it is now: at admission, when the context is delivered, on every
//!   proposal and lookup, and again at approval. A session is pinned to the project it was admitted to.
//! * **Bounded and audited.** Sizes and counts are capped. The journal records who did what and a digest, never the text.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    authz::Principal,
    egress::MaybePeer,
    model::SessionRecord,
    projects::{Project, ProjectStore, Role},
    store::atomic_write,
    AppState,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

pub const MAX_RULES_BYTES: usize = 8 * 1024;
pub const MAX_NOTE_BYTES: usize = 2000;
pub const MAX_KEY_BYTES: usize = 64;
/// Approved notes a project keeps.
pub const MAX_NOTES: usize = 200;
/// Proposals waiting for a person, per project.
pub const MAX_PROPOSALS: usize = 50;
/// Proposals one session may make in its life.
pub const PROPOSALS_PER_SESSION: u8 = 5;
/// Lookups and refused proposals of one session that are answered and journaled.
pub const SESSION_REQUESTS: u16 = 100;
const BAD_PATH: &str = "refusing a path with '..' segments";
/// Revisions kept, newest last.
pub const MAX_HISTORY: usize = 100;
/// How many notes, and bytes of note text, one session is given at startup (newest approved first).
pub const DELIVERED_NOTES: usize = 40;
pub const DELIVERED_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum NoteKind {
    #[default]
    Decision,
    Fact,
    Note,
}

/// An approved note, or a proposal waiting to become one. A proposal is never edited: what a person approves is what was sent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Note {
    pub id: Uuid,
    /// One approved note per key: approving a proposal replaces the note that had its key.
    pub key: String,
    pub kind: NoteKind,
    pub text: String,
    /// The session that proposed it; `None` for a note a person wrote.
    #[serde(default)]
    pub session_id: Option<Uuid>,
    #[serde(default)]
    pub agent: Option<String>,
    /// The user that session (or the person who wrote the note) belongs to. `None` is the operator.
    #[serde(default)]
    pub user_id: Option<String>,
    /// Proposed by a session that had read untrusted content.
    #[serde(default)]
    pub tainted: bool,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub approved_at: Option<DateTime<Utc>>,
    /// `operator` or a user id.
    #[serde(default)]
    pub approved_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Revision {
    pub revision: u64,
    pub at: DateTime<Utc>,
    /// `operator` or a user id.
    pub by: String,
    /// `rules`, `note_added`, `note_approved` or `note_deleted`.
    pub action: String,
    #[serde(default)]
    pub note_id: Option<Uuid>,
    /// SHA-256 of the text involved.
    pub digest_sha256: String,
    /// The rules as they were set, for a `rules` revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Context {
    /// Goes up with every change to what sessions are given. A proposal alone does not change it.
    pub revision: u64,
    #[serde(default)]
    pub rules: String,
    #[serde(default)]
    pub notes: Vec<Note>,
    #[serde(default)]
    pub proposals: Vec<Note>,
    #[serde(default)]
    pub history: Vec<Revision>,
}

impl Context {
    fn revise(
        &mut self,
        by: Option<&str>,
        action: &str,
        note_id: Option<Uuid>,
        text: &str,
        now: DateTime<Utc>,
    ) {
        self.revision += 1;
        self.history.push(Revision {
            revision: self.revision,
            at: now,
            by: actor(by),
            action: action.into(),
            note_id,
            digest_sha256: digest(text),
            rules: (action == "rules").then(|| text.to_string()),
        });
        let excess = self.history.len().saturating_sub(MAX_HISTORY);
        self.history.drain(..excess);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CtxError {
    /// No such project, note or proposal, or the caller may not know whether there is one.
    NotFound(&'static str),
    Forbidden(String),
    Conflict(String),
    Invalid(String),
    Internal(String),
}

impl CtxError {
    pub fn message(&self) -> String {
        match self {
            CtxError::NotFound(what) => format!("{what} not found"),
            CtxError::Forbidden(m)
            | CtxError::Conflict(m)
            | CtxError::Invalid(m)
            | CtxError::Internal(m) => m.clone(),
        }
    }
}

impl From<CtxError> for ApiError {
    fn from(e: CtxError) -> Self {
        let message = e.message();
        match e {
            CtxError::NotFound(_) => ApiError::not_found(message),
            CtxError::Forbidden(_) => ApiError::forbidden(message),
            CtxError::Conflict(_) => ApiError::conflict(message),
            CtxError::Invalid(_) => ApiError::bad_request(message),
            CtxError::Internal(_) => ApiError::internal(message),
        }
    }
}

fn internal(e: impl std::fmt::Display) -> CtxError {
    CtxError::Internal(e.to_string())
}

fn digest(text: &str) -> String {
    hex::encode(sha2::Sha256::digest(text.as_bytes()))
}

fn actor(by: Option<&str>) -> String {
    by.unwrap_or("operator").to_string()
}

/// Characters that can make text look different to the person approving it from what a model reads.
fn deceptive(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
}

fn refuse_secret(text: &str) -> Result<(), CtxError> {
    let found = crate::l7::scan(text);
    if found.is_empty() {
        return Ok(());
    }
    Err(CtxError::Invalid(format!(
        "the text looks like it contains a secret ({}); project memory never stores credentials",
        found.join(", ")
    )))
}

/// A note is one line, so it cannot break out of the list it is shown in.
fn clean_note(text: &str) -> Result<String, CtxError> {
    let text = text.trim();
    if text.is_empty() || text.len() > MAX_NOTE_BYTES {
        return Err(CtxError::Invalid(format!(
            "a note must be 1 to {MAX_NOTE_BYTES} bytes"
        )));
    }
    if text.chars().any(|c| c.is_control() || deceptive(c)) {
        return Err(CtxError::Invalid(
            "a note is one line of plain text, without control or invisible characters".into(),
        ));
    }
    refuse_secret(text)?;
    Ok(text.to_string())
}

fn clean_rules(text: &str) -> Result<String, CtxError> {
    let text = text.trim();
    if text.len() > MAX_RULES_BYTES {
        return Err(CtxError::Invalid(format!(
            "rules may be at most {MAX_RULES_BYTES} bytes"
        )));
    }
    if text
        .chars()
        .any(|c| (c.is_control() && c != '\n' && c != '\t') || deceptive(c))
    {
        return Err(CtxError::Invalid(
            "rules must be plain text, without control or invisible characters".into(),
        ));
    }
    refuse_secret(text)?;
    Ok(text.to_string())
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_KEY_BYTES
        && key.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

fn new_note(key: Option<&str>, kind: NoteKind, text: &str) -> Result<Note, CtxError> {
    let id = Uuid::new_v4();
    let key = match key {
        Some(k) if valid_key(k) => k.to_string(),
        Some(_) => {
            return Err(CtxError::Invalid(format!(
                "a key is 1 to {MAX_KEY_BYTES} characters from [a-z0-9._-]"
            )))
        }
        None => id.to_string(),
    };
    Ok(Note {
        id,
        key,
        kind,
        text: clean_note(text)?,
        session_id: None,
        agent: None,
        user_id: None,
        tainted: false,
        created_at: Utc::now(),
        approved_at: None,
        approved_by: None,
    })
}

/// Make `note` an approved one, replacing the note that had its key.
fn approve(context: &mut Context, mut note: Note, by: Option<&str>) -> Result<Note, CtxError> {
    let replaces = context.notes.iter().any(|n| n.key == note.key);
    if !replaces && context.notes.len() >= MAX_NOTES {
        return Err(CtxError::Conflict(format!(
            "a project keeps at most {MAX_NOTES} notes; delete one first"
        )));
    }
    context.notes.retain(|n| n.key != note.key);
    note.approved_at = Some(Utc::now());
    note.approved_by = Some(actor(by));
    context.notes.push(note.clone());
    Ok(note)
}

/// Whether a session of `agent` for `user` belongs to this project now. A session with no user is the operator's.
pub fn session_has_access(project: &Project, agent: &str, user: Option<&str>) -> bool {
    project.agents.iter().any(|a| a == agent) && user.is_none_or(|u| project.has_user(u))
}

/// Whether this person may write notes and decide proposals. `None` is the operator.
fn may_decide(project: &Project, by: Option<&str>) -> bool {
    by.is_none_or(|u| {
        project.owner == u
            || project
                .members
                .iter()
                .any(|m| m.user_id == u && m.role == Role::Approver)
    })
}

/// Who is writing, or `NotFound` / `Forbidden`. Someone outside the project cannot tell it exists.
fn require_decider(project: &Project, by: Option<&str>) -> Result<(), CtxError> {
    if by.is_some_and(|u| !project.has_user(u)) {
        return Err(CtxError::NotFound("project"));
    }
    if !may_decide(project, by) {
        return Err(CtxError::Forbidden(
            "only the project's owner or an approver may do this".into(),
        ));
    }
    Ok(())
}

/// What a session sends with a proposal. Everything in it is untrusted.
pub struct Proposal<'a> {
    pub project_id: Uuid,
    pub session: &'a SessionRecord,
    pub key: Option<&'a str>,
    pub kind: NoteKind,
    pub text: &'a str,
}

/// Every method holds the project list's lock from the access check to the end of the write, so a change of members or agents
/// cannot slip in between.
impl ProjectStore {
    fn context_path(&self, id: Uuid) -> String {
        let path: PathBuf = self.dir.join("context").join(format!("{id}.json"));
        path.to_string_lossy().into_owned()
    }

    /// Count one lookup or refusal; `false` once the session has had [`SESSION_REQUESTS`]. Kept in memory.
    fn count_request(&self, session: Uuid) -> bool {
        let mut counts = self
            .session_requests
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let n = counts.entry(session).or_default();
        *n = n.saturating_add(1);
        *n <= SESSION_REQUESTS
    }

    async fn load_context(&self, id: Uuid) -> Result<Context, CtxError> {
        crate::fs_checked!(self.context_path(id), internal(BAD_PATH), |path| {
            match tokio::fs::read(path).await {
                Ok(raw) => serde_json::from_slice(&raw).map_err(internal),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Context::default()),
                Err(e) => Err(internal(e)),
            }
        })
    }

    async fn save_context(&self, id: Uuid, context: &Context) -> Result<(), CtxError> {
        let body = serde_json::to_vec(context).map_err(internal)?;
        crate::fs_checked!(self.context_path(id), internal(BAD_PATH), |path| {
            if let Some(parent) = std::path::Path::new(&path).parent() {
                tokio::fs::create_dir_all(parent).await.map_err(internal)?;
            }
            atomic_write(&path, &body).await.map_err(internal)
        })
    }

    pub(crate) async fn delete_context(&self, id: Uuid) -> std::io::Result<()> {
        crate::fs_checked!(
            self.context_path(id),
            std::io::Error::other(BAD_PATH),
            |path| {
                match tokio::fs::remove_file(path).await {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
                    _ => Ok(()),
                }
            }
        )
    }

    /// The project and its context, for the operator (`None`) or one of its users.
    pub async fn context(
        &self,
        id: Uuid,
        viewer: Option<&str>,
    ) -> Result<(Project, Context), CtxError> {
        let items = self.items.lock().await;
        let project = items
            .iter()
            .find(|p| p.id == id && viewer.is_none_or(|u| p.has_user(u)))
            .ok_or(CtxError::NotFound("project"))?;
        Ok((project.clone(), self.load_context(id).await?))
    }

    /// The context a session may be given, or `None` if it has no access to that project now.
    pub async fn context_for(
        &self,
        id: Uuid,
        agent: &str,
        user: Option<&str>,
    ) -> Result<Option<(Project, Context)>, CtxError> {
        let items = self.items.lock().await;
        let Some(project) = items
            .iter()
            .find(|p| p.id == id && session_has_access(p, agent, user))
        else {
            return Ok(None);
        };
        Ok(Some((project.clone(), self.load_context(id).await?)))
    }

    /// Replace the rules. `revision` must be the current one, so two people cannot overwrite each other unseen.
    pub async fn set_rules(&self, id: Uuid, revision: u64, rules: &str) -> Result<u64, CtxError> {
        let rules = clean_rules(rules)?;
        let items = self.items.lock().await;
        if !items.iter().any(|p| p.id == id) {
            return Err(CtxError::NotFound("project"));
        }
        let mut context = self.load_context(id).await?;
        if context.revision != revision {
            return Err(CtxError::Conflict(format!(
                "the project context is at revision {}, not {revision}",
                context.revision
            )));
        }
        context.rules.clone_from(&rules);
        context.revise(None, "rules", None, &rules, Utc::now());
        self.save_context(id, &context).await?;
        Ok(context.revision)
    }

    /// A note a person writes: it needs no approval.
    pub async fn add_note(
        &self,
        id: Uuid,
        by: Option<&str>,
        key: Option<&str>,
        kind: NoteKind,
        text: &str,
    ) -> Result<Note, CtxError> {
        let items = self.items.lock().await;
        let project = items
            .iter()
            .find(|p| p.id == id)
            .ok_or(CtxError::NotFound("project"))?;
        require_decider(project, by)?;
        let mut note = new_note(key, kind, text)?;
        note.user_id = by.map(str::to_string);
        let mut context = self.load_context(id).await?;
        let note = approve(&mut context, note, by)?;
        context.revise(by, "note_added", Some(note.id), &note.text, Utc::now());
        self.save_context(id, &context).await?;
        Ok(note)
    }

    pub async fn delete_note(
        &self,
        id: Uuid,
        by: Option<&str>,
        note_id: Uuid,
    ) -> Result<Note, CtxError> {
        let items = self.items.lock().await;
        let project = items
            .iter()
            .find(|p| p.id == id)
            .ok_or(CtxError::NotFound("project"))?;
        require_decider(project, by)?;
        let mut context = self.load_context(id).await?;
        let at = context
            .notes
            .iter()
            .position(|n| n.id == note_id)
            .ok_or(CtxError::NotFound("note"))?;
        let note = context.notes.remove(at);
        context.revise(by, "note_deleted", Some(note.id), &note.text, Utc::now());
        self.save_context(id, &context).await?;
        Ok(note)
    }

    /// Queue what a session proposes. It is not part of the context until a person approves it.
    pub async fn propose(&self, proposal: Proposal<'_>) -> Result<Note, CtxError> {
        let session = proposal.session;
        let user = session.user_id.as_deref();
        let items = self.items.lock().await;
        let project = items
            .iter()
            .find(|p| p.id == proposal.project_id)
            .filter(|p| session_has_access(p, &session.agent, user))
            .ok_or_else(|| {
                CtxError::Forbidden("the session no longer has access to the project".into())
            })?;
        let mut note = new_note(proposal.key, proposal.kind, proposal.text)?;
        note.session_id = Some(session.id);
        note.agent = Some(session.agent.clone());
        note.user_id = session.user_id.clone();
        note.tainted = !session.tainted_by.is_empty();
        let mut context = self.load_context(project.id).await?;
        if context.proposals.len() >= MAX_PROPOSALS {
            return Err(CtxError::Conflict(format!(
                "the project already has {MAX_PROPOSALS} proposals waiting"
            )));
        }
        context.proposals.push(note.clone());
        self.save_context(project.id, &context).await?;
        Ok(note)
    }

    /// A person approves or rejects a proposal. Approving rechecks that the person may decide and that whoever proposed it still
    /// has access; rejecting removes the text.
    pub async fn decide(
        &self,
        id: Uuid,
        proposal_id: Uuid,
        by: Option<&str>,
        accept: bool,
    ) -> Result<Note, CtxError> {
        let items = self.items.lock().await;
        let project = items
            .iter()
            .find(|p| p.id == id)
            .ok_or(CtxError::NotFound("project"))?;
        require_decider(project, by)?;
        let mut context = self.load_context(id).await?;
        let at = context
            .proposals
            .iter()
            .position(|n| n.id == proposal_id)
            .ok_or(CtxError::NotFound("proposal"))?;
        let mut note = context.proposals.remove(at);
        if accept {
            let still = note
                .agent
                .as_deref()
                .is_some_and(|a| session_has_access(project, a, note.user_id.as_deref()));
            if !still {
                return Err(CtxError::Conflict(
                    "whoever proposed this no longer has access to the project; reject it".into(),
                ));
            }
            note = approve(&mut context, note, by)?;
            context.revise(by, "note_approved", Some(note.id), &note.text, Utc::now());
        }
        self.save_context(id, &context).await?;
        Ok(note)
    }
}

// ---- sessions --------------------------------------------------------------------------------------------------

async fn journal(
    state: &AppState,
    session: Option<Uuid>,
    phase: AuditPhase,
    action: &str,
    project: Option<String>,
    detail: Value,
) {
    if let Err(error) = state
        .store
        .audit
        .append(session, phase, action, project, detail)
        .await
    {
        tracing::error!(%error, action, "failed to write project context audit entry");
    }
}

/// The project a new session is pinned to: the one its agent is in, if its user (when it has one) is one of that project's people.
/// A delegated session gets one only if its parent is pinned to the same project, so context never travels back to another one.
pub async fn launch_project(
    state: &AppState,
    session_id: Uuid,
    agent: &str,
    user: Option<&str>,
    parent: Option<Uuid>,
) -> Option<Uuid> {
    let project = state.store.projects.project_of(agent).await?;
    let reason = if user.is_some_and(|u| !project.has_user(u)) {
        "the session's user is not a member"
    } else if let Some(parent) = parent {
        let parent = state.store.get_session(parent).await;
        if parent.is_some_and(|p| p.project_id == Some(project.id)) {
            return Some(project.id);
        }
        "delegated from a session outside the project"
    } else {
        return Some(project.id);
    };
    journal(
        state,
        Some(session_id),
        AuditPhase::Denied,
        "project.context.withheld",
        Some(project.name.clone()),
        json!({ "project_id": project.id, "agent": agent, "user_id": user, "reason": reason }),
    )
    .await;
    None
}

/// What goes to the worker as `project` in the run request: rules, and approved notes marked as notes. Proposals never do.
/// `None` if the session is in no project or has lost access since it was admitted. A store that cannot be read is an error:
/// a session must not start without rules it should have had.
pub async fn context_for_session(
    state: &AppState,
    session: &SessionRecord,
) -> anyhow::Result<Option<Value>> {
    let Some(project_id) = session.project_id else {
        return Ok(None);
    };
    let found = state
        .store
        .projects
        .context_for(project_id, &session.agent, session.user_id.as_deref())
        .await
        .map_err(|e| anyhow::anyhow!("reading the project context: {}", e.message()))?;
    let Some((project, context)) = found else {
        return Ok(None);
    };
    let mut newest: Vec<&Note> = context.notes.iter().collect();
    newest.sort_by_key(|n| std::cmp::Reverse(n.approved_at));
    let mut used = 0;
    let notes: Vec<Value> = newest
        .iter()
        .take(DELIVERED_NOTES)
        .take_while(|n| {
            used += n.text.len();
            used <= DELIVERED_BYTES
        })
        .map(|n| json!({ "key": n.key, "kind": n.kind, "text": n.text, "tainted": n.tainted }))
        .collect();
    journal(
        state,
        Some(session.id),
        AuditPhase::Performed,
        "project.context.delivered",
        Some(project.name.clone()),
        json!({ "project_id": project.id, "revision": context.revision, "notes": notes.len(), "user_id": session.user_id }),
    )
    .await;
    Ok(Some(json!({
        "id": project.id,
        "name": project.name,
        "revision": context.revision,
        "rules": context.rules,
        "preferred_models": project.preferred_models,
        "branch_strategy": project.branch_strategy,
        "allowed_tools": project.allowed_tools,
        "omitted_notes": context.notes.len() - notes.len(),
        "notes": notes,
    })))
}

/// An agent's `project.propose` event. The answer is a `host.project.proposed` or `host.project.proposal_refused` event
/// (`host.*` cannot come from a sandbox). A refusal says why and never repeats the text.
pub async fn record_proposal(state: &AppState, session_id: Uuid, data: &Value) {
    // Read the record afresh: the count and the taint may have moved since this batch of events was fetched.
    let Some(session) = state.store.get_session(session_id).await else {
        return;
    };
    let outcome = async {
        let project_id = session
            .project_id
            .ok_or_else(|| CtxError::Forbidden("the session is in no project".into()))?;
        if session.shadow {
            return Err(CtxError::Forbidden("a shadow run cannot write".into()));
        }
        if session.project_proposals >= PROPOSALS_PER_SESSION {
            return Err(CtxError::Conflict(format!(
                "a session may propose at most {PROPOSALS_PER_SESSION} notes"
            )));
        }
        let text = data.get("text").and_then(Value::as_str).unwrap_or_default();
        let key = match data.get("key") {
            None | Some(Value::Null) => None,
            Some(v) => Some(v.as_str().unwrap_or_default()),
        };
        let kind = match data.get("kind") {
            None | Some(Value::Null) => NoteKind::default(),
            Some(v) => serde_json::from_value(v.clone())
                .map_err(|_| CtxError::Invalid("kind must be decision, fact or note".into()))?,
        };
        state
            .store
            .projects
            .propose(Proposal {
                project_id,
                session: &session,
                key,
                kind,
                text,
            })
            .await
    }
    .await;
    let (kind, event, phase, action, detail) = match outcome {
        Ok(note) => {
            if let Err(error) = state
                .store
                .update_session(session.id, |s| s.project_proposals += 1)
                .await
            {
                tracing::error!(%error, "a session's proposal count was not saved");
            }
            (
                "host.project.proposed",
                json!({ "proposal_id": note.id, "key": note.key }),
                AuditPhase::Planned,
                "project.memory.proposed",
                json!({ "project_id": session.project_id, "proposal_id": note.id, "key": note.key, "digest_sha256": digest(&note.text), "tainted": note.tainted, "agent": session.agent, "user_id": session.user_id }),
            )
        }
        Err(why) => (
            "host.project.proposal_refused",
            json!({ "reason": why.message() }),
            AuditPhase::Denied,
            "project.memory.proposal_refused",
            json!({ "project_id": session.project_id, "reason": why.message(), "agent": session.agent, "user_id": session.user_id }),
        ),
    };
    let journaled =
        kind == "host.project.proposed" || state.store.projects.count_request(session.id);
    let _ = state.store.append_event(session.id, kind, event).await;
    if journaled {
        journal(state, Some(session.id), phase, action, None, detail).await;
    }
}

/// `GET /v1/project/notes/{key}` on the broker: a running session reads one approved note of **its own** project by key. The
/// session cannot name a project. Every miss looks the same.
pub(crate) async fn lookup(
    State(state): State<Arc<AppState>>,
    MaybePeer(peer): MaybePeer,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Response {
    let refuse = |status: StatusCode, message: String| {
        (status, Json(json!({ "error": message }))).into_response()
    };
    let session = match crate::egress::authenticate_session(&state, &headers).await {
        Ok(session) => session,
        Err((status, message)) => return refuse(status, message),
    };
    if let Err((status, message)) =
        crate::egress::require_session_source(&state, &session, peer).await
    {
        return refuse(status, message);
    }
    if session.agent_paused_reason.is_some()
        || state.store.halt.blocked(&session.agent).await.is_some()
    {
        return refuse(StatusCode::LOCKED, "the agent is stopped".into());
    }
    if !state.store.projects.count_request(session.id) {
        return refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "this session has used up its project lookups".into(),
        );
    }
    let found = match session.project_id.filter(|_| valid_key(&key)) {
        Some(id) => match state
            .store
            .projects
            .context_for(id, &session.agent, session.user_id.as_deref())
            .await
        {
            Ok(found) => found.and_then(|(_, c)| c.notes.into_iter().find(|n| n.key == key)),
            Err(error) => {
                tracing::error!(error = %error.message(), "project context lookup failed");
                return refuse(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "project memory is unavailable".into(),
                );
            }
        },
        None => None,
    };
    let (phase, note_id) = match &found {
        Some(n) => (AuditPhase::Performed, Some(n.id)),
        None => (AuditPhase::Denied, None),
    };
    journal(
        &state,
        Some(session.id),
        phase,
        "project.memory.lookup",
        None,
        json!({ "project_id": session.project_id, "note_id": note_id }),
    )
    .await;
    match found {
        Some(n) => {
            Json(json!({ "key": n.key, "kind": n.kind, "text": n.text, "tainted": n.tainted }))
                .into_response()
        }
        None => refuse(StatusCode::NOT_FOUND, "no such note".into()),
    }
}

// ---- HTTP -----------------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RulesRequest {
    revision: u64,
    rules: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NoteRequest {
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    kind: NoteKind,
    text: String,
}

async fn decided(
    state: &AppState,
    project_id: Uuid,
    note: &Note,
    phase: AuditPhase,
    action: &str,
    by: Option<&str>,
) {
    journal(
        state,
        note.session_id,
        phase,
        action,
        None,
        json!({ "project_id": project_id, "note_id": note.id, "key": note.key, "digest_sha256": digest(&note.text), "by": actor(by) }),
    )
    .await;
}

/// `GET /v1/projects/{id}/context`: rules, notes, waiting proposals and revisions. The operator, or a user of the project.
pub(crate) async fn get_context(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Value>> {
    let (project, context) = state.store.projects.context(id, principal.user()).await?;
    let may_decide = may_decide(&project, principal.user());
    // Each proposal says which note approving it would replace.
    let proposals: Vec<Value> = context
        .proposals
        .iter()
        .map(|p| {
            let mut v = json!(p);
            v["replaces"] = json!(context.notes.iter().find(|n| n.key == p.key));
            v
        })
        .collect();
    Ok(Json(json!({
        "project_id": project.id,
        "revision": context.revision,
        "rules": context.rules,
        "notes": context.notes,
        "proposals": proposals,
        "history": context.history,
        "may_decide": may_decide,
    })))
}

/// `PUT /v1/projects/{id}/context`: replace the rules (operator only).
pub(crate) async fn put_rules(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Json(req): Json<RulesRequest>,
) -> ApiResult<Json<Value>> {
    let revision = state
        .store
        .projects
        .set_rules(id, req.revision, &req.rules)
        .await?;
    journal(
        &state,
        None,
        AuditPhase::Performed,
        "project.rules.updated",
        None,
        json!({ "project_id": id, "revision": revision, "digest_sha256": digest(req.rules.trim()) }),
    )
    .await;
    Ok(Json(json!({ "revision": revision })))
}

/// `POST /v1/projects/{id}/notes`: a person writes a note.
pub(crate) async fn add_note(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<Uuid>,
    Json(req): Json<NoteRequest>,
) -> ApiResult<(StatusCode, Json<Note>)> {
    let by = principal.user();
    let note = state
        .store
        .projects
        .add_note(id, by, req.key.as_deref(), req.kind, &req.text)
        .await?;
    decided(
        &state,
        id,
        &note,
        AuditPhase::Performed,
        "project.memory.added",
        by,
    )
    .await;
    Ok((StatusCode::CREATED, Json(note)))
}

/// `DELETE /v1/projects/{id}/notes/{note}`.
pub(crate) async fn delete_note(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, note_id)): Path<(Uuid, Uuid)>,
) -> ApiResult<StatusCode> {
    let by = principal.user();
    let note = state.store.projects.delete_note(id, by, note_id).await?;
    decided(
        &state,
        id,
        &note,
        AuditPhase::Performed,
        "project.memory.deleted",
        by,
    )
    .await;
    Ok(StatusCode::NO_CONTENT)
}

async fn decide_route(
    state: &AppState,
    principal: &Principal,
    id: Uuid,
    proposal: Uuid,
    accept: bool,
) -> ApiResult<Json<Note>> {
    let by = principal.user();
    let note = state
        .store
        .projects
        .decide(id, proposal, by, accept)
        .await?;
    let (phase, action) = if accept {
        (AuditPhase::Approved, "project.memory.approved")
    } else {
        (AuditPhase::Denied, "project.memory.rejected")
    };
    decided(state, id, &note, phase, action, by).await;
    Ok(Json(note))
}

/// `POST /v1/projects/{id}/proposals/{proposal}/approve`.
pub(crate) async fn approve_proposal(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, proposal)): Path<(Uuid, Uuid)>,
) -> ApiResult<Json<Note>> {
    decide_route(&state, &principal, id, proposal, true).await
}

/// `POST /v1/projects/{id}/proposals/{proposal}/reject`.
pub(crate) async fn reject_proposal(
    State(state): State<Arc<AppState>>,
    Extension(principal): Extension<Principal>,
    Path((id, proposal)): Path<(Uuid, Uuid)>,
) -> ApiResult<Json<Note>> {
    decide_route(&state, &principal, id, proposal, false).await
}
