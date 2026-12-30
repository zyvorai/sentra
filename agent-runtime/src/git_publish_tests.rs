// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Against a local bare repository, a fake FluxVM whose "sandbox" is a temporary directory, and a fake Git host API.

use super::*;
use crate::{
    app::{decide_approval, public_router, tests::running_session},
    authz::Principal,
    model::{DecideApprovalRequest, SessionStatus},
};
use axum::{
    routing::{get, post},
    Extension, Router,
};
use std::sync::Mutex as StdMutex;
use tower::ServiceExt;

#[path = "git_follow_up_tests.rs"]
mod follow_up;
#[path = "git_review_tests.rs"]
mod review;

const CS: &str = "00000000-0000-0000-0000-00000000c0de";

fn git(dir: &FsPath, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@localhost",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[derive(Clone, Default)]
struct Fake {
    changes: Arc<StdMutex<Value>>,
    staged: Arc<StdMutex<Value>>,
    state: Arc<StdMutex<String>>,
    commands: Arc<StdMutex<Vec<String>>>,
    pulls: Arc<StdMutex<Vec<Value>>>,
    fail_pull: Arc<std::sync::atomic::AtomicBool>,
    /// Other Git host API answers, by path.
    hub: Arc<StdMutex<std::collections::HashMap<String, Value>>>,
    /// Whether each request for a job log's storage carried a credential.
    log_auth: Arc<StdMutex<Vec<bool>>>,
    reviews: Arc<StdMutex<Vec<Value>>>,
    statuses: Arc<StdMutex<Vec<Value>>>,
    lose_answer: Arc<std::sync::atomic::AtomicBool>,
    fail_status: Arc<std::sync::atomic::AtomicBool>,
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// FluxVM and the Git host API in one server. `process` runs the command with the local shell, so the guest is a
/// temporary directory.
async fn fake_server(fake: Fake) -> String {
    let f = fake.clone();
    let changeset = move |Path((sandbox, cs)): Path<(Uuid, Uuid)>| async move {
        Json(json!({
            "id": cs, "sandbox_id": sandbox, "state": *f.state.lock().unwrap(), "command": "make change",
            "changes": *f.changes.lock().unwrap(), "staged": *f.staged.lock().unwrap(),
        }))
    };
    let f = fake.clone();
    let process = move |Json(body): Json<Value>| async move {
        let command = body["command"].as_str().unwrap().to_string();
        f.commands.lock().unwrap().push(command.clone());
        // Only the read of a guest file is run. Whatever else provisioning asks for is answered, never run here.
        if !command.starts_with("f=") {
            return Json(json!({"exit_code": 0, "stdout": ""}));
        }
        let out = Command::new("sh")
            .args(["-c", &command])
            .output()
            .await
            .unwrap();
        Json(
            json!({"exit_code": out.status.code(), "stdout": String::from_utf8_lossy(&out.stdout)}),
        )
    };
    let f = fake.clone();
    let list = move || async move { Json(Value::Array(f.pulls.lock().unwrap().clone())) };
    let f = fake.clone();
    let create = move |headers: axum::http::HeaderMap, Json(mut body): Json<Value>| async move {
        if f.fail_pull.load(std::sync::atomic::Ordering::SeqCst) {
            return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({})));
        }
        body["authorization"] = json!(headers["authorization"].to_str().unwrap());
        body["html_url"] = json!("https://git.example/o/r/pull/1");
        f.pulls.lock().unwrap().push(body.clone());
        (StatusCode::CREATED, Json(body))
    };
    serve(
        follow_up::routes(fake.clone())
            .merge(review::routes(fake.clone()))
            .route("/v1/sandboxes/{id}/changesets/{cs}", get(changeset.clone()))
            .route(
                "/v1/sandboxes/{id}/changesets/{cs}/{verb}",
                post(move |Path((sandbox, cs, _)): Path<(Uuid, Uuid, String)>| {
                    changeset(Path((sandbox, cs)))
                }),
            )
            .route("/v1/sandboxes/{id}/process", post(process))
            .route("/repos/o/r/pulls", get(list).post(create)),
    )
    .await
}

