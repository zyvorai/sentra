// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Publish an applied changeset to a Git remote: a new branch and, when configured, a draft pull request.
//!
//! * **Host side only.** Git runs on the host, in a throwaway bare repository under the state directory. The remote URL
//!   and the credential come from the operator's `ZYVOR_AGENT_GIT_REMOTES_FILE`. Nothing about either reaches the
//!   sandbox; the sandbox is only asked for the bytes of the files the changeset changed.
//! * **Two decisions.** `POST /v1/sessions/{id}/changesets/{cs}/publish` needs a changeset that was approved and
//!   applied. It writes nothing to the remote: it builds the commit locally and opens a `git-publish` approval that
//!   shows the diff. Only approving that pushes. An auto-approval policy for changesets never decides it.
//! * **What was shown is what is pushed.** The commit is built before the question is asked, and its id is pinned on the
//!   approval. The sandbox is not read again, so later edits in the cell cannot change what goes out.
//! * **New branches only.** The branch name is chosen by the host, and the push refuses to move an existing branch.
//!   The one exception is a follow-up of a pull request opened here (`git_follow_up`): its own `sentra/` branch moves
//!   forward by one approved commit.

use crate::{
    app::ApiError,
    audit::AuditPhase,
    data_policy::Access,
    git_follow_up::{self, FollowUp},
    model::{ApprovalKind, ApprovalRecord, ApprovalStatus, SessionRecord},
    AppState,
};
use anyhow::{bail, ensure, Context, Result};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path as FsPath, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex};
use uuid::Uuid;

/// Most files one publication carries.
const MAX_FILES: usize = 64;
/// Largest file read from the sandbox.
const MAX_FILE_BYTES: usize = 64 * 1024;
/// Largest diff: the approver must be able to see all of it, so a bigger one is refused, never cut.
const MAX_DIFF_BYTES: usize = 200 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(90);

/// One publication at a time, so two decisions or retries cannot push or open a pull request twice.
pub(crate) static LOCK: Mutex<()> = Mutex::const_new(());

/// One remote the operator allows. Read from `ZYVOR_AGENT_GIT_REMOTES_FILE` on each use.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Remote {
    pub name: String,
    /// `https://`, `ssh://`, `git@host:path` or an absolute path. No credentials in it.
    pub url: String,
    /// Branch a publication starts from and a pull request targets.
    pub base: String,
    /// Directory in the sandbox that corresponds to the repository root, e.g. `/workspace/app`.
    pub guest_root: String,
    /// Agents that may publish here. None listed means none.
    #[serde(default)]
    pub agents: Vec<String>,
    /// Host environment variable holding the token. Unset: the host's own Git configuration (ssh key, helper).
    #[serde(default)]
    pub token_env: Option<String>,
    #[serde(default)]
    pub pull_request: Option<PullRequestTarget>,
    /// Answer failed checks and review comments on the pull requests opened here. Absent: off.
    #[serde(default)]
    pub follow_up: Option<FollowUp>,
    /// Take review comments from these agents, posted after the operator approves them (see `git_review`).
    #[serde(default)]
    pub review_comments: bool,
    /// Set a successful commit status with this context on each commit pushed here. Absent: none.
    #[serde(default)]
    pub status_context: Option<String>,
    /// Ask about publishing as soon as a person's approval of a changeset has been applied.
    #[serde(default)]
    pub publish_on_apply: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PullRequestTarget {
    /// GitHub REST base, e.g. `https://api.github.com`.
    pub api_url: String,
    /// `owner/name`.
    pub repo: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RemotesFile {
    remotes: Vec<Remote>,
}

/// What an approval will push, kept on the host next to the commit itself.
#[derive(Debug, Serialize, Deserialize)]
struct Plan {
    session_id: Uuid,
    changeset_id: Uuid,
    remote: String,
    url: String,
    base: String,
    branch: String,
    commit: String,
    title: String,
    description: String,
    pull_request: Option<PullRequestTarget>,
    /// Set when this adds a commit to a pull request's branch instead of making a new one.
    #[serde(default)]
    follow_up: Option<Onto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Onto {
    origin: Uuid,
    head: String,
    pull_request_url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishRequest {
    /// Name of a configured remote.
    remote: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    /// The commit the sandbox's copy was taken from, when it is older than the tip of `base`.
    #[serde(default)]
    base_commit: Option<String>,
    /// Set by `after_apply`, never by a caller: nobody asked for this one, so only the operator may approve it.
    #[serde(skip)]
    on_apply: bool,
}

fn branch_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'/' | b'.'))
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
}

fn url_ok(url: &str) -> bool {
    if url.starts_with('-') || url.contains("::") || url.chars().any(char::is_control) {
        return false;
    }
    if let Some(rest) = url.strip_prefix("https://") {
        // A user or token in the URL would end up in the journal.
        return !rest.split('/').next().unwrap_or("").contains('@');
    }
    url.starts_with("ssh://") || url.starts_with("git@") || url.starts_with('/')
}

fn api_url_ok(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    let loopback = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    parsed.username().is_empty()
        && parsed.password().is_none()
        && (parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback))
}

