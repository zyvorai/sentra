// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Escalation for approvals nobody has decided: an ordered chain of stages, each off unless configured, each run at most once
//! per approval.
//!
//! 1. Reminder, `ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS` (60 to 604800): a signed `approval.reminder` event to the approval
//!    webhook (the first notice's body, marked `reminder`) and one plain line to Slack, Teams and Telegram.
//! 2. Second approver, `ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS` (60 to 604800): a signed `approval.escalated` event to
//!    `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK` (+ `_SECRET`, required with it; same scheme as the approval webhook) and/or a plain
//!    line to `ZYVOR_AGENT_ESCALATE_SLACK_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TEAMS_WEBHOOK`, `ZYVOR_AGENT_ESCALATE_TELEGRAM_CHAT_ID`.
//!    It only tells someone else. They decide through the same `POST /v1/approvals/{id}` with their own credentials, under the
//!    same rules as the first approver; an approval that needs a phone signature still needs it. When an escalation is due the
//!    reminder, if it has not fired, is skipped (the escalation says the same and more).
//! 3. Auto-deny, `ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS` (60 to 604800, strictly greater than the escalate delay when both
//!    are set): a still-pending approval is closed as `denied` with `decided_by = policy:auto-deny`, through the store's own
//!    `transition_approval`, so a person's decision and this one cannot both win: whichever reaches the store first stands.
//!    Nothing is ever auto-approved. Only approvals the egress broker holds (`broker_held`: egress, send, purchase and
//!    model-call holds) of a running session are auto-denied, because their waiter reads the status and refuses the request.
//!    Left alone: agent-initiated approvals (the agent would have to be steered with the denial), changesets (a denial must settle
//!    the changeset on FluxVM), approvals of a session that ended (they expire on their own), and approvals that need a phone
//!    signature (`merion_mode`, `ZYVOR_AGENT_REQUIRE_DEVICE_SIGNATURE`, or a credential that asks for it).
//!
//! Each stage is journaled (`approval.reminder`, `approval.escalated`, `approval.auto_denied`) with ids and ages only. At startup
//! the journal is read once so a restart does not repeat a reminder or an escalation already sent; if the journal cannot be
//! read, they may be sent again. A webhook that fails is journaled as `approval.reminder_notify` / `approval.escalate_notify`.

use crate::{
    audit::AuditPhase,
    model::{ApprovalKind, ApprovalRecord, ApprovalStatus, SessionStatus},
    notify::ApprovalWebhook,
    AppState,
};
use chrono::{DateTime, Duration as Age, Utc};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc, time::Duration};
use uuid::Uuid;

const MIN_SECONDS: i64 = 60;
const MAX_SECONDS: i64 = 604_800;
/// `decided_by` of an approval this module denied.
pub const AUTO_DENY_BY: &str = "policy:auto-deny";
const RETRY: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];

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

/// A stage's delay from `name`: `Ok(None)` when unset, an error when it is set but not 60..=604800 seconds.
fn strict_seconds(name: &str) -> Result<Option<Age>, String> {
    let Some(raw) = std::env::var(name).ok().filter(|v| !v.trim().is_empty()) else {
        return Ok(None);
    };
    match raw.trim().parse::<i64>() {
        Ok(n) if (MIN_SECONDS..=MAX_SECONDS).contains(&n) => Ok(Some(Age::seconds(n))),
        _ => Err(format!(
            "{name} must be a whole number of seconds from {MIN_SECONDS} to {MAX_SECONDS}"
        )),
    }
}

/// The stages in order of time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stage {
    Remind,
    Escalate,
    AutoDeny,
}

/// The configured delays; a `None` stage is off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Schedule {
    pub remind: Option<Age>,
    pub escalate: Option<Age>,
    pub auto_deny: Option<Age>,
}

impl Schedule {
    /// Check the delays against each other: auto-deny must come strictly after the second approver was told.
    pub fn new(
        remind: Option<Age>,
        escalate: Option<Age>,
        auto_deny: Option<Age>,
    ) -> Result<Self, String> {
        if let (Some(e), Some(d)) = (escalate, auto_deny) {
            if d <= e {
                return Err("ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS must be greater than ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS".into());
            }
        }
        Ok(Self {
            remind,
            escalate,
            auto_deny,
        })
    }