struct World {
    _tmp: tempfile::TempDir,
    remote: PathBuf,
    seed: PathBuf,
    guest: PathBuf,
    fake: Fake,
    state: Arc<AppState>,
    session: SessionRecord,
    config: Value,
    config_file: PathBuf,
    data_policy: PathBuf,
}

impl World {
    /// A bare remote with `main` holding `app.txt`, `old.txt` and `run.sh`; a guest copy the "agent" then edited.
    async fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let remote = tmp.path().join("remote.git");
        let seed = tmp.path().join("seed");
        let guest = tmp.path().join("guest");
        std::fs::create_dir_all(&seed).unwrap();
        std::fs::create_dir_all(guest.join("new dir")).unwrap();
        git(
            tmp.path(),
            &[
                "init",
                "-q",
                "--bare",
                "--initial-branch=main",
                "remote.git",
            ],
        );
        git(&seed, &["init", "-q", "--initial-branch=main"]);
        std::fs::write(seed.join("app.txt"), "one\n").unwrap();
        std::fs::write(seed.join("old.txt"), "gone soon\n").unwrap();
        std::fs::write(seed.join("run.sh"), "echo\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["update-index", "--chmod=+x", "run.sh"]);
        git(&seed, &["commit", "-qm", "seed"]);
        git(&seed, &["push", "-q", remote.to_str().unwrap(), "main"]);

        std::fs::write(guest.join("app.txt"), "two\n").unwrap();
        std::fs::write(guest.join("run.sh"), "echo hi\n").unwrap();
        std::fs::write(guest.join("new dir/it's, new.txt"), "hello\n").unwrap();

        let fake = Fake::default();
        let root = guest.to_str().unwrap();
        *fake.state.lock().unwrap() = "applied".into();
        *fake.changes.lock().unwrap() = json!({
            "added": [format!("{root}/new dir/it's, new.txt"), "/tmp/scratch.log"],
            "modified": [format!("{root}/app.txt"), format!("{root}/run.sh")],
            "deleted": [format!("{root}/old.txt")],
        });
        *fake.staged.lock().unwrap() = json!({});
        let url = fake_server(fake.clone()).await;

        let config_file = tmp.path().join("remotes.json");
        let token_var = format!("SENTRA_TEST_GIT_TOKEN_{}", Uuid::new_v4().simple());
        std::env::set_var(&token_var, "test-token");
        let config = json!({"remotes": [{
            "name": "app", "url": remote, "base": "main", "guest_root": root, "agents": ["a"],
            "token_env": token_var, "pull_request": {"api_url": url, "repo": "o/r"},
        }]});
        std::fs::write(&config_file, config.to_string()).unwrap();

        let base = crate::goals::tests::test_state_with_fluxvm(&url).await;
        let mut cfg = base.config.clone();
        cfg.git_remotes_file = Some(config_file.clone());
        let data_policy = tmp.path().join("data-policy.json");
        std::fs::write(&data_policy, r#"{"rules":[]}"#).unwrap();
        cfg.data_policy_file = Some(data_policy.clone());
        cfg.egress_advertise_host = Some("10.0.0.1".into());
        let state = AppState::from_config(cfg).await.unwrap();
        let session = running_session(&state, SessionStatus::Running).await;
        let world = Self {
            _tmp: tmp,
            remote,
            seed,
            guest,
            fake,
            state,
            session,
            config,
            config_file,
            data_policy,
        };
        world.changeset_approval(ApprovalStatus::Approved).await;
        world
    }

    async fn changeset_approval(&self, status: ApprovalStatus) {
        let record: ApprovalRecord = serde_json::from_value(json!({
            "id": Uuid::new_v4(), "session_id": self.session.id, "kind": "changeset",
            "planned_action": {"changeset_id": CS}, "prompt": "apply?", "status": status,
            "created_at": Utc::now(),
        }))
        .unwrap();
        self.state.store.save_approval(record).await.unwrap();
    }

    async fn publish_with(&self, extra: Value) -> Result<ApprovalRecord, ApiError> {
        let mut body = json!({"remote": "app", "title": "Say two", "description": "Why."});
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        publish_changeset(
            State(self.state.clone()),
            Path((self.session.id, CS.parse().unwrap())),
            Json(serde_json::from_value(body).unwrap()),
        )
        .await
        .map(|(_, Json(r))| r)
    }

    async fn publish(&self) -> Result<ApprovalRecord, ApiError> {
        self.publish_with(json!({})).await
    }

    async fn decide(&self, id: Uuid, decision: ApprovalStatus) -> Result<ApprovalRecord, ApiError> {
        decide_approval(
            State(self.state.clone()),
            Extension(Principal::Operator),
            Path(id),
            Json(DecideApprovalRequest {
                decision,
                scope: None,
                comment: None,
                device_id: None,
                signature: None,
            }),
        )
        .await
        .map(|Json(r)| r)
    }

    fn branches(&self) -> String {
        git(
            &self.remote,
            &["for-each-ref", "--format=%(refname)", "refs/heads"],
        )
    }

    fn show(&self, spec: &str) -> String {
        git(&self.remote, &["show", spec])
    }

    async fn actions(&self) -> Vec<String> {
        self.state
            .store
            .audit
            .list(Some(self.session.id), 100)
            .await
            .unwrap()
            .into_iter()
            .map(|e| e.action)
            .collect()
    }
}

#[tokio::test]
async fn nothing_reaches_the_remote_until_approved_and_what_was_shown_is_pushed() {
    let w = World::new().await;
    let asked = w.publish().await.unwrap();
    assert_eq!(asked.kind, ApprovalKind::GitPublish);
    assert_eq!(asked.status, ApprovalStatus::Pending);
    let diff = asked.preview.as_ref().unwrap()["fields"][2]["value"]
        .as_str()
        .unwrap();
    assert!(diff.contains("-one\n+two"), "{diff}");
    assert!(diff.contains("-gone soon"), "{diff}");
    let planned = asked.planned_action.as_ref().unwrap();
    assert_eq!(planned["skipped"][0]["path"], "/tmp/scratch.log");
    // The source is in the preview only, never in what goes to the journal and webhooks.
    assert!(!planned.to_string().contains("gone soon"));
    assert_eq!(w.branches(), "refs/heads/main");
    assert!(w.fake.pulls.lock().unwrap().is_empty());

    // The cell changes, and the session ends, after the person was shown the diff.
    std::fs::write(w.guest.join("app.txt"), "something else\n").unwrap();
    w.state
        .store
        .update_session(w.session.id, |s| s.status = SessionStatus::Completed)
        .await
        .unwrap();

    let done = w.decide(asked.id, ApprovalStatus::Approved).await.unwrap();
    let result = &done.planned_action.as_ref().unwrap()["result"];
    let branch = result["branch"].as_str().unwrap();
    assert!(branch.starts_with("sentra/"));
    assert_eq!(result["pull_request_url"], "https://git.example/o/r/pull/1");
    assert_eq!(w.show(&format!("{branch}:app.txt")), "two");
    assert_eq!(w.show(&format!("{branch}:new dir/it's, new.txt")), "hello");
    assert_eq!(
        git(&w.remote, &["ls-tree", "--name-only", branch]),
        "app.txt\nnew dir\nrun.sh"
    );
    assert!(git(&w.remote, &["ls-tree", branch, "run.sh"]).starts_with("100755"));
    assert_eq!(
        git(&w.remote, &["rev-parse", &format!("{branch}^")]),
        git(&w.remote, &["rev-parse", "main"])
    );
    let pull = w.fake.pulls.lock().unwrap()[0].clone();
    assert_eq!(pull["title"], "Say two");
    assert_eq!(pull["base"], "main");
    assert_eq!(pull["head"], branch);
    assert_eq!(pull["draft"], true);
    assert_eq!(pull["authorization"], "Bearer test-token");
    assert!(pull["body"].as_str().unwrap().starts_with("Why.\n\n"));

    // The token never reached the sandbox, and no Git command ran there.
    for command in w.fake.commands.lock().unwrap().iter() {
        assert!(!command.contains("test-token") && !command.contains("git "));
    }
    let actions = w.actions().await;
    for action in ["approval.git-publish", "git.push", "git.pull_request"] {
        assert!(actions.iter().any(|a| a == action), "{actions:?}");
    }
    assert!(!work_dir(&w.state, asked.id).exists());
}

#[tokio::test]
async fn the_publishable_list_names_remotes_without_their_url_or_token() {
    let w = World::new().await;
    let list = |w: &World| list_publishable(State(w.state.clone()), Path(w.session.id));

    let Json(before) = list(&w).await.unwrap();
    assert_eq!(before["blocked"], Value::Null);
    assert_eq!(before["changesets"][0]["changeset_id"], CS);
    assert_eq!(before["changesets"][0]["publications"], json!([]));
    let remote = before["remotes"][0].as_object().unwrap();
    assert_eq!(remote["name"], "app");
    let mut keys: Vec<&str> = remote.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["base", "name", "repo"]);