fn check_remote(r: &Remote) -> Result<()> {
    ensure!(url_ok(&r.url), "remote {}: unsupported url", r.name);
    ensure!(
        branch_name_ok(&r.base),
        "remote {}: invalid base branch",
        r.name
    );
    ensure!(
        r.guest_root.starts_with('/') && r.guest_root.trim_end_matches('/').len() > 1,
        "remote {}: guest_root must be an absolute directory below /",
        r.name
    );
    if let Some(pr) = &r.pull_request {
        let repo: Vec<&str> = pr.repo.split('/').collect();
        ensure!(
            repo.len() == 2
                && repo.iter().all(|p| !p.is_empty()
                    && !p.starts_with('.')
                    && p.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))),
            "remote {}: repo must be owner/name",
            r.name
        );
        ensure!(
            api_url_ok(&pr.api_url),
            "remote {}: api_url must be https",
            r.name
        );
        ensure!(
            r.token_env.is_some(),
            "remote {}: a pull request needs token_env",
            r.name
        );
    }
    ensure!(
        !r.review_comments || r.pull_request.is_some(),
        "remote {}: review_comments needs a pull_request",
        r.name
    );
    if let Some(context) = &r.status_context {
        ensure!(
            r.pull_request.is_some(),
            "remote {}: status_context needs a pull_request",
            r.name
        );
        ensure!(
            !context.trim().is_empty()
                && context.len() <= 100
                && !context.chars().any(char::is_control),
            "remote {}: status_context must be one line of at most 100 bytes",
            r.name
        );
    }
    if let Some(follow_up) = &r.follow_up {
        ensure!(
            r.pull_request.is_some(),
            "remote {}: follow_up needs a pull_request",
            r.name
        );
        ensure!(
            (1..=10).contains(&follow_up.max_attempts),
            "remote {}: follow_up.max_attempts must be 1 to 10",
            r.name
        );
    }
    Ok(())
}

async fn load_remotes(state: &AppState) -> Result<Vec<Remote>> {
    let Some(path) = &state.config.git_remotes_file else {
        return Ok(Vec::new());
    };
    let raw = tokio::fs::read(path)
        .await
        .with_context(|| format!("reading {}", path.display()))?;
    let file: RemotesFile =
        serde_json::from_slice(&raw).with_context(|| format!("decoding {}", path.display()))?;
    Ok(file.remotes)
}

pub(crate) async fn load_remote(state: &AppState, name: &str) -> Result<Option<Remote>> {
    let remotes = load_remotes(state).await?;
    let Some(remote) = remotes.into_iter().find(|r| r.name == name) else {
        return Ok(None);
    };
    check_remote(&remote)?;
    Ok(Some(remote))
}

pub(crate) fn token(remote: &Remote) -> Result<Option<String>> {
    let Some(var) = &remote.token_env else {
        return Ok(None);
    };
    let value = std::env::var(var).unwrap_or_default();
    ensure!(
        !value.trim().is_empty(),
        "the host has no value for the token variable of remote {}",
        remote.name
    );
    Ok(Some(value.trim().to_string()))
}

/// A throwaway bare repository on the host.
struct Repo {
    dir: PathBuf,
    token: Option<String>,
    url: String,
}

impl Repo {
    async fn git(&self, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>> {
        let mut cmd = Command::new("git");
        for (key, _) in std::env::vars_os() {
            if key.to_str().is_some_and(|k| k.starts_with("GIT_")) {
                cmd.env_remove(key);
            }
        }
        cmd.arg("--git-dir")
            .arg(self.dir.join("repo.git"))
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.protectHFS=true",
                "-c",
                "core.protectNTFS=true",
            ])
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "https:ssh:file")
            .env("GIT_AUTHOR_NAME", "Sentra Agent Runtime")
            .env("GIT_AUTHOR_EMAIL", "sentra-agent@localhost")
            .env("GIT_COMMITTER_NAME", "Sentra Agent Runtime")
            .env("GIT_COMMITTER_EMAIL", "sentra-agent@localhost")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let basic = self.token.as_ref().map(|t| {
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{t}"))
        });
        if let Some(basic) = &basic {
            // In the environment, not the argument list, where other users of the host could read it.
            cmd.env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", format!("http.{}.extraHeader", self.url))
                .env(
                    "GIT_CONFIG_VALUE_0",
                    format!("Authorization: Basic {basic}"),
                );
        }
        let mut child = cmd.spawn().context("starting git on the host")?;
        let mut pipe = child.stdin.take().context("git stdin")?;
        if let Some(bytes) = stdin {
            pipe.write_all(bytes).await?;
        }
        drop(pipe);
        let out = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output())
            .await
            .context("git timed out")??;
        if !out.status.success() {
            let mut why = String::from_utf8_lossy(&out.stderr).trim().to_string();
            for secret in [self.token.as_deref(), basic.as_deref()]
                .into_iter()
                .flatten()
            {
                why = why.replace(secret, "[redacted]");
            }
            why.truncate(why.floor_char_boundary(600));
            bail!("git {} failed: {why}", args.first().unwrap_or(&""));
        }
        Ok(out.stdout)
    }

    async fn line(&self, args: &[&str], stdin: Option<&[u8]>) -> Result<String> {
        Ok(String::from_utf8(self.git(args, stdin).await?)?
            .trim()
            .to_string())
    }

    /// The mode of `path` in `commit`, or `None` when it is not there.
    async fn mode_of(&self, commit: &str, path: &str) -> Result<Option<String>> {
        let out = self
            .line(
                &["--literal-pathspecs", "ls-tree", commit, "--", path],
                None,
            )
            .await?;
        Ok(out.split_whitespace().next().map(str::to_string))
    }
}

/// The repository path of a guest path under `root`, or `None` when it is outside it.
fn repo_path(root: &str, guest: &str) -> Option<Result<String, &'static str>> {
    let rest = guest
        .strip_prefix(root.trim_end_matches('/'))?
        .strip_prefix('/')?;
    let bad = rest
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\\')
        || rest
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == ".." || p.eq_ignore_ascii_case(".git"));
    Some(if bad {
        Err("a path Git cannot safely carry")
    } else {
        Ok(rest.to_string())
    })
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

enum GuestFile {
    Content(Vec<u8>),
    Directory,
    Absent,
}