    /// Read the three settings. An unusable escalate or auto-deny value is an error (the caller refuses to start), never a
    /// silent "off", because a person who set it expects it; the older reminder setting keeps its lenient reading.
    pub fn from_env() -> Result<Self, String> {
        let schedule = Self::new(
            after(),
            strict_seconds("ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS")?,
            strict_seconds("ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS")?,
        )?;
        // the second webhook, when set, must be complete and valid whether or not escalation is on
        escalate_webhook()?;
        Ok(schedule)
    }

    pub fn is_off(&self) -> bool {
        self.remind.is_none() && self.escalate.is_none() && self.auto_deny.is_none()
    }
}

/// The second approver's webhook, from `ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK` and `_SECRET` (the secret is required with it).
pub fn escalate_webhook() -> Result<Option<ApprovalWebhook>, String> {
    let get = |n: &str| std::env::var(n).ok().filter(|v| !v.trim().is_empty());
    let Some(url) = get("ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK") else {
        return Ok(None);
    };
    let ok = url::Url::parse(&url).is_ok_and(|u| {
        u.scheme() == "https"
            || (u.scheme() == "http"
                && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    });
    if !ok {
        return Err(
            "ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK must be an https URL (http only for loopback)"
                .into(),
        );
    }
    let secret = get("ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET").ok_or(
        "ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET is required when ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK is set",
    )?;
    Ok(Some(ApprovalWebhook { url, secret }))
}

/// Which stages already ran, so each runs once per approval.
#[derive(Debug, Default)]
pub struct Done {
    pub reminded: HashSet<Uuid>,
    pub escalated: HashSet<Uuid>,
}

/// What is due now: for each still-pending approval, oldest first, the stage to run. At most one stage per approval per pass,
/// the latest that is due: an approval already past its auto-deny delay is auto-denied without being reminded or escalated first,
/// one past its escalate delay is escalated without a reminder. Decided approvals are never due. Auto-deny needs no `Done`
/// entry: closing the approval is what makes it once-only.
pub fn plan(
    approvals: &[ApprovalRecord],
    now: DateTime<Utc>,
    schedule: &Schedule,
    done: &Done,
) -> Vec<(Stage, ApprovalRecord)> {
    let reached =
        |a: &ApprovalRecord, delay: Option<Age>| delay.is_some_and(|d| now - a.created_at >= d);
    let mut out: Vec<(Stage, ApprovalRecord)> = approvals
        .iter()
        .filter(|a| a.status == ApprovalStatus::Pending)
        .filter_map(|a| {
            let stage = if reached(a, schedule.auto_deny) {
                Stage::AutoDeny
            } else if reached(a, schedule.escalate) {
                if done.escalated.contains(&a.id) {
                    return None;
                }
                Stage::Escalate
            } else if reached(a, schedule.remind) {
                if done.reminded.contains(&a.id) {
                    return None;
                }
                Stage::Remind
            } else {
                return None;
            };
            Some((stage, a.clone()))
        })
        .collect();
    out.sort_by_key(|(_, a)| a.created_at);
    out
}

/// May this approval be closed as denied by the auto-deny stage? Only a running session's broker-held approval that does not
/// need a phone signature (`phone_required`). Everything else is left to a person or to its own timeout.
pub fn auto_deniable(
    record: &ApprovalRecord,
    session: Option<SessionStatus>,
    phone_required: bool,
) -> bool {
    record.status == ApprovalStatus::Pending
        && record.broker_held
        && record.kind != ApprovalKind::Changeset
        && session == Some(SessionStatus::Running)
        && !phone_required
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

/// The webhook body for the second approver: the first notice's body (so the same decide path and actions), marked as an
/// escalation. `phone_signature_required` tells the receiver a console or chat decision will not be enough;
/// `auto_deny_in_minutes` is how long is left before the approval is denied, when it will be.
pub fn escalation_payload(
    record: &ApprovalRecord,
    agent: Option<&str>,
    user_id: Option<&str>,
    waited_minutes: i64,
    phone_signature_required: bool,
    auto_deny_in_minutes: Option<i64>,
) -> Vec<u8> {
    let mut value: Value =
        serde_json::from_slice(&crate::notify::payload(record, agent, user_id)).unwrap_or_default();
    value["event"] = json!("approval.escalated");
    value["escalation"] = json!({
        "stage": "second_approver",
        "waiting_minutes": waited_minutes,
        "phone_signature_required": phone_signature_required,
        "auto_deny_in_minutes": auto_deny_in_minutes,
    });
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

/// One line for the second approver's chat.
pub fn escalation_text(
    record: &ApprovalRecord,
    agent: Option<&str>,
    waited_minutes: i64,
    auto_deny_in_minutes: Option<i64>,
) -> String {
    let tail = match auto_deny_in_minutes {
        Some(m) => format!(" It will be denied automatically in about {m} minutes."),
        None => String::new(),
    };
    format!(
        "Escalated: a {} approval from {} ({}) has been pending {} minutes with no decision. Decide it in the console or on your signed-in phone.{tail}",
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
        &RETRY,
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

fn auto_deniable_now(
    state: &AppState,
    record: &ApprovalRecord,
    session: Option<SessionStatus>,
) -> bool {
    auto_deniable(record, session, crate::chatops::phone_only(state, record))
}

async fn escalate(
    state: &AppState,
    record: &ApprovalRecord,
    now: DateTime<Utc>,
    schedule: &Schedule,
) {
    let session = state.store.get_session(record.session_id).await;
    let agent = session.as_ref().map(|s| s.agent.clone());
    let waited = (now - record.created_at).num_minutes();
    let left = schedule
        .auto_deny
        .filter(|_| auto_deniable_now(state, record, session.as_ref().map(|s| s.status)))
        .map(|d| (d - (now - record.created_at)).num_minutes().max(0));
    let phone = crate::chatops::phone_only(state, record);
    let _ = state
        .store
        .audit
        .append(
            Some(record.session_id),
            AuditPhase::Performed,
            "approval.escalated",
            record.subject.clone(),
            json!({"approval_id": record.id, "waiting_minutes": waited}),
        )
        .await;
    if let Some(chat) = crate::chatops::escalation_text(
        state,
        escalation_text(record, agent.as_deref(), waited, left),
    ) {
        chat.await;
    }
    let webhook = match escalate_webhook() {
        Ok(Some(w)) => w,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(%error, "approval escalation webhook unusable");
            return;
        }
    };
    let body = escalation_payload(
        record,
        agent.as_deref(),
        session.as_ref().and_then(|s| s.user_id.as_deref()),
        waited,
        phone,
        left,
    );
    if let Err(error) = crate::notify::deliver_event(
        &state.egress_http,
        &webhook,
        "approval.escalated",
        &body,
        &RETRY,
    )
    .await
    {
        tracing::warn!(%error, approval_id = %record.id, "approval escalation failed");
        let _ = state
            .store
            .audit
            .append(
                Some(record.session_id),
                AuditPhase::Failed,
                "approval.escalate_notify",
                record.subject.clone(),
                json!({"approval_id": record.id, "error": error.to_string()}),
            )
            .await;
    }
}

/// Deny `record` as policy. Returns true when this call closed it; false when it is not eligible or a person (or the approval's
/// own timeout) got there first.
pub async fn auto_deny(state: &AppState, record: &ApprovalRecord, now: DateTime<Utc>) -> bool {
    let session = state.store.get_session(record.session_id).await;
    if !auto_deniable_now(state, record, session.as_ref().map(|s| s.status)) {
        return false;
    }
    let waited = (now - record.created_at).num_minutes();
    let comment = format!("denied automatically: no decision after {waited} minutes");
    let Ok(Some(closed)) = state
        .store
        .transition_approval(record.id, ApprovalStatus::Denied, Some(comment), None)
        .await
    else {
        return false;
    };
    let _ = state
        .store
        .set_decided_by(record.id, AUTO_DENY_BY.to_string())
        .await;
    crate::otlp::emit_approval(&closed);
    if let Err(error) = state
        .store
        .audit
        .append(
            Some(record.session_id),
            AuditPhase::Denied,
            "approval.auto_denied",
            record.subject.clone(),
            json!({"approval_id": record.id, "kind": record.kind.as_str(), "waiting_minutes": waited, "decided_by": AUTO_DENY_BY}),
        )
        .await
    {
        tracing::error!(%error, approval_id = %record.id, "failed to write audit entry");
    }
    true
}

/// Run every stage that is due now; returns how many approvals were handled.
pub async fn sweep(
    state: &AppState,
    schedule: &Schedule,
    done: &mut Done,
    now: DateTime<Utc>,
) -> usize {
    let approvals = state.store.list_approvals().await;
    // forget the ones that are decided, so the sets cannot grow without bound
    let pending = |id: &Uuid| {
        approvals
            .iter()
            .any(|a| a.id == *id && a.status == ApprovalStatus::Pending)
    };
    done.reminded.retain(pending);
    done.escalated.retain(pending);
    let list = plan(&approvals, now, schedule, done);
    for (stage, record) in &list {
        match stage {
            Stage::Remind => {
                done.reminded.insert(record.id);
                remind(state, record, now).await;
            }
            Stage::Escalate => {
                done.escalated.insert(record.id);
                // an escalation also stands in for the reminder
                done.reminded.insert(record.id);
                escalate(state, record, now, schedule).await;
            }
            Stage::AutoDeny => {
                auto_deny(state, record, now).await;
            }
        }
    }
    list.len()
}

/// The ids the journal says were already reminded or escalated, so a restart does not repeat them.
pub async fn done_from_journal(state: &AppState) -> Done {
    let mut done = Done::default();
    let Ok(entries) = state.store.audit.list(None, usize::MAX).await else {
        return done;
    };
    for entry in entries {
        let set = match entry.action.as_str() {
            "approval.reminder" => &mut done.reminded,
            "approval.escalated" => &mut done.escalated,
            _ => continue,
        };
        if let Some(id) = entry
            .detail
            .get("approval_id")
            .and_then(Value::as_str)
            .and_then(|s| s.parse().ok())
        {
            set.insert(id);
        }
    }
    done
}

pub async fn reminder_loop(state: Arc<AppState>) {
    let schedule = match Schedule::from_env() {
        Ok(s) if s.is_off() => return,
        Ok(s) => s,
        Err(error) => {
            tracing::error!(%error, "approval escalation is off: invalid settings");
            return;
        }
    };
    let mut done = done_from_journal(&state).await;
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    loop {
        tick.tick().await;
        let handled = sweep(&state, &schedule, &mut done, Utc::now()).await;
        if handled > 0 {
            tracing::info!(handled, "approval escalation stages run");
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

    fn minutes(n: i64) -> Option<Age> {
        Some(Age::minutes(n))
    }

    fn ids(plan: &[(Stage, ApprovalRecord)]) -> Vec<(Stage, Uuid)> {
        plan.iter().map(|(s, a)| (*s, a.id)).collect()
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
        let done = Done {
            reminded: HashSet::from([already.id]),
            ..Default::default()
        };
        let schedule = Schedule::new(minutes(15), None, None).unwrap();
        assert_eq!(
            ids(&plan(&all, now, &schedule, &done)),
            vec![(Stage::Remind, older.id), (Stage::Remind, old.id)],
            "oldest first"
        );
    }

    #[test]
    fn the_chain_runs_in_order_and_each_stage_once() {
        let schedule = Schedule::new(minutes(5), minutes(20), minutes(60)).unwrap();
        let a = approval(0, ApprovalStatus::Pending);
        let mut done = Done::default();
        let at = |m: i64, a: &ApprovalRecord, done: &Done| {
            ids(&plan(
                std::slice::from_ref(a),
                a.created_at + Age::minutes(m),
                &schedule,
                done,
            ))
        };
        assert!(at(4, &a, &done).is_empty());
        assert_eq!(at(5, &a, &done), vec![(Stage::Remind, a.id)]);
        done.reminded.insert(a.id);
        assert!(at(19, &a, &done).is_empty(), "reminder is once");
        assert_eq!(at(20, &a, &done), vec![(Stage::Escalate, a.id)]);
        done.escalated.insert(a.id);
        assert!(at(59, &a, &done).is_empty(), "escalation is once");
        assert_eq!(at(60, &a, &done), vec![(Stage::AutoDeny, a.id)]);
        // only the latest due stage runs: a long outage does not reminder-spam before denying
        assert_eq!(at(600, &a, &Done::default()), vec![(Stage::AutoDeny, a.id)]);
        // an escalation that is due skips an unsent reminder
        assert_eq!(at(30, &a, &Done::default()), vec![(Stage::Escalate, a.id)]);
        // a decided approval is never due
        let mut closed = a.clone();
        closed.status = ApprovalStatus::Denied;
        assert!(at(600, &closed, &Done::default()).is_empty());
    }

    #[test]
    fn auto_deny_must_come_after_escalation() {
        assert!(Schedule::new(None, minutes(10), minutes(10)).is_err());
        assert!(Schedule::new(None, minutes(10), minutes(5)).is_err());
        assert!(Schedule::new(None, minutes(10), minutes(11)).is_ok());
        assert!(Schedule::new(None, None, minutes(5)).is_ok());
        assert!(Schedule::new(None, minutes(5), None).is_ok());
        assert!(Schedule::default().is_off());
    }

    #[test]
    fn who_may_be_auto_denied() {
        let mut a = approval(90, ApprovalStatus::Pending);
        let running = Some(SessionStatus::Running);
        assert!(!auto_deniable(&a, running, false), "agent-initiated");
        a.broker_held = true;
        assert!(auto_deniable(&a, running, false));
        assert!(!auto_deniable(&a, running, true), "phone signature");
        assert!(!auto_deniable(&a, Some(SessionStatus::Completed), false));
        assert!(!auto_deniable(&a, Some(SessionStatus::Hibernated), false));
        assert!(!auto_deniable(&a, None, false));
        let mut changeset = a.clone();
        changeset.kind = ApprovalKind::Changeset;
        assert!(!auto_deniable(&changeset, running, false));
        a.status = ApprovalStatus::Approved;
        assert!(!auto_deniable(&a, running, false));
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
    fn the_escalation_body_is_the_notice_marked_and_never_carries_a_body() {
        let mut a = approval(30, ApprovalStatus::Pending);
        a.preview = Some(json!({"text": "SECRET BODY"}));
        let raw = escalation_payload(&a, Some("triage"), Some("u1"), 30, true, Some(25));
        assert!(!String::from_utf8_lossy(&raw).contains("SECRET BODY"));
        let v: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(v["event"], "approval.escalated");
        assert_eq!(v["escalation"]["stage"], "second_approver");
        assert_eq!(v["escalation"]["waiting_minutes"], 30);
        assert_eq!(v["escalation"]["phone_signature_required"], true);
        assert_eq!(v["escalation"]["auto_deny_in_minutes"], 25);
        assert_eq!(v["approval"]["id"], json!(a.id));
        assert_eq!(v["approval"]["user_id"], "u1");
        assert_eq!(
            v["decide"]["path"],
            json!(format!("/v1/approvals/{}", a.id)),
            "same decide endpoint"
        );
        let off: Value =
            serde_json::from_slice(&escalation_payload(&a, None, None, 30, false, None)).unwrap();
        assert!(off["escalation"]["auto_deny_in_minutes"].is_null());
        let text = escalation_text(&a, Some("triage"), 30, Some(25));
        assert!(text.contains("denied automatically in about 25 minutes"));
        assert!(!escalation_text(&a, None, 30, None).contains("denied automatically"));
    }

    #[test]
    fn settings_are_validated() {
        let names = [
            "ZYVOR_AGENT_APPROVAL_REMINDER_SECONDS",
            "ZYVOR_AGENT_APPROVAL_ESCALATE_SECONDS",
            "ZYVOR_AGENT_APPROVAL_AUTO_DENY_SECONDS",
            "ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK",
            "ZYVOR_AGENT_APPROVAL_ESCALATE_WEBHOOK_SECRET",
        ];
        for n in names {
            std::env::remove_var(n);
        }
        assert!(Schedule::from_env().unwrap().is_off());
        for (value, expect) in [
            ("900", Some(900)),
            ("59", None),
            ("604801", None),
            ("abc", None),
            ("", None),
        ] {
            std::env::set_var(names[0], value);
            assert_eq!(after().map(|a| a.num_seconds()), expect, "{value}");
        }
        std::env::remove_var(names[0]);
        assert_eq!(after(), None);

        std::env::set_var(names[1], "600");
        std::env::set_var(names[2], "600");
        assert!(Schedule::from_env().is_err(), "equal");
        std::env::set_var(names[2], "1200");
        let s = Schedule::from_env().unwrap();
        assert_eq!(s.escalate.map(|a| a.num_seconds()), Some(600));
        assert_eq!(s.auto_deny.map(|a| a.num_seconds()), Some(1200));
        for bad in ["30", "x", "9999999"] {
            std::env::set_var(names[2], bad);
            assert!(Schedule::from_env().is_err(), "{bad}");
        }
        std::env::remove_var(names[2]);

        std::env::set_var(names[3], "https://second.example/hook");
        assert!(Schedule::from_env().is_err(), "secret required");
        std::env::set_var(names[4], "s3cret");
        let hook = escalate_webhook().unwrap().unwrap();
        assert_eq!(hook.url, "https://second.example/hook");
        std::env::set_var(names[3], "http://second.example/hook");
        assert!(escalate_webhook().is_err(), "plain http off loopback");
        std::env::set_var(names[3], "http://127.0.0.1:9/hook");
        assert!(escalate_webhook().unwrap().is_some());
        for n in names {
            std::env::remove_var(n);
        }
    }

    async fn held(state: &AppState, session: Uuid, held: bool, kind: ApprovalKind) -> Uuid {
        let mut a = approval(120, ApprovalStatus::Pending);
        a.session_id = session;
        a.broker_held = held;
        a.kind = kind;
        let id = a.id;
        state.store.save_approval(a).await.unwrap();
        id
    }

    #[tokio::test]
    async fn auto_deny_denies_never_approves_and_is_journaled() {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        let id = held(&state, session.id, true, ApprovalKind::Send).await;
        let schedule = Schedule::new(None, minutes(10), minutes(60)).unwrap();
        let mut done = Done::default();
        assert_eq!(sweep(&state, &schedule, &mut done, Utc::now()).await, 1);
        let a = state.store.get_approval(id).await.unwrap();
        assert_eq!(a.status, ApprovalStatus::Denied);
        assert_eq!(a.decided_by.as_deref(), Some(AUTO_DENY_BY));
        assert!(a.comment.unwrap().contains("denied automatically"));
        assert!(a.grant_scope.is_none());
        let journal = state.store.audit.list(None, 100).await.unwrap();
        let entry = journal
            .iter()
            .find(|e| e.action == "approval.auto_denied")
            .expect("journaled");
        assert_eq!(entry.detail["approval_id"], json!(id));
        assert!(entry.detail.get("prompt").is_none());
        // once: nothing is pending now, so a second pass does nothing
        assert_eq!(sweep(&state, &schedule, &mut done, Utc::now()).await, 0);
    }

    #[tokio::test]
    async fn a_human_decision_that_got_there_first_stands() {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        let id = held(&state, session.id, true, ApprovalKind::Send).await;
        let stale = state.store.get_approval(id).await.unwrap(); // what the sweep read
        state
            .store
            .transition_approval(id, ApprovalStatus::Approved, None, None)
            .await
            .unwrap();
        assert!(!auto_deny(&state, &stale, Utc::now()).await);
        let a = state.store.get_approval(id).await.unwrap();
        assert_eq!(a.status, ApprovalStatus::Approved);
        assert_eq!(a.decided_by, None);
        // and the other way round: after the auto-deny a person's decision is refused as already decided
        let id2 = held(&state, session.id, true, ApprovalKind::Send).await;
        let rec = state.store.get_approval(id2).await.unwrap();
        assert!(auto_deny(&state, &rec, Utc::now()).await);
        assert!(state
            .store
            .transition_approval(id2, ApprovalStatus::Approved, None, None)
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            state.store.get_approval(id2).await.unwrap().status,
            ApprovalStatus::Denied
        );
    }

    #[tokio::test]
    async fn approvals_that_cannot_be_denied_safely_are_left_pending() {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        let agent_asked = held(&state, session.id, false, ApprovalKind::Custom).await;
        let changeset = held(&state, session.id, true, ApprovalKind::Changeset).await;
        let ended = held(&state, Uuid::new_v4(), true, ApprovalKind::Egress).await;
        let schedule = Schedule::new(None, None, minutes(60)).unwrap();
        sweep(&state, &schedule, &mut Done::default(), Utc::now()).await;
        for id in [agent_asked, changeset, ended] {
            assert_eq!(
                state.store.get_approval(id).await.unwrap().status,
                ApprovalStatus::Pending
            );
        }
    }

    #[tokio::test]
    async fn escalation_is_journaled_once_and_survives_a_restart() {
        let (state, session) = crate::egress::ask_tests::state_and_session_cfg(|_| {}).await;
        let id = held(&state, session.id, true, ApprovalKind::Send).await;
        let schedule = Schedule::new(None, minutes(10), None).unwrap();
        let mut done = Done::default();
        assert_eq!(sweep(&state, &schedule, &mut done, Utc::now()).await, 1);
        assert_eq!(sweep(&state, &schedule, &mut done, Utc::now()).await, 0);
        assert_eq!(
            state.store.get_approval(id).await.unwrap().status,
            ApprovalStatus::Pending,
            "escalation only tells someone"
        );
        let mut restarted = done_from_journal(&state).await;
        assert!(restarted.escalated.contains(&id));
        assert_eq!(
            sweep(&state, &schedule, &mut restarted, Utc::now()).await,
            0
        );
    }
}
