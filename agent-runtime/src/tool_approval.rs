// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Holding one tool call until a person decides it.
//!
//! The call is held by the host: the decision goes to whoever is waiting here, never to the agent as a steer. Each call
//! needs its own decision; nothing is remembered. An approval that is denied, expires, or outlives its session refuses.
//!
//! The arguments are shown to the approver in the approval's `preview`, which is kept only while it is pending and never
//! reaches the audit journal, a webhook, a push relay or the second-opinion reviewer. The journal gets their digest.

use crate::{
    model::{ApprovalKind, ApprovalRecord, ApprovalStatus, SessionRecord},
    preview::Preview,
    AppState,
};
use axum::http::StatusCode;
use serde_json::{json, Value};

/// Calls of one session that may wait for a person at once, so an agent cannot flood the queue.
const MAX_PENDING: usize = 8;

/// What the person is asked.
pub(crate) struct ToolAsk {
    /// Short machine-readable target, for lists and notices (`files/delete_file`).
    pub subject: String,
    /// Journaled and sent with notices: names and digests only, never argument values.
    pub planned: Value,
    /// The generic sentence a notice carries.
    pub prompt: String,
    pub preview: Preview,
}

/// Opens a `tool` approval and waits for it. `Ok` only when a person approved it.
pub(crate) async fn hold(
    state: &AppState,
    session: &SessionRecord,
    ask: ToolAsk,
) -> Result<uuid::Uuid, (StatusCode, String)> {
    // Without the agent's manifest there is no knowing how long this agent's approvals wait: refuse.
    let Ok(agent) = state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
    else {
        return Err((
            StatusCode::FORBIDDEN,
            "the agent version could not be read, so the call cannot be put to a person".into(),
        ));
    };
    let mut planned = ask.planned;
    planned["preview_sha256"] = json!(ask.preview.sha256());
    planned["scopes"] = json!(["once"]);
    let record = ApprovalRecord {
        id: uuid::Uuid::new_v4(),
        session_id: session.id,
        kind: ApprovalKind::Tool,
        subject: Some(ask.subject.clone()),
        planned_action: Some(planned),
        prompt: ask.prompt,
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: chrono::Utc::now(),
        decided_at: None,
        source_seq: None,
        grant_scope: None,
        preview: Some(ask.preview.to_value()),
        broker_held: true,
        apply_error: None,
        decided_by: None,
    };
    let opened = state
        .store
        .open_tool_approval(record.clone(), MAX_PENDING)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("failed to open approval: {e}"),
            )
        })?;
    if !opened {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            format!("{MAX_PENDING} tool calls of this session already wait for a person"),
        ));
    }
    crate::app::audit_approval_planned(state, &record).await;
    crate::egress::wait_for_decision(
        state,
        session,
        &record,
        crate::egress::approval_timeout(&agent.manifest),
        &ask.subject,
        &format!("{} was denied by an operator", ask.subject),
        &format!("approval for {} expired", ask.subject),
    )
    .await?;
    Ok(record.id)
}