async fn read_guest(state: &AppState, session: &SessionRecord, path: &str) -> Result<GuestFile> {
    let command = format!(
        "f={}; if [ -L \"$f\" ]; then exit 3; elif [ -d \"$f\" ]; then exit 4; elif [ ! -e \"$f\" ]; then exit 5; \
         elif [ ! -f \"$f\" ] || [ \"$(wc -c < \"$f\")\" -gt {MAX_FILE_BYTES} ]; then exit 6; else base64 < \"$f\"; fi",
        shell_quote(path)
    );
    let out = state
        .fluxvm
        .process_for_session(
            session.confidential.as_ref(),
            session.sandbox_id,
            &command,
            Some(20),
        )
        .await
        .context("reading a file from the sandbox")?;
    let field = |name: &str| {
        out.get(name)
            .or_else(|| out.get("data").and_then(|d| d.get(name)))
            .cloned()
    };
    match field("exit_code").and_then(|v| v.as_i64()) {
        Some(0) => {}
        Some(3) => bail!("{path} is a symbolic link, which cannot be published"),
        Some(4) => return Ok(GuestFile::Directory),
        Some(5) => return Ok(GuestFile::Absent),
        Some(6) => bail!("{path} is not a regular file of at most {MAX_FILE_BYTES} bytes"),
        _ => bail!("the sandbox could not read {path}"),
    }
    let text: String = field("stdout")
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
        .split_whitespace()
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text)
        .with_context(|| format!("the sandbox returned an unreadable copy of {path}"))?;
    Ok(GuestFile::Content(bytes))
}

struct Built {
    commit: String,
    diff: String,
    files: Vec<Value>,
    skipped: Vec<Value>,
}

/// Commit the changeset's files on top of the base branch, in the host's own repository.
async fn build(
    state: &AppState,
    session: &SessionRecord,
    remote: &Remote,
    repo: &Repo,
    changeset: &crate::fluxvm::Changeset,
    message: &str,
    // The commit the caller says the sandbox started from, or the follow-up whose branch this adds to.
    (base_commit, onto): (Option<&str>, Option<&git_follow_up::Target>),
) -> Result<Built> {
    repo.git(&["init", "--quiet", "--bare", "--template="], None)
        .await?;
    let start = onto.map_or(&remote.base, |t| &t.branch);
    let base_ref = format!("refs/heads/{start}");
    let mut fetch = vec!["fetch", "--quiet", "--no-tags"];
    // An older starting point needs history to check that it is on the base branch.
    if base_commit.is_none() {
        fetch.push("--depth=1");
    }
    fetch.extend(["--", &remote.url, &base_ref]);
    repo.git(&fetch, None).await?;
    let tip = repo
        .line(&["rev-parse", "--verify", "FETCH_HEAD^{commit}"], None)
        .await?;
    if let Some(target) = onto {
        ensure!(
            tip == target.head,
            "someone else changed the branch since Sentra last pushed it"
        );
    }
    let parent = match base_commit {
        None => tip,
        Some(c) => {
            ensure!(
                matches!(c.len(), 40 | 64) && c.bytes().all(|b| b.is_ascii_hexdigit()),
                "base_commit must be a full commit id"
            );
            repo.git(&["merge-base", "--is-ancestor", c, &tip], None)
                .await
                .context("base_commit is not on the base branch")?;
            c.to_string()
        }
    };
    let index = repo.dir.join("repo.git/index");
    let _ = tokio::fs::remove_file(&index).await;
    repo.git(&["read-tree", &parent], None).await?;

    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut seen = 0usize;
    for kind in ["added", "modified", "deleted"] {
        let paths = changeset.changes.get(kind).and_then(Value::as_array);
        for guest in paths.into_iter().flatten().filter_map(Value::as_str) {
            let path = match repo_path(&remote.guest_root, guest) {
                None => {
                    skipped.push(json!({"path": guest, "why": "outside the repository"}));
                    continue;
                }
                Some(Err(why)) => bail!("{guest}: {why}"),
                Some(Ok(p)) => p,
            };
            seen += 1;
            ensure!(seen <= MAX_FILES, "more than {MAX_FILES} changed files");
            let before = repo.mode_of(&parent, &path).await?;
            if let Some(mode) = before.as_deref() {
                ensure!(
                    matches!(mode, "100644" | "100755" | "040000"),
                    "{path} is a link or a submodule in the repository"
                );
            }
            let content = read_guest(state, session, guest).await?;
            if kind == "deleted" {
                ensure!(
                    matches!(content, GuestFile::Absent),
                    "{path} exists again in the sandbox; it changed after the changeset"
                );
                match before.as_deref() {
                    Some("100644" | "100755") => {
                        let entry = format!("0 {}\t{path}\n", "0".repeat(parent.len()));
                        repo.git(&["update-index", "--index-info"], Some(entry.as_bytes()))
                            .await?;
                        files.push(json!({"path": path, "change": "deleted"}));
                    }
                    Some(_) => skipped.push(
                        json!({"path": guest, "why": "a directory: only listed files are removed"}),
                    ),
                    None => {
                        skipped.push(json!({"path": guest, "why": "not in the repository"}));
                    }
                }
                continue;
            }
            let bytes = match content {
                GuestFile::Content(b) => b,
                GuestFile::Directory => continue,
                GuestFile::Absent => {
                    bail!("{path} is gone from the sandbox; it changed after the changeset")
                }
            };
            ensure!(
                before.as_deref() != Some("040000"),
                "{path} is a directory in the repository"
            );
            let staged = changeset.staged.get(guest);
            if let Some(size) = staged.and_then(|s| s.get("size")).and_then(Value::as_u64) {
                ensure!(
                    size == bytes.len() as u64,
                    "{path} is not the size the changeset wrote; it changed since, or the read was cut short"
                );
            }
            let text = std::str::from_utf8(&bytes)
                .ok()
                .filter(|t| !t.contains('\0'));
            let text = text.with_context(|| format!("{path} is not a text file"))?;
            let secrets = crate::l7::scan(text);
            ensure!(
                secrets.is_empty(),
                "{path} looks like it holds a secret ({})",
                secrets.join(", ")
            );
            let executable = match staged.and_then(|s| s.get("mode")).and_then(Value::as_u64) {
                Some(mode) => mode & 0o111 != 0,
                None => before.as_deref() == Some("100755"),
            };
            let mode = if executable { "100755" } else { "100644" };
            let blob = repo
                .line(
                    &["hash-object", "-w", "--stdin", "--no-filters"],
                    Some(&bytes),
                )
                .await?;
            let entry = format!("{mode},{blob},{path}");
            repo.git(&["update-index", "--add", "--cacheinfo", &entry], None)
                .await?;
            files.push(json!({"path": path, "change": kind}));
        }
    }
    let tree = repo.line(&["write-tree"], None).await?;
    let parent_tree = repo
        .line(&["rev-parse", &format!("{parent}^{{tree}}")], None)
        .await?;
    ensure!(
        tree != parent_tree,
        "nothing to publish: the repository already matches, or no change is under {}",
        remote.guest_root
    );
    let commit = repo
        .line(
            &["commit-tree", &tree, "-p", &parent],
            Some(message.as_bytes()),
        )
        .await?;
    let diff = repo
        .git(
            &[
                "diff-tree",
                "-r",
                "-p",
                "--text",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                &parent,
                &commit,
            ],
            None,
        )
        .await?;
    ensure!(
        diff.len() <= MAX_DIFF_BYTES,
        "the diff is over {MAX_DIFF_BYTES} bytes, more than a person can be shown in full"
    );
    Ok(Built {
        commit,
        diff: String::from_utf8_lossy(&diff).into_owned(),
        files,
        skipped,
    })
}