    let record = w.publish().await.unwrap();
    w.decide(record.id, ApprovalStatus::Approved).await.unwrap();
    let Json(after) = list(&w).await.unwrap();
    let publication = &after["changesets"][0]["publications"][0];
    assert_eq!(publication["approval_id"], json!(record.id));
    assert_eq!(publication["status"], "approved");
    assert_eq!(publication["published"], true);
    assert!(publication["pull_request_url"].is_string());

    // A remote that does not list this agent is not offered.
    let mut config = w.config.clone();
    config["remotes"][0]["agents"] = json!(["someone-else"]);
    std::fs::write(&w.config_file, config.to_string()).unwrap();
    let Json(other) = list(&w).await.unwrap();
    assert_eq!(other["remotes"], json!([]));
}

#[tokio::test]
async fn a_denied_publication_writes_nothing() {
    let w = World::new().await;
    let asked = w.publish().await.unwrap();
    w.decide(asked.id, ApprovalStatus::Denied).await.unwrap();
    assert_eq!(w.branches(), "refs/heads/main");
    assert!(w.fake.pulls.lock().unwrap().is_empty());
    assert!(!work_dir(&w.state, asked.id).exists());
}

#[tokio::test]
async fn a_failed_pull_request_is_retried_without_pushing_twice() {
    let w = World::new().await;
    let asked = w.publish().await.unwrap();
    w.fake
        .fail_pull
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let error = w
        .decide(asked.id, ApprovalStatus::Approved)
        .await
        .unwrap_err();
    assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
    let record = w.state.store.get_approval(asked.id).await.unwrap();
    assert!(record.apply_error.unwrap().contains("422"));
    let pushed = w.branches();

    w.fake
        .fail_pull
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let retry = || {
        axum::http::Request::post(format!("/v1/approvals/{}/retry-apply", asked.id))
            .body(axum::body::Body::empty())
            .unwrap()
    };
    let app = public_router(w.state.clone());
    let response = app.clone().oneshot(retry()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let record = w.state.store.get_approval(asked.id).await.unwrap();
    assert!(record.apply_error.is_none());
    assert_eq!(w.branches(), pushed);
    assert_eq!(w.fake.pulls.lock().unwrap().len(), 1);
    // Done: there is nothing left to retry.
    let response = app.oneshot(retry()).await.unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn only_an_approved_applied_changeset_and_a_permitted_agent_can_publish() {
    let w = World::new().await;
    *w.fake.state.lock().unwrap() = "pending".into();
    let error = w.publish().await.unwrap_err();
    assert_eq!(error.status(), StatusCode::CONFLICT);
    *w.fake.state.lock().unwrap() = "applied".into();

    let first = w.publish().await.unwrap();
    assert!(w.publish().await.unwrap_err().message().contains("already"));
    w.decide(first.id, ApprovalStatus::Denied).await.unwrap();

    let mut config = w.config.clone();
    config["remotes"][0]["agents"] = json!(["someone-else"]);
    std::fs::write(&w.config_file, config.to_string()).unwrap();
    assert_eq!(
        w.publish().await.unwrap_err().status(),
        StatusCode::FORBIDDEN
    );

    // No approval for the changeset at all.
    std::fs::write(&w.config_file, w.config.to_string()).unwrap();
    let other = running_session(&w.state, SessionStatus::Running).await;
    let w = World {
        session: other,
        ..w
    };
    w.changeset_approval(ApprovalStatus::Denied).await;
    assert!(w
        .publish()
        .await
        .unwrap_err()
        .message()
        .contains("approved and applied"));
}

#[tokio::test]
async fn a_remote_that_changed_after_the_question_is_not_written_to() {
    let w = World::new().await;
    let asked = w.publish().await.unwrap();
    let mut config = w.config.clone();
    config["remotes"][0]["base"] = json!("release");
    std::fs::write(&w.config_file, config.to_string()).unwrap();
    assert!(w.decide(asked.id, ApprovalStatus::Approved).await.is_err());
    assert_eq!(w.branches(), "refs/heads/main");
}

#[tokio::test]
async fn an_older_base_commit_keeps_newer_remote_work() {
    let w = World::new().await;
    let old = git(&w.seed, &["rev-parse", "HEAD"]);
    std::fs::write(w.seed.join("other.txt"), "theirs\n").unwrap();
    git(&w.seed, &["add", "."]);
    git(&w.seed, &["commit", "-qm", "more"]);
    git(&w.seed, &["push", "-q", w.remote.to_str().unwrap(), "main"]);

    let asked = w.publish_with(json!({"base_commit": old})).await.unwrap();
    let done = w.decide(asked.id, ApprovalStatus::Approved).await.unwrap();
    let branch = done.planned_action.unwrap()["result"]["branch"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(git(&w.remote, &["rev-parse", &format!("{branch}^")]), old);

    let w2 = World::new().await;
    let error = w2
        .publish_with(json!({"base_commit": "0".repeat(40)}))
        .await
        .unwrap_err();
    assert!(
        error.message().contains("base_commit"),
        "{}",
        error.message()
    );
}

#[tokio::test]
async fn unsafe_files_are_refused_before_anyone_is_asked() {
    for (name, content, why) in [
        ("key.pem", &b"-----BEGIN PRIVATE KEY-----\n"[..], "secret"),
        ("blob.bin", &b"a\0b"[..], "not a text file"),
        (".git/config", &b"x"[..], "safely"),
    ] {
        let w = World::new().await;
        let file = w.guest.join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, content).unwrap();
        *w.fake.changes.lock().unwrap() = json!({"added": [file.to_str().unwrap()]});
        let error = w.publish().await.unwrap_err();
        assert!(error.message().contains(why), "{}", error.message());
        assert!(w
            .state
            .store
            .approvals_of_session(w.session.id)
            .await
            .iter()
            .all(|a| a.kind != ApprovalKind::GitPublish));
    }
    // A link, a file that no longer matches what the changeset wrote, and a change wholly outside the repository.
    let w = World::new().await;
    let root = w.guest.to_str().unwrap().to_string();
    std::os::unix::fs::symlink("/etc/hosts", w.guest.join("link")).unwrap();
    *w.fake.changes.lock().unwrap() = json!({"added": [format!("{root}/link")]});
    assert!(w.publish().await.unwrap_err().message().contains("link"));
    *w.fake.changes.lock().unwrap() = json!({"modified": [format!("{root}/app.txt")]});
    *w.fake.staged.lock().unwrap() = json!({ format!("{root}/app.txt"): {"size": 999} });
    assert!(w.publish().await.unwrap_err().message().contains("size"));
    *w.fake.changes.lock().unwrap() = json!({"added": ["/etc/hosts"]});
    assert!(w
        .publish()
        .await
        .unwrap_err()
        .message()
        .contains("nothing to publish"));
}

#[test]
fn remotes_are_checked() {
    for url in [
        "-oProxyCommand=x",
        "ext::sh -c x",
        "http://example.com/r.git",
        "https://user:pw@example.com/r.git",
    ] {
        assert!(!url_ok(url), "{url}");
    }
    for url in [
        "https://example.com/o/r.git",
        "git@example.com:o/r.git",
        "ssh://git@example.com/r",
    ] {
        assert!(url_ok(url), "{url}");
    }
    assert!(!api_url_ok("http://api.example.com"));
    assert!(!branch_name_ok("main..x") && !branch_name_ok("-x") && branch_name_ok("release/1.2"));
    assert!(repo_path("/w/app", "/w/application/x").is_none());
    assert!(repo_path("/w/app", "/w/app/../x").unwrap().is_err());
}

impl World {
    fn protect(&self, path: &str) {
        let rules = json!({"rules": [{"id": "keep-in", "label": "restricted", "deny": ["publish"],
            "paths": [format!("{}/{path}", self.guest.to_str().unwrap())]}]});
        std::fs::write(&self.data_policy, rules.to_string()).unwrap();
    }
}

#[tokio::test]
async fn a_protected_file_is_not_read_prepared_or_pushed() {
    let w = World::new().await;
    w.protect("app.txt");
    let err = w.publish().await.unwrap_err();
    assert_eq!(err.status(), axum::http::StatusCode::FORBIDDEN);
    assert!(
        w.fake.commands.lock().unwrap().is_empty(),
        "nothing was read"
    );
    assert_eq!(w.branches(), "refs/heads/main");
    let denied = w
        .state
        .store
        .audit
        .list(Some(w.session.id), 100)
        .await
        .unwrap()
        .into_iter()
        .find(|e| e.action == "data.access")
        .unwrap();
    assert_eq!(denied.detail["access"], "publish");
    assert_eq!(denied.detail["stage"], "prepare");
}

#[tokio::test]
async fn a_file_protected_after_the_question_is_not_pushed() {
    let w = World::new().await;
    let asked = w.publish().await.unwrap();
    w.protect("old.txt");
    let err = w
        .decide(asked.id, ApprovalStatus::Approved)
        .await
        .unwrap_err();
    assert!(err.message().contains("data policy"), "{}", err.message());
    assert_eq!(w.branches(), "refs/heads/main");
    assert!(w.fake.pulls.lock().unwrap().is_empty());
}

impl World {
    fn protect_content(&self, marker: &str) {
        let rules = json!({"rules": [], "content": [{"id": "marked", "label": "confidential",
            "markers": [marker]}]});
        std::fs::write(&self.data_policy, rules.to_string()).unwrap();
    }
}

#[tokio::test]
async fn a_file_whose_content_is_protected_is_not_put_to_anyone_or_pushed() {
    let w = World::new().await;
    w.protect_content("HELLO");
    let err = w.publish().await.unwrap_err();
    assert_eq!(err.status(), axum::http::StatusCode::FORBIDDEN);
    assert!(err.message().contains("marked"), "{}", err.message());
    assert_eq!(w.branches(), "refs/heads/main");
    assert!(!w
        .state
        .store
        .approvals_of_session(w.session.id)
        .await
        .iter()
        .any(|a| a.kind == ApprovalKind::GitPublish));

    // A rule added after the question was asked still holds the push.
    w.protect_content("no such text");
    let asked = w.publish().await.unwrap();
    w.protect_content("hello");
    let err = w
        .decide(asked.id, ApprovalStatus::Approved)
        .await
        .unwrap_err();
    assert!(err.message().contains("data policy"), "{}", err.message());
    assert_eq!(w.branches(), "refs/heads/main");
}
