// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Reminders for approvals nobody has decided.
//!
//! An approval that sits unseen holds an agent up until it times out. When `ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS`
//! is set (60 to 604800), each approval still pending after that long is announced once more: a signed
//! `approval.reminder` event to the approval webhook (the same body as the first notice, marked `reminder`) and one plain
//! line to Slack, Teams and Telegram. It never decides, reassigns or cancels anything; the approval's own timeout still
//! applies. Which approvals were reminded is kept in memory, so a restart can remind a still-pending one a second time.

use crate::{
    audit::AuditPhase,
    model::{ApprovalRecord, ApprovalStatus},
    AppState,
};
use chrono::{DateTime, Duration as Age, Utc};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc, time::Duration};
use uuid::Uuid;

const MIN_SECONDS: i64 = 60;
const MAX_SECONDS: i64 = 604_800;

/// How long an approval may stay pending before it is reminded, or `None` when reminders are off or the setting is unusable.
pub fn after() -> Option<Age> {
    let seconds: i64 = std::env::var("ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS")
        .ok()?
        .trim()
        .parse()
        .ok()?;
    (MIN_SECONDS..=MAX_SECONDS)
        .contains(&seconds)
        .then(|| Age::seconds(seconds))
}

/// The pending approvals that have waited at least `after` and were not reminded yet, oldest first.
pub fn due(
    approvals: &[ApprovalRecord],
    now: DateTime<Utc>,
    after: Age,
    reminded: &HashSet<Uuid>,
) -> Vec<ApprovalRecord> {
    let mut out: Vec<_> = approvals
        .iter()
        .filter(|a| {
            a.status == ApprovalStatus::Pending
                && !reminded.contains(&a.id)
                && now - a.created_at >= after
        })
        .cloned()
        .collect();
    out.sort_by_key(|a| a.created_at);
    out
}

/// The webhook body of a reminder: the first notice's body, marked as a reminder with how long it has waited.
pub fn reminder_payload(
    record: &ApprovalRecord,
    agent: Option<&str>,
    user_id: Option<&str>,
    waited_minutes: i64,
) -> Vec<u8> {
    let mut value: Value =
        serde_json::from_slice(&crate::notify::payload(record, agent, user_id)).unwrap_or_default();
    value["event"] = json!("approval.reminder");
    value["reminder"] = json!({ "waiting_minutes": waited_minutes });
    serde_json::to_vec(&value).unwrap_or_default()
}

/// One line for a chat.
pub fn reminder_text(record: &ApprovalRecord, agent: Option<&str>, waited_minutes: i64) -> String {
    format!(
        "Still waiting: a {} approval from {} ({}) has been pending {} minutes. Decide it in the console or on your signed-in phone.",
        record.kind.as_str(),
        agent.unwrap_or("an agent"),
        record.subject.as_deref().unwrap_or("no subject"),
        waited_minutes,
    )
}

async fn remind(state: &AppState, record: &ApprovalRecord, now: DateTime<Utc>) {
    let session = state.store.get_session(record.session_id).await;
    let agent = session.as_ref().map(|s| s.agent.clone());
    let waited = (now - record.created_at).num_minutes();
    let _ = state
        .store
        .audit
        .append(
            Some(record.session_id),
            AuditPhase::Performed,
            "approval.reminder",
            record.subject.clone(),
            json!({"approval_id": record.id, "waiting_minutes": waited}),
        )
        .await;
    if let Some(chat) =
        crate::chatops::notice_text(state, reminder_text(record, agent.as_deref(), waited))
    {
        chat.await;
    }
    let Some(webhook) = state.config.approval_webhook.clone() else {
        return;
    };
    let body = reminder_payload(
        record,
        agent.as_deref(),
        session.as_ref().and_then(|s| s.user_id.as_deref()),
        waited,
    );
    if let Err(error) = crate::notify::deliver_event(
        &state.egress_http,
        &webhook,
        "approval.reminder",
        &body,
        &[Duration::from_secs(1), Duration::from_secs(4)],
    )
    .await
    {
        tracing::warn!(%error, approval_id = %record.id, "approval reminder failed");
        let _ = state
            .store
            .audit
            .append(
                Some(record.session_id),
                AuditPhase::Failed,
                "approval.reminder_notify",
                record.subject.clone(),
                json!({"approval_id": record.id, "error": error.to_string()}),
            )
            .await;
    }
}