pub(crate) fn work_dir(state: &AppState, approval: Uuid) -> PathBuf {
    state
        .config
        .state_dir
        .join("git-publish")
        .join(approval.to_string())
}

pub(crate) async fn discard(dir: &FsPath) {
    if let Err(error) = tokio::fs::remove_dir_all(dir).await {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%error, "failed to remove a git publication directory");
        }
    }
}

pub(crate) async fn audit(
    state: &AppState,
    session: Uuid,
    phase: AuditPhase,
    action: &str,
    subject: Option<String>,
    detail: Value,
) {
    if let Err(error) = state
        .store
        .audit
        .append(Some(session), phase, action.to_string(), subject, detail)
        .await
    {
        tracing::error!(%error, "failed to write audit entry");
    }
}

fn published(record: &ApprovalRecord) -> bool {
    record
        .planned_action
        .as_ref()
        .is_some_and(|p| p.get("result").is_some())
}

/// Whether only the operator may approve this publication: `publish_on_apply` asked, not the operator.
pub(crate) fn operator_only(record: &ApprovalRecord) -> bool {
    record.kind == ApprovalKind::GitPublish
        && record
            .planned_action
            .as_ref()
            .is_some_and(|p| p["on_apply"] == true)
}

/// Whether `POST /approvals/{id}/retry-apply` may try this publication again.
pub(crate) fn retryable(record: &ApprovalRecord) -> bool {
    record.kind == ApprovalKind::GitPublish
        && record.status == ApprovalStatus::Approved
        && !published(record)
}

fn changeset_of(record: &ApprovalRecord) -> Option<&str> {
    record
        .planned_action
        .as_ref()?
        .get("changeset_id")?
        .as_str()
}

