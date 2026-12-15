// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Hibernate snapshots on disk (FluxVM removes them: it writes them as its own user, often root). Hibernate asks FluxVM to write `<snapshot dir>/<session id>.snapshot` and then pauses the VM; resume
//! only unpauses it, so the artifact is never read back. It is kept until the session ends (a later design may restore from it) and
//! removed then, and an hourly sweep removes ones whose session is gone or finished and that are older than 24 hours.
//!
//! Only names of the exact form `<hyphenated uuid>.snapshot` are ever touched, so a session id cannot reach outside the directory and
//! unrelated files (or FluxVM staging directories) are left alone.

use crate::AppState;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};
use uuid::Uuid;

const SUFFIX: &str = ".snapshot";
/// A snapshot must be this old before the sweep considers it, so one being written is never removed.
const MIN_ORPHAN_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// The session a snapshot file name belongs to, or `None` unless the name is exactly `<lowercase hyphenated uuid>.snapshot`.
pub fn session_of_name(name: &str) -> Option<Uuid> {
    let stem = name.strip_suffix(SUFFIX)?;
    let id = Uuid::parse_str(stem).ok()?;
    (id.hyphenated().to_string() == stem).then_some(id)
}

/// `<dir>/<id>.snapshot`, the path hibernate writes.
pub fn snapshot_path(dir: &Path, id: Uuid) -> PathBuf {
    dir.join(format!("{}{SUFFIX}", id.hyphenated()))
}

/// Whether `path` is a direct child of `dir` named like a session snapshot. The deletion paths check this before removing anything.
pub fn is_snapshot_inside(dir: &Path, path: &Path) -> bool {
    path.parent() == Some(dir)
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(session_of_name)
            .is_some()
}

/// Names in `entries` (name, last modified) that are snapshots of a session that is not live, older than `min_age` at `now`.
/// `live` holds the sessions that still need theirs (not finished). An unreadable modified time counts as too new.
pub fn select_orphans(
    entries: &[(String, Option<SystemTime>)],
    live: &HashSet<Uuid>,
    now: SystemTime,
    min_age: Duration,
) -> Vec<String> {
    entries
        .iter()
        .filter_map(|(name, modified)| {
            let id = session_of_name(name)?;
            if live.contains(&id) {
                return None;
            }
            let age = now.duration_since((*modified)?).ok()?;
            (age >= min_age).then(|| name.clone())
        })
        .collect()
}

/// Remove a session's snapshot, if any, by asking FluxVM (it owns the files). Best effort: a failure is logged and never fails
/// the caller, and the sweep retries it later.
pub async fn remove_session_snapshot(state: &AppState, id: Uuid) {
    let dir = &state.config.snapshot_dir;
    let path = snapshot_path(dir, id);
    if !is_snapshot_inside(dir, &path) {
        return;
    }
    if let Err(error) = state.fluxvm.delete_snapshot(&path).await {
        tracing::warn!(session = %id, path = %path.display(), %error, "could not remove hibernate snapshot");
    }
}

/// One sweep: remove orphaned snapshots. Returns how many were removed.
pub async fn sweep(state: &AppState) -> usize {
    let dir = &state.config.snapshot_dir;
    let Ok(mut read) = tokio::fs::read_dir(dir).await else {
        return 0;
    };
    let mut entries = Vec::new();
    while let Ok(Some(entry)) = read.next_entry().await {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let modified = entry.metadata().await.ok().and_then(|m| m.modified().ok());
        entries.push((name, modified));
    }
    let live: HashSet<Uuid> = state
        .store
        .list_sessions()
        .await
        .into_iter()
        .filter(|s| !s.status.is_terminal())
        .map(|s| s.id)
        .collect();
    let mut removed = 0;
    for name in select_orphans(&entries, &live, SystemTime::now(), MIN_ORPHAN_AGE) {
        let path = dir.join(&name);
        if !is_snapshot_inside(dir, &path) {
            continue;
        }
        match state.fluxvm.delete_snapshot(&path).await {
            Ok(_) => removed += 1,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not remove orphaned hibernate snapshot");
            }
        }
    }
    if removed > 0 {
        tracing::info!(removed, "removed orphaned hibernate snapshots");
    }
    removed
}

/// Sweep at start and then hourly.
pub async fn sweep_loop(state: Arc<AppState>) {
    loop {
        sweep(&state).await;
        tokio::time::sleep(SWEEP_INTERVAL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b2f6c3e-1d4a-4f5b-8c7d-9e0a1b2c3d4e";

    #[test]
    fn only_exact_session_snapshot_names_parse() {
        assert_eq!(
            session_of_name(&format!("{ID}.snapshot")),
            Some(Uuid::parse_str(ID).unwrap())
        );
        for bad in [
            "",
            ".snapshot",
            ID,
            "../etc/passwd.snapshot",
            &format!("../{ID}.snapshot"),
            &format!("{ID}.snapshot/x"),
            &format!("{ID}.snapshot.tmp"),
            &format!(".fluxvm-snapshot-{ID}"),
            &format!("{}.snapshot", ID.to_uppercase()),
            &format!("{}.snapshot", ID.replace('-', "")),
            &format!("{{{ID}}}.snapshot"),
        ] {
            assert_eq!(session_of_name(bad), None, "{bad}");
        }
    }

    #[test]
    fn path_stays_inside_the_directory() {
        let dir = Path::new("/var/lib/fluxvm/agent-snapshots");
        let id = Uuid::parse_str(ID).unwrap();
        let path = snapshot_path(dir, id);
        assert_eq!(path, dir.join(format!("{ID}.snapshot")));
        assert!(is_snapshot_inside(dir, &path));
        assert!(!is_snapshot_inside(
            dir,
            &dir.join(format!("sub/{ID}.snapshot"))
        ));
        assert!(!is_snapshot_inside(
            dir,
            &dir.join(format!("../{ID}.snapshot"))
        ));
        assert!(!is_snapshot_inside(dir, &dir.join("notes.txt")));
        assert!(!is_snapshot_inside(
            dir,
            Path::new(&format!("/tmp/{ID}.snapshot"))
        ));
    }

    #[test]
    fn sweep_selects_only_old_snapshots_of_sessions_that_are_not_live() {
        let now = SystemTime::now();
        let hours = |h: u64| Some(now - Duration::from_secs(h * 3600));
        let live_id = Uuid::new_v4();
        let old_gone = Uuid::new_v4();
        let old_live = Uuid::new_v4();
        let young_gone = Uuid::new_v4();
        let n = |id: Uuid| format!("{id}.snapshot");
        let entries = vec![
            (n(old_gone), hours(48)),
            (n(old_live), hours(48)),
            (n(young_gone), hours(1)),
            (n(live_id), None),
            (n(Uuid::new_v4()), None),
            ("README".to_string(), hours(900)),
            (format!(".fluxvm-snapshot-{old_gone}"), hours(900)),
        ];
        let live: HashSet<Uuid> = [old_live, live_id].into_iter().collect();
        let picked = select_orphans(&entries, &live, now, MIN_ORPHAN_AGE);
        assert_eq!(picked, vec![n(old_gone)]);
    }
}
