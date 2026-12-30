// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Journal the host's network drop evidence for confined sessions (#799, slice 1 of
//! `docs/merion/design/behaviour-monitoring.md`).
//!
//! FluxVM counts what its host eBPF programs drop on a sandbox's interface. This module reads those counters on an
//! interval, and once more before the sandbox is hibernated or deleted, and appends what is new to the audit journal:
//! `net.drop` rows for the drops and `net.coverage` rows that say whether the counters could be read at all. It only
//! records: nothing is stopped, frozen or alerted. The rows are deliberately not named `ebpf.*`, which the use-case
//! path treats as a reason to freeze a session.
//!
//! Off unless `ZYVOR_AGENT_NET_WATCH_SECS` is set.

use crate::{
    audit::AuditPhase,
    model::{Confinement, SessionRecord, SessionStatus},
    AppState,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::Duration,
};
use uuid::Uuid;

/// The shortest interval between periodic reads.
const MIN_INTERVAL_SECS: u64 = 5;
/// How long one read may take. It runs under the session's lock, so it is kept short.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Records asked of FluxVM per read (its own ceiling).
const READ_LIMIT: usize = 4096;
/// `net.drop` rows written for one read, before the rest are summed into one overflow row.
const MAX_ROWS_PER_READ: usize = 20;
/// `net.drop` destination rows written for one session. The guest decides how much there is to report.
const MAX_ROWS_PER_SESSION: usize = 200;
/// Counters remembered for one session, so a new total can be told from an old one.
const MAX_REMEMBERED: usize = 4 * READ_LIMIT;

#[derive(Default)]
pub struct NetWatch {
    /// 0 means off.
    interval_secs: AtomicU64,
    sessions: Mutex<HashMap<Uuid, Watch>>,
}

#[derive(Default)]
struct Watch {
    /// The last packet total seen per FluxVM record.
    seen: HashMap<CounterKey, u64>,
    /// Whether the last read worked; `None` before the first one.
    readable: Option<bool>,
    rows: usize,
    /// Drops counted after the session's row limit, not yet journaled.
    withheld_packets: u64,
    limit_noted: bool,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct CounterKey {
    source: String,
    source_port: u64,
    group: Group,
}

/// What one `net.drop` row is about.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Group {
    destination: String,
    destination_port: u64,
    protocol: u64,
    reason: String,
    /// `drop`, or `audit` for a packet the policy would have dropped but let through.
    action: String,
}