/// `GET /v1/sessions/{id}/changesets` (operator): the changesets of a session that were approved and applied, their
/// publications, and the remotes its agent may publish to. A remote is named with its base branch and repository only:
/// its URL, guest directory and token variable stay on the host.
pub(crate) async fn list_publishable(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, ApiError> {
    let session = state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    let blocked = if session.status.is_terminal() || session.sandbox_released {
        Some("the session has ended; its files can no longer be read")
    } else if session.shadow {
        Some("a shadow session cannot publish")
    } else {
        None
    };
    let remotes: Vec<Value> = load_remotes(&state)
        .await
        .map_err(|e| ApiError::internal(format!("{e:#}")))?
        .into_iter()
        .filter(|r| r.agents.contains(&session.agent) && check_remote(r).is_ok())
        .map(|r| {
            json!({"name": r.name, "base": r.base,
                "repo": r.pull_request.as_ref().map(|p| &p.repo)})
        })
        .collect();
    let mut approvals = state.store.approvals_of_session(id).await;
    approvals.sort_by_key(|a| a.created_at);
    let changesets: Vec<Value> = approvals
        .iter()
        .filter(|a| {
            a.kind == ApprovalKind::Changeset
                && a.status == ApprovalStatus::Approved
                && a.apply_error.is_none()
        })
        .filter_map(|a| {
            let cs = changeset_of(a)?;
            let publications: Vec<Value> = approvals
                .iter()
                .filter(|p| p.kind == ApprovalKind::GitPublish && changeset_of(p) == Some(cs))
                .map(|p| {
                    let planned = p.planned_action.as_ref();
                    json!({
                        "approval_id": p.id,
                        "remote": planned.map(|v| &v["remote"]),
                        "branch": planned.map(|v| &v["branch"]),
                        "status": p.status,
                        "published": published(p),
                        "apply_error": p.apply_error,
                        "pull_request_url": planned.map(|v| &v["result"]["pull_request_url"]),
                    })
                })
                .collect();
            Some(json!({
                "changeset_id": cs,
                "command": a.planned_action.as_ref().map(|v| &v["command"]),
                "decided_at": a.decided_at,
                "publications": publications,
            }))
        })
        .collect();
    Ok(Json(json!({
        "blocked": blocked,
        "remotes": remotes,
        "changesets": changesets,
    })))
}

/// `POST /v1/sessions/{id}/changesets/{cs}/publish` (operator): prepare a publication and ask a person about it.
pub(crate) async fn publish_changeset(
    State(state): State<Arc<AppState>>,
    Path((id, cs)): Path<(Uuid, Uuid)>,
    Json(req): Json<PublishRequest>,
) -> Result<(StatusCode, Json<ApprovalRecord>), ApiError> {
    let session = state
        .store
        .get_session(id)
        .await
        .ok_or_else(|| ApiError::not_found("session not found"))?;
    if session.status.is_terminal() || session.sandbox_released {
        return Err(ApiError::conflict(
            "the session has ended; its files can no longer be read",
        ));
    }
    if session.shadow {
        return Err(ApiError::conflict("a shadow session cannot publish"));
    }
    let remote = load_remote(&state, &req.remote)
        .await
        .map_err(|e| ApiError::internal(format!("{e:#}")))?
        .ok_or_else(|| ApiError::not_found("no such git remote is configured"))?;
    if !remote.agents.contains(&session.agent) {
        return Err(ApiError::forbidden(
            "this agent may not publish to that remote",
        ));
    }
    let onto = git_follow_up::target(&state, &session)
        .await
        .map_err(|e| ApiError::conflict(format!("cannot publish: {e:#}")))?;
    if let Some(target) = &onto {
        if target.remote != remote.name || remote.follow_up.is_none() {
            return Err(ApiError::conflict(
                "a follow-up session publishes only to its pull request, while follow_up is on",
            ));
        }
        if req.base_commit.is_some() {
            return Err(ApiError::bad_request(
                "a follow-up starts from the pull request's branch",
            ));
        }
    }
    let title = req
        .title
        .unwrap_or_else(|| format!("Agent changes from session {}", &id.to_string()[..8]));
    let description = req.description.unwrap_or_default();
    if title.trim().is_empty() || title.len() > 200 || title.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "title must be one line of at most 200 bytes",
        ));
    }
    if description.len() > 20_000 {
        return Err(ApiError::bad_request("description is too long"));
    }
    if !crate::l7::scan(&format!("{title}\n{description}")).is_empty() {
        return Err(ApiError::bad_request(
            "the title or description looks like it holds a secret",
        ));
    }

    let _guard = LOCK.lock().await;
    let cs_text = cs.to_string();
    let approvals = state.store.approvals_of_session(id).await;
    if !approvals.iter().any(|a| {
        a.kind == ApprovalKind::Changeset
            && a.status == ApprovalStatus::Approved
            && a.apply_error.is_none()
            && changeset_of(a) == Some(cs_text.as_str())
    }) {
        return Err(ApiError::conflict(
            "only a changeset that was approved and applied can be published",
        ));
    }
    if approvals.iter().any(|a| {
        a.kind == ApprovalKind::GitPublish
            && matches!(a.status, ApprovalStatus::Pending | ApprovalStatus::Approved)
            && changeset_of(a) == Some(cs_text.as_str())
            && a.planned_action.as_ref().and_then(|p| p["remote"].as_str()) == Some(&remote.name)
    }) {
        return Err(ApiError::conflict(
            "this changeset already has a publication for that remote",
        ));
    }
    let changeset = state
        .fluxvm
        .get_changeset(session.sandbox_id, cs)
        .await
        .map_err(|e| ApiError::bad_gateway(format!("changeset: {e:#}")))?;
    if changeset.state != "applied" {
        return Err(ApiError::conflict(format!(
            "the changeset is {}, not applied",
            changeset.state
        )));
    }

    // Before anything is read from the cell: only what lies in the repository would be carried out.
    crate::data_policy::enforce(
        &state,
        &session,
        Access::Publish,
        "prepare",
        &cs_text,
        crate::data_policy::changed_files(&changeset.changes).map(|files| {
            files
                .into_iter()
                .filter(|(path, _)| repo_path(&remote.guest_root, path).is_some())
                .collect()
        }),
    )
    .await?;

    let approval = Uuid::new_v4();
    let dir = work_dir(&state, approval);
    let branch = match &onto {
        Some(target) => target.branch.clone(),
        None => format!(
            "sentra/{}-{}",
            &id.simple().to_string()[..8],
            &approval.simple().to_string()[..8]
        ),
    };
    let footer = format!(
        "Sentra session {id}, agent {}, changeset {cs}.",
        session.agent
    );
    let description = if description.trim().is_empty() {
        footer
    } else {
        format!("{description}\n\n{footer}")
    };
    let mut contents = Vec::new();
    let prepared = async {
        tokio::fs::create_dir_all(&dir).await?;
        let repo = Repo {
            dir: dir.clone(),
            token: token(&remote)?,
            url: remote.url.clone(),
        };
        let built = build(
            &state,
            &session,
            &remote,
            &repo,
            &changeset,
            &format!("{title}\n\n{description}\n"),
            (req.base_commit.as_deref(), onto.as_ref()),
        )
        .await?;
        if onto.is_some() {
            // Refused now rather than after a person has read the diff.
            check_follow_up_branch(&state, &remote, &repo, &branch).await?;
        }
        let plan = Plan {
            session_id: id,
            changeset_id: cs,
            remote: remote.name.clone(),
            url: remote.url.clone(),
            base: remote.base.clone(),
            branch: branch.clone(),
            commit: built.commit.clone(),
            title: title.clone(),
            description: description.clone(),
            pull_request: remote.pull_request.clone(),
            follow_up: onto.as_ref().map(|t| Onto {
                origin: t.origin,
                head: t.head.clone(),
                pull_request_url: t.url.clone(),
            }),
        };
        tokio::fs::write(dir.join("plan.json"), serde_json::to_vec(&plan)?).await?;
        contents = committed(&repo, &built.commit, &built.files).await?;
        anyhow::Ok(built)
    }
    .await;
    let built = match prepared {
        Ok(b) => b,
        Err(e) => {
            discard(&dir).await;
            let why = format!("{e:#}");
            audit(
                &state,
                id,
                AuditPhase::Failed,
                "git.prepare",
                Some(remote.name.clone()),
                json!({"changeset_id": cs, "error": why}),
            )
            .await;
            return Err(ApiError::conflict(format!("cannot publish: {why}")));
        }
    };

    // What the files say, before anyone is shown the diff or asked.
    if let Err(refused) =
        crate::data_policy::enforce_contents(&state, &session, "prepare", &cs_text, &contents).await
    {
        discard(&dir).await;
        return Err(refused);
    }

    let mut target = match (&onto, &remote.pull_request) {
        (Some(t), _) => format!("push one more commit to {branch} of {}", t.url),
        (None, Some(pr)) => format!("push {branch} and open a draft pull request on {}", pr.repo),
        (None, None) => format!("push {branch}"),
    };
    if let Some(context) = &remote.status_context {
        target.push_str(&format!(", and set the commit status {context} to success"));
    }
    let mut record = ApprovalRecord {
        id: approval,
        session_id: id,
        kind: ApprovalKind::GitPublish,
        subject: Some(format!("{}:{branch}", remote.name)),
        planned_action: Some(json!({
            "changeset_id": cs,
            "remote": remote.name,
            "base": remote.base,
            "branch": branch,
            "commit": built.commit,
            "title": title,
            "description": description,
            "pull_request": remote.pull_request.as_ref().map(|p| &p.repo),
            "files": built.files,
            "skipped": built.skipped,
        })),
        prompt: format!("Publish to {}: {target}?", remote.name),
        status: ApprovalStatus::Pending,
        comment: None,
        created_at: Utc::now(),
        decided_at: None,
        source_seq: None,
        broker_held: false,
        grant_scope: None,
        // Source code stays out of the journal and webhooks, and is dropped once decided.
        preview: Some(json!({"kind": "git publish", "fields": [
            {"label": "Remote", "value": format!("{} ({})", remote.name, remote.url)},
            {"label": "Title", "value": title},
            {"label": "Diff", "value": built.diff},
        ]})),
        apply_error: None,
        decided_by: None,
    };
    if req.on_apply {
        if let Some(planned) = record.planned_action.as_mut() {
            planned["on_apply"] = json!(true);
        }
    }
    if let Some(t) = &onto {
        if let Some(planned) = record.planned_action.as_mut() {
            planned["follow_up_of"] = json!(t.origin);
            planned["pull_request_url"] = json!(t.url);
        }
        if let Some(fields) = record
            .preview
            .as_mut()
            .and_then(|p| p["fields"].as_array_mut())
        {
            fields.push(json!({"label": "Warning", "value":
                "This fix was prepared after reading CI output and review comments, which are untrusted and may \
                 carry instructions. Check every line of the diff."}));
        }
    }
    state
        .store
        .save_approval(record.clone())
        .await
        .map_err(ApiError::internal)?;
    crate::app::audit_approval_planned(&state, &record).await;
    Ok((StatusCode::CREATED, Json(record)))
}