/// Remind everything that is due now; returns how many were reminded.
pub async fn sweep(
    state: &AppState,
    after: Age,
    reminded: &mut HashSet<Uuid>,
    now: DateTime<Utc>,
) -> usize {
    let approvals = state.store.list_approvals().await;
    // forget the ones that are decided, so the set cannot grow without bound
    reminded.retain(|id| {
        approvals
            .iter()
            .any(|a| a.id == *id && a.status == ApprovalStatus::Pending)
    });
    let list = due(&approvals, now, after, reminded);
    for record in &list {
        reminded.insert(record.id);
        remind(state, record, now).await;
    }
    list.len()
}

pub async fn reminder_loop(state: Arc<AppState>) {
    let Some(after) = after() else { return };
    let mut reminded = HashSet::new();
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    loop {
        tick.tick().await;
        let sent = sweep(&state, after, &mut reminded, Utc::now()).await;
        if sent > 0 {
            tracing::info!(sent, "approval reminders sent");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn approval(minutes_old: i64, status: ApprovalStatus) -> ApprovalRecord {
        let now = Utc::now();
        serde_json::from_value(json!({
            "id": Uuid::new_v4(), "session_id": Uuid::new_v4(), "kind": "egress", "subject": "api.example.com",
            "prompt": "Allow it?", "status": status, "created_at": now - Age::minutes(minutes_old),
        }))
        .unwrap()
    }

    #[test]
    fn only_old_pending_approvals_that_were_not_reminded_are_due() {
        let now = Utc::now();
        let old = approval(30, ApprovalStatus::Pending);
        let older = approval(60, ApprovalStatus::Pending);
        let fresh = approval(2, ApprovalStatus::Pending);
        let decided = approval(90, ApprovalStatus::Approved);
        let already = approval(45, ApprovalStatus::Pending);
        let all = [old.clone(), fresh, decided, already.clone(), older.clone()];
        let reminded = HashSet::from([already.id]);
        let ids: Vec<_> = due(&all, now, Age::minutes(15), &reminded)
            .iter()
            .map(|a| a.id)
            .collect();
        assert_eq!(ids, vec![older.id, old.id], "oldest first");
    }

    #[test]
    fn the_reminder_body_is_the_notice_marked_as_a_reminder() {
        let a = approval(30, ApprovalStatus::Pending);
        let v: Value =
            serde_json::from_slice(&reminder_payload(&a, Some("triage"), None, 30)).unwrap();
        assert_eq!(v["event"], "approval.reminder");
        assert_eq!(v["reminder"]["waiting_minutes"], 30);
        assert_eq!(v["approval"]["agent"], "triage");
        assert!(v["ui"]["actions"].is_array(), "it still says how to decide");
        let text = reminder_text(&a, Some("triage"), 30);
        assert!(
            text.contains("triage")
                && text.contains("30 minutes")
                && text.contains("api.example.com")
        );
    }

    #[test]
    fn the_setting_is_off_unless_it_is_a_sane_number_of_seconds() {
        for (value, expect) in [
            ("900", Some(900)),
            ("59", None),
            ("604801", None),
            ("abc", None),
            ("", None),
        ] {
            std::env::set_var("ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS", value);
            assert_eq!(after().map(|a| a.num_seconds()), expect, "{value}");
        }
        std::env::remove_var("ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS");
        assert_eq!(after(), None);
    }
}