impl NetWatch {
    pub fn from_env() -> Self {
        let watch = Self::default();
        let secs = std::env::var("ZYVOR_AGENT_NET_WATCH_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0);
        watch.set_interval(secs);
        watch
    }

    pub fn set_interval(&self, secs: u64) {
        let secs = if secs == 0 {
            0
        } else {
            secs.max(MIN_INTERVAL_SECS)
        };
        self.interval_secs.store(secs, Ordering::Relaxed);
    }

    fn interval(&self) -> Option<Duration> {
        match self.interval_secs.load(Ordering::Relaxed) {
            0 => None,
            secs => Some(Duration::from_secs(secs)),
        }
    }

    fn sessions(&self) -> MutexGuard<'_, HashMap<Uuid, Watch>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Reads every running confined session on the configured interval.
pub async fn watch_loop(state: Arc<AppState>) {
    let Some(interval) = state.net_watch.interval() else {
        return;
    };
    loop {
        tokio::time::sleep(interval).await;
        for candidate in state.store.active_sessions().await {
            let lock = state.session_lock(candidate.id);
            let _guard = lock.lock().await;
            let Some(session) = state.store.get_session(candidate.id).await else {
                continue;
            };
            if session.status == SessionStatus::Running {
                read(&state, &session).await;
            }
        }
    }
}

/// Whether the runtime applied a host network policy to this session's cell.
async fn is_confined(state: &AppState, session: &SessionRecord) -> bool {
    // A use-case cell is always given the deny-all policy.
    if session.agent_version == "demo" || state.config.confine_all {
        return true;
    }
    state
        .store
        .get_agent_version(&session.agent, &session.agent_version)
        .await
        .is_ok_and(|agent| agent.manifest.confinement == Confinement::Strict)
}

/// Reads the session's drop counters and journals what is new since the last read. The caller holds the session
/// lock. Does nothing when monitoring is off, the session is not confined or its sandbox is gone.
pub async fn read(state: &AppState, session: &SessionRecord) {
    if state.net_watch.interval().is_none()
        || session.sandbox_released
        || !is_confined(state, session).await
    {
        return;
    }
    let reply = tokio::time::timeout(
        READ_TIMEOUT,
        state
            .fluxvm
            .drop_reasons(session.sandbox_id, Some(READ_LIMIT)),
    )
    .await;
    let records = match reply {
        Ok(Ok(value)) => value
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .ok_or_else(|| "FluxVM returned no drop list".to_string()),
        Ok(Err(error)) => Err(format!("{error:#}")),
        Err(_) => Err("timed out reading drop counters from FluxVM".to_string()),
    };
    let records = match records {
        Ok(records) => records,
        Err(error) => {
            let changed = {
                let mut all = state.net_watch.sessions();
                all.entry(session.id).or_default().readable.replace(false) != Some(false)
            };
            if changed {
                // The reason goes to the operator's log; the journal only says that it failed.
                tracing::warn!(session = %session.id, %error, "cannot read network drop counters");
                coverage(
                    state,
                    session.id,
                    AuditPhase::Failed,
                    json!({"state": "failed"}),
                )
                .await;
            }
            return;
        }
    };

    let (started, rows) = {
        let mut all = state.net_watch.sessions();
        let watch = all.entry(session.id).or_default();
        let started = watch.readable.replace(true) != Some(true);
        (started, new_rows(watch, &records))
    };
    if started {
        coverage(
            state,
            session.id,
            AuditPhase::Performed,
            json!({"state": "started"}),
        )
        .await;
    }
    for row in rows {
        append(state, session.id, AuditPhase::Performed, "net.drop", row).await;
    }
}

/// Records that monitoring of a deleted sandbox has ended. Call [`read`] before the delete and this after it.
pub async fn stopped(state: &AppState, session_id: Uuid) {
    let Some(watch) = state.net_watch.sessions().remove(&session_id) else {
        return;
    };
    if watch.withheld_packets > 0 {
        append(
            state,
            session_id,
            AuditPhase::Performed,
            "net.drop",
            json!({"overflow": true, "packets": watch.withheld_packets}),
        )
        .await;
    }
    coverage(
        state,
        session_id,
        AuditPhase::Performed,
        // `last_read_ok: false` means drops after the last successful read are unknown.
        json!({"state": "stopped", "last_read_ok": watch.readable == Some(true)}),
    )
    .await;
}

/// The `net.drop` rows for one read: what each destination gained since the previous one, the largest first.
fn new_rows(watch: &mut Watch, records: &[Value]) -> Vec<Value> {
    let mut gained: BTreeMap<Group, u64> = BTreeMap::new();
    let mut current = HashMap::new();
    for record in records {
        let text = |key: &str| -> String {
            let v = record.get(key).and_then(Value::as_str).unwrap_or_default();
            v.chars().take(64).collect()
        };
        let number = |key: &str| record.get(key).and_then(Value::as_u64).unwrap_or(0);
        let key = CounterKey {
            source: text("source"),
            source_port: number("source_port"),
            group: Group {
                destination: text("destination"),
                destination_port: number("destination_port"),
                protocol: number("protocol"),
                reason: text("reason"),
                action: text("action"),
            },
        };
        let packets = number("packets");
        let before = watch.seen.get(&key).copied().unwrap_or(0);
        // A total below the last one means the counter started again, so all of it is new.
        let new = packets.checked_sub(before).unwrap_or(packets);
        if new > 0 {
            let sum = gained.entry(key.group.clone()).or_default();
            *sum = sum.saturating_add(new);
        }
        current.insert(key, packets);
    }
    // Records missing from this read are remembered, since FluxVM may only have left them out of a long list.
    if watch.seen.len() + current.len() > MAX_REMEMBERED {
        watch.seen.clear();
    }
    watch.seen.extend(current);

    let mut gained: Vec<(Group, u64)> = gained.into_iter().collect();
    gained.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let room = MAX_ROWS_PER_SESSION
        .saturating_sub(watch.rows)
        .min(MAX_ROWS_PER_READ);
    let rest = gained.split_off(room.min(gained.len()));
    watch.rows += gained.len();
    let mut rows: Vec<Value> = gained
        .into_iter()
        .map(|(g, packets)| {
            json!({
                "destination": g.destination,
                "port": g.destination_port,
                "protocol": protocol_name(g.protocol),
                "reason": g.reason,
                "verdict": g.action,
                "packets": packets,
            })
        })
        .collect();
    if rest.is_empty() {
        return rows;
    }
    let packets = rest.iter().fold(0u64, |sum, r| sum.saturating_add(r.1));
    let overflow = json!({"overflow": true, "destinations": rest.len(), "packets": packets});
    if watch.rows < MAX_ROWS_PER_SESSION {
        rows.push(overflow);
    } else if !watch.limit_noted {
        // At the session's limit: say so once, then only count until the end.
        watch.limit_noted = true;
        let mut overflow = overflow;
        overflow["row_limit_reached"] = json!(true);
        rows.push(overflow);
    } else {
        watch.withheld_packets = watch.withheld_packets.saturating_add(packets);
    }
    rows
}

fn protocol_name(number: u64) -> String {
    match number {
        1 => "icmp".into(),
        6 => "tcp".into(),
        17 => "udp".into(),
        58 => "icmpv6".into(),
        other => other.to_string(),
    }
}

async fn coverage(state: &AppState, session_id: Uuid, phase: AuditPhase, detail: Value) {
    append(state, session_id, phase, "net.coverage", detail).await;
}

/// The address stays in the detail: the subject is copied into more exports than the detail is.
async fn append(
    state: &AppState,
    session_id: Uuid,
    phase: AuditPhase,
    action: &str,
    mut detail: Value,
) {
    detail["observed"] = json!("host");
    if let Err(error) = state
        .store
        .audit
        .append(Some(session_id), phase, action, None, detail)
        .await
    {
        tracing::warn!(session = %session_id, %error, action, "failed to journal network evidence");
    }
}

#[cfg(test)]
#[path = "net_watch_tests.rs"]
mod tests;