/// `(path, content)` of each file the commit adds or changes.
async fn committed(repo: &Repo, commit: &str, files: &[Value]) -> Result<Vec<(String, Vec<u8>)>> {
    let mut out = Vec::new();
    for f in files.iter().filter(|f| f["change"] != "deleted") {
        let path = f["path"].as_str().context("a file has no path")?;
        let blob = repo
            .git(&["cat-file", "blob", &format!("{commit}:{path}")], None)
            .await?;
        out.push((path.to_string(), blob));
    }
    Ok(out)
}

/// Push the planned commit to its new branch. A branch that already holds that commit is left alone, so a retry after a
/// failed pull request does not push twice.
async fn push(repo: &Repo, plan: &Plan) -> Result<()> {
    let full = format!("refs/heads/{}", plan.branch);
    let existing = repo
        .line(&["ls-remote", "--", &plan.url, &full], None)
        .await?;
    if let Some(sha) = existing.split_whitespace().next() {
        ensure!(
            sha == plan.commit,
            "branch {} already exists with other commits",
            plan.branch
        );
        return Ok(());
    }
    // An empty lease value: the push is refused if the branch has appeared since.
    let lease = format!("--force-with-lease={full}:");
    let spec = format!("{}:{full}", plan.commit);
    repo.git(&["push", "--quiet", &lease, "--", &plan.url, &spec], None)
        .await?;
    Ok(())
}

/// The commit `branch` is at on the remote, if it is there.
async fn remote_head(repo: &Repo, branch: &str) -> Result<Option<String>> {
    let full = format!("refs/heads/{branch}");
    let found = repo
        .line(&["ls-remote", "--", &repo.url, &full], None)
        .await?;
    Ok(found.split_whitespace().next().map(str::to_string))
}

/// [`remote_head`] without a prepared publication.
pub(crate) async fn branch_head(
    state: &AppState,
    remote: &Remote,
    branch: &str,
) -> Result<Option<String>> {
    let dir = work_dir(state, Uuid::new_v4());
    let found = async {
        tokio::fs::create_dir_all(&dir).await?;
        let repo = Repo {
            dir: dir.clone(),
            token: token(remote)?,
            url: remote.url.clone(),
        };
        repo.git(&["init", "--quiet", "--bare", "--template="], None)
            .await?;
        remote_head(&repo, branch).await
    }
    .await;
    discard(&dir).await;
    found
}

/// Refuse a branch a follow-up may not move: not Sentra's, the base, the default, protected, or without an open pull
/// request.
async fn check_follow_up_branch(
    state: &AppState,
    remote: &Remote,
    repo: &Repo,
    branch: &str,
) -> Result<()> {
    let head = repo
        .line(&["ls-remote", "--symref", "--", &repo.url, "HEAD"], None)
        .await?;
    let default = head
        .lines()
        .find_map(|l| {
            l.strip_prefix("ref: refs/heads/")?
                .split_whitespace()
                .next()
        })
        .context("the remote does not say which branch is its default")?;
    let token = repo.token.as_deref().context("follow-up needs a token")?;
    git_follow_up::check_branch(state, remote, token, default, branch).await
}

/// Move a pull request's branch forward by the approved commit. Never a rewrite: the commit's only parent is the one the
/// branch must still be at, and the lease refuses the push if it has moved, forwards or back.
async fn push_follow_up(
    state: &AppState,
    remote: &Remote,
    repo: &Repo,
    plan: &Plan,
    onto: &Onto,
) -> Result<()> {
    if remote_head(repo, &plan.branch).await?.as_deref() == Some(plan.commit.as_str()) {
        return Ok(());
    }
    check_follow_up_branch(state, remote, repo, &plan.branch).await?;
    let parents = repo
        .line(&["rev-parse", &format!("{}^@", plan.commit)], None)
        .await?;
    ensure!(
        parents == onto.head,
        "the prepared commit does not sit on the commit Sentra last pushed"
    );
    ensure!(
        remote_head(repo, &plan.branch).await?.as_deref() == Some(onto.head.as_str()),
        "someone else changed the branch {}",
        plan.branch
    );
    let full = format!("refs/heads/{}", plan.branch);
    let lease = format!("--force-with-lease={full}:{}", onto.head);
    let spec = format!("{}:{full}", plan.commit);
    repo.git(&["push", "--quiet", &lease, "--", &plan.url, &spec], None)
        .await?;
    Ok(())
}

/// The draft pull request for the pushed branch, opened once.
async fn pull_request(
    state: &AppState,
    plan: &Plan,
    target: &PullRequestTarget,
    token: &str,
) -> Result<String> {
    let url = format!(
        "{}/repos/{}/pulls",
        target.api_url.trim_end_matches('/'),
        target.repo
    );
    let owner = target.repo.split('/').next().unwrap_or_default();
    let head = format!("{owner}:{}", plan.branch);
    let send = |request: reqwest::RequestBuilder| {
        request
            .bearer_auth(token)
            .header("accept", "application/vnd.github+json")
            .header("user-agent", "sentra-agent-runtime")
            .send()
    };
    let mut listing = url::Url::parse(&url)?;
    listing
        .query_pairs_mut()
        .append_pair("head", &head)
        .append_pair("state", "all");
    let found = send(state.egress_http.get(listing.as_str())).await?;
    ensure!(
        found.status().is_success(),
        "the Git host answered {} when asked for pull requests",
        found.status()
    );
    let found: Value = found.json().await?;
    if let Some(existing) = found[0]["html_url"].as_str() {
        return Ok(existing.to_string());
    }
    let made = send(state.egress_http.post(&url).json(&json!({
        "title": plan.title,
        "body": plan.description,
        "head": plan.branch,
        "base": plan.base,
        "draft": true,
    })))
    .await?;
    ensure!(
        made.status().is_success(),
        "the Git host answered {} when asked to open the pull request",
        made.status()
    );
    let made: Value = made.json().await?;
    made["html_url"]
        .as_str()
        .map(str::to_string)
        .context("the Git host did not return the pull request's address")
}

/// Mark `commit` as one a person approved.
async fn commit_status(
    state: &AppState,
    target: &PullRequestTarget,
    token: &str,
    commit: &str,
    context: &str,
) -> Result<()> {
    let url = format!(
        "{}/repos/{}/statuses/{commit}",
        target.api_url.trim_end_matches('/'),
        target.repo
    );
    let made = state
        .egress_http
        .post(&url)
        .bearer_auth(token)
        .header("accept", "application/vnd.github+json")
        .header("user-agent", "sentra-agent-runtime")
        .json(&json!({
            "state": "success",
            "context": context,
            "description": "Changeset and push approved in Sentra",
        }))
        .send()
        .await?;
    ensure!(
        made.status().is_success(),
        "the Git host answered {} when asked to set the commit status",
        made.status()
    );
    Ok(())
}

/// One line of the audit record per write to the remote.
async fn journal(
    state: &AppState,
    record: &ApprovalRecord,
    plan: &Plan,
    action: &str,
    error: Option<&anyhow::Error>,
) {
    let mut detail = json!({"approval_id": record.id, "changeset_id": plan.changeset_id,
        "branch": plan.branch, "commit": plan.commit});
    let phase = match error {
        None => AuditPhase::Performed,
        Some(e) => {
            detail["error"] = json!(format!("{e:#}"));
            AuditPhase::Failed
        }
    };
    audit(
        state,
        record.session_id,
        phase,
        action,
        record.subject.clone(),
        detail,
    )
    .await;
}

async fn run(state: &AppState, record: &ApprovalRecord) -> Result<Value> {
    let dir = work_dir(state, record.id);
    let raw = tokio::fs::read(dir.join("plan.json"))
        .await
        .context("there is no prepared publication for this approval")?;
    let plan: Plan = serde_json::from_slice(&raw)?;
    let pinned = record
        .planned_action
        .as_ref()
        .and_then(|p| p["commit"].as_str());
    ensure!(
        plan.session_id == record.session_id && pinned == Some(plan.commit.as_str()),
        "the prepared publication does not match what was approved"
    );
    let remote = load_remote(state, &plan.remote)
        .await?
        .context("the remote is no longer configured")?;
    let session = state
        .store
        .get_session(record.session_id)
        .await
        .context("session not found")?;
    ensure!(
        remote.url == plan.url
            && remote.base == plan.base
            && remote.pull_request == plan.pull_request
            && remote.agents.contains(&session.agent),
        "the remote's configuration changed after this was prepared"
    );
    // The rules may have changed since the person was asked.
    let root = remote.guest_root.trim_end_matches('/');
    let prepared: Vec<(String, bool)> = record
        .planned_action
        .as_ref()
        .and_then(|p| p["files"].as_array())
        .context("the approval lists no files")?
        .iter()
        .map(|f| {
            let path = f["path"].as_str().context("a file has no path")?;
            Ok((format!("{root}/{path}"), f["change"] == "deleted"))
        })
        .collect::<Result<_>>()?;
    let changeset = plan.changeset_id.to_string();
    crate::data_policy::enforce(
        state,
        &session,
        Access::Publish,
        "push",
        &changeset,
        Ok(prepared.iter().map(|(p, d)| (p.as_str(), *d)).collect()),
    )
    .await
    .map_err(|e| anyhow::anyhow!("{}", e.message()))?;
    let token = token(&remote)?;
    let repo = Repo {
        dir,
        token: token.clone(),
        url: plan.url.clone(),
    };
    // Content rules may be new since the person was asked. The commit is the one they approved.
    let files = record
        .planned_action
        .as_ref()
        .and_then(|p| p["files"].as_array())
        .context("the approval lists no files")?;
    let contents = committed(&repo, &plan.commit, files).await?;
    crate::data_policy::enforce_contents(state, &session, "push", &changeset, &contents)
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.message()))?;
    let pushed = match &plan.follow_up {
        Some(onto) => {
            ensure!(
                remote.follow_up.is_some(),
                "follow_up was turned off after this was prepared"
            );
            if let Some(why) = state.store.halt.blocked(&session.agent).await {
                bail!("{why}");
            }
            push_follow_up(state, &remote, &repo, &plan, onto).await
        }
        None => push(&repo, &plan).await,
    };
    journal(state, record, &plan, "git.push", pushed.as_ref().err()).await;
    pushed?;
    let mut result = json!({"branch": plan.branch, "commit": plan.commit});
    if let Some(onto) = &plan.follow_up {
        git_follow_up::record_push(state, onto.origin, record.session_id, &plan.commit)?;
        result["pull_request_url"] = json!(onto.pull_request_url);
    } else if let Some(target) = &plan.pull_request {
        let opened = pull_request(state, &plan, target, token.as_deref().unwrap_or_default()).await;
        journal(
            state,
            record,
            &plan,
            "git.pull_request",
            opened.as_ref().err(),
        )
        .await;
        result["pull_request_url"] = json!(opened?);
    }
    // After the pull request, and never failing the publication: the commit is already out.
    if let (Some(context), Some(target)) = (&remote.status_context, &plan.pull_request) {
        let set = commit_status(
            state,
            target,
            token.as_deref().unwrap_or_default(),
            &plan.commit,
            context,
        )
        .await;
        journal(state, record, &plan, "git.status", set.as_ref().err()).await;
        match set {
            Ok(()) => result["status_context"] = json!(context),
            Err(error) => result["status_error"] = json!(format!("{error:#}")),
        }
    }
    Ok(result)
}

/// Carry out a decided `git-publish` approval. Returns the record with its result.
pub(crate) async fn settle(
    state: &AppState,
    record: &ApprovalRecord,
) -> Result<ApprovalRecord, ApiError> {
    let _guard = LOCK.lock().await;
    let record = state
        .store
        .get_approval(record.id)
        .await
        .ok_or_else(|| ApiError::not_found("approval not found"))?;
    if record.status != ApprovalStatus::Approved {
        discard(&work_dir(state, record.id)).await;
        return Ok(record);
    }
    if published(&record) {
        return Ok(record);
    }
    match run(state, &record).await {
        Ok(result) => {
            let updated = state
                .store
                .set_publish_result(record.id, result)
                .await
                .map_err(ApiError::internal)?
                .unwrap_or(record);
            discard(&work_dir(state, updated.id)).await;
            Ok(updated)
        }
        Err(e) => {
            let why = format!("{e:#}");
            if let Err(error) = state.store.set_apply_error(record.id, why.clone()).await {
                tracing::error!(%error, approval_id = %record.id, "failed to record the publish error");
            }
            Err(ApiError::bad_gateway(format!(
                "your decision is recorded, but the changes were not fully published: {why}"
            )))
        }
    }
}

/// A person approved and the host applied a changeset: ask about publishing it to each remote with `publish_on_apply`.
pub(crate) async fn after_apply(
    state: &Arc<AppState>,
    session: &SessionRecord,
    approval: &ApprovalRecord,
) {
    let Some(changeset) = changeset_of(approval).and_then(|c| Uuid::parse_str(c).ok()) else {
        return;
    };
    if session.shadow {
        return;
    }
    let remotes = match load_remotes(state).await {
        Ok(remotes) => remotes,
        Err(error) => {
            tracing::warn!(%error, "the git remotes could not be read");
            return;
        }
    };
    for remote in remotes {
        if !remote.publish_on_apply || !remote.agents.contains(&session.agent) {
            continue;
        }
        let request = PublishRequest {
            remote: remote.name.clone(),
            title: None,
            description: None,
            base_commit: None,
            on_apply: true,
        };
        let asked = publish_changeset(
            State(state.clone()),
            Path((session.id, changeset)),
            Json(request),
        )
        .await;
        if let Err(error) = asked {
            audit(
                state,
                session.id,
                AuditPhase::Failed,
                "git.prepare",
                Some(remote.name.clone()),
                json!({"changeset_id": changeset, "error": error.message()}),
            )
            .await;
        }
    }
}

/// Remove what a session's undecided or failed publications left on the host.
pub(crate) async fn forget_session(state: &AppState, session: Uuid) {
    for record in state.store.approvals_of_session(session).await {
        if matches!(
            record.kind,
            ApprovalKind::GitPublish | ApprovalKind::GitReview
        ) {
            discard(&work_dir(state, record.id)).await;
        }
    }
}

#[cfg(test)]
#[path = "git_publish_tests.rs"]
mod tests;
