// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! `git_review`, commit statuses and `publish_on_apply`, against the same fakes as publishing. Nothing here talks to a
//! real Git host.

use super::*;
use crate::{authz::Scope, egress::broker_router};
use axum::response::IntoResponse;
use std::sync::atomic::Ordering;

const HEAD: &str = "1111111111111111111111111111111111111111";

pub(super) fn routes(fake: Fake) -> Router {
    let (read, write, status) = (fake.clone(), fake.clone(), fake);
    Router::new()
        .route(
            "/repos/o/r/pulls/1/reviews",
            get(move || async move {
                let seeded = read
                    .hub
                    .lock()
                    .unwrap()
                    .get("/repos/o/r/pulls/1/reviews")
                    .cloned();
                let mut all = seeded
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default();
                all.extend(read.reviews.lock().unwrap().clone());
                Json(Value::Array(all))
            })
            .post(
                move |headers: axum::http::HeaderMap, Json(mut body): Json<Value>| async move {
                    body["authorization"] = json!(headers["authorization"].to_str().unwrap());
                    body["html_url"] = json!("https://git.example/o/r/pull/1#review");
                    write.reviews.lock().unwrap().push(body.clone());
                    // The review is taken but the answer is lost.
                    if write.lose_answer.swap(false, Ordering::SeqCst) {
                        return StatusCode::BAD_GATEWAY.into_response();
                    }
                    Json(body).into_response()
                },
            ),
        )
        .route(
            "/repos/o/r/statuses/{sha}",
            post(
                move |Path(sha): Path<String>, Json(mut body): Json<Value>| async move {
                    if status.fail_status.load(Ordering::SeqCst) {
                        return StatusCode::FORBIDDEN;
                    }
                    body["sha"] = json!(sha);
                    status.statuses.lock().unwrap().push(body);
                    StatusCode::CREATED
                },
            ),
        )
}

impl World {
    fn set_remote(&mut self, key: &str, value: Value) {
        self.config["remotes"][0][key] = value;
        std::fs::write(&self.config_file, self.config.to_string()).unwrap();
    }

    async fn reviewing() -> Self {
        let mut w = Self::new().await;
        w.set_remote("review_comments", json!(true));
        w.pull("open");
        w
    }

    fn pull(&self, state: &str) {
        self.fake.hub.lock().unwrap().insert(
            "/repos/o/r/pulls/1".into(),
            json!({"number": 1, "state": state, "head": {"sha": HEAD}}),
        );
    }

    /// What the agent's cell sends to the broker.
    async fn propose(&self, capability: &str, body: Value) -> (StatusCode, Value) {
        let request = axum::http::Request::post("/v1/git/review")
            .header("content-type", "application/json")
            .header("x-zyvor-session-id", self.session.id.to_string())
            .header("x-zyvor-egress-capability", capability)
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        let response = broker_router(self.state.clone())
            .oneshot(request)
            .await
            .unwrap();
        let status = response.status();
        let raw = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, serde_json::from_slice(&raw).unwrap_or_default())
    }

    async fn proposed(&self) -> Uuid {
        let (status, body) = self.propose("cap", review()).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        body["approval_id"].as_str().unwrap().parse().unwrap()
    }

    fn posted(&self) -> Vec<Value> {
        self.fake.reviews.lock().unwrap().clone()
    }
}

fn review() -> Value {
    json!({"remote": "app", "pull_number": 1, "body": "Looks close.",
        "comments": [{"path": "app.txt", "line": 1, "body": "Why two?"}]})
}

async fn as_user(
    w: &World,
    id: Uuid,
    decision: ApprovalStatus,
) -> Result<Json<ApprovalRecord>, ApiError> {
    decide_approval(
        State(w.state.clone()),
        Extension(Principal::User {
            id: "u".into(),
            scopes: vec![Scope::Approve],
        }),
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
}

#[tokio::test]
async fn an_agents_review_is_posted_only_as_shown_and_only_after_approval() {
    let w = World::reviewing().await;
    let id = w.proposed().await;
    let asked = w.state.store.get_approval(id).await.unwrap();
    assert_eq!(asked.kind, ApprovalKind::GitReview);
    assert_eq!(asked.status, ApprovalStatus::Pending);
    let shown = asked.preview.as_ref().unwrap().to_string();
    for text in ["Looks close.", "app.txt:1 (RIGHT)", "Why two?", HEAD] {
        assert!(shown.contains(text), "{text}: {shown}");
    }
    let journal_side = asked.planned_action.unwrap().to_string();
    assert!(!journal_side.contains("Why two?") && !journal_side.contains("Looks close."));
    assert!(w.posted().is_empty());

    // The head moving afterwards does not move the review.
    w.pull("open");
    let done = w.decide(id, ApprovalStatus::Approved).await.unwrap();
    let posted = w.posted();
    assert_eq!(posted.len(), 1);
    assert_eq!(posted[0]["event"], "COMMENT");
    assert_eq!(posted[0]["commit_id"], HEAD);
    assert_eq!(posted[0]["authorization"], "Bearer test-token");
    let marker = format!("<!-- sentra-review:{} -->", id.simple());
    assert_eq!(posted[0]["body"], format!("Looks close.\n\n{marker}"));
    assert_eq!(posted[0]["comments"][0]["side"], "RIGHT");
    assert_eq!(
        posted[0]["comments"][0]["body"],
        format!("Why two?\n\n{marker}")
    );
    assert_eq!(
        done.planned_action.unwrap()["result"]["review_url"],
        "https://git.example/o/r/pull/1#review"
    );
    let actions = w.actions().await;
    for action in ["approval.git-review", "git.review"] {
        assert!(actions.iter().any(|a| a == action), "{action}: {actions:?}");
    }
}

#[tokio::test]
async fn a_retry_after_a_lost_answer_does_not_post_twice() {
    let w = World::reviewing().await;
    let id = w.proposed().await;
    w.fake.lose_answer.store(true, Ordering::SeqCst);
    let error = w.decide(id, ApprovalStatus::Approved).await.unwrap_err();
    assert!(
        error.message().contains("not posted"),
        "{}",
        error.message()
    );
    let record = w.state.store.get_approval(id).await.unwrap();
    assert!(crate::git_review::retryable(&record));
    let done = crate::git_review::settle(&w.state, &record).await.unwrap();
    assert!(done.apply_error.is_none());
    assert_eq!(w.posted().len(), 1);
}

#[tokio::test]
async fn a_review_is_refused_before_anyone_is_asked() {
    let mut w = World::reviewing().await;
    assert_eq!(
        w.propose("wrong", review()).await.0,
        StatusCode::UNAUTHORIZED
    );
    for (change, value) in [
        ("remote", json!("other")),
        ("body", json!("  ")),
        ("body", json!(format!("token ghp_{}", "A1b2C3d4".repeat(5)))),
        ("pull_number", json!(0)),
        (
            "comments",
            json!([{"path": "../x", "line": 1, "body": "b"}]),
        ),
        (
            "comments",
            json!([{"path": "/etc/x", "line": 1, "body": "b"}]),
        ),
        ("comments", json!([{"path": "x", "line": 0, "body": "b"}])),
        (
            "comments",
            json!([{"path": "x", "line": 1, "body": "b", "side": "UP"}]),
        ),
        (
            "comments",
            json!(vec![json!({"path": "x", "line": 1, "body": "b"}); 21]),
        ),
    ] {
        let mut body = review();
        body[change] = value;
        let (status, answer) = w.propose("cap", body.clone()).await;
        assert!(status.is_client_error(), "{body}: {status} {answer}");
    }
    w.pull("closed");
    assert_eq!(w.propose("cap", review()).await.0, StatusCode::BAD_GATEWAY);
    w.pull("open");
    w.set_remote("agents", json!(["another"]));
    assert_eq!(w.propose("cap", review()).await.0, StatusCode::NOT_FOUND);
    w.set_remote("agents", json!(["a"]));
    w.set_remote("review_comments", json!(false));
    assert_eq!(w.propose("cap", review()).await.0, StatusCode::NOT_FOUND);
    assert!(w.state.store.approvals_of_session(w.session.id).await.len() == 1);

    w.set_remote("review_comments", json!(true));
    for _ in 0..3 {
        w.proposed().await;
    }
    assert_eq!(
        w.propose("cap", review()).await.0,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn only_the_operator_can_approve_and_a_denied_review_is_dropped() {
    let mut w = World::reviewing().await;
    let id = w.proposed().await;
    let refused = as_user(&w, id, ApprovalStatus::Approved).await.unwrap_err();
    assert!(refused.message().contains("operator"));
    w.decide(id, ApprovalStatus::Denied).await.unwrap();
    assert!(w.posted().is_empty());
    assert!(!crate::git_publish::work_dir(&w.state, id).exists());

    // Turning the remote off after the question stops the post.
    let id = w.proposed().await;
    w.set_remote("review_comments", json!(false));
    w.decide(id, ApprovalStatus::Approved).await.unwrap_err();
    assert!(w.posted().is_empty());
}

#[tokio::test]
async fn a_commit_status_is_set_on_what_was_pushed_and_its_failure_keeps_the_publication() {
    let mut w = World::new().await;
    w.set_remote("status_context", json!("sentra/approved"));
    let asked = w.publish().await.unwrap();
    assert!(asked.prompt.contains("sentra/approved"), "{}", asked.prompt);
    assert!(w.fake.statuses.lock().unwrap().is_empty());
    let done = w.decide(asked.id, ApprovalStatus::Approved).await.unwrap();
    let planned = done.planned_action.unwrap();
    let statuses = w.fake.statuses.lock().unwrap().clone();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0]["sha"], planned["commit"]);
    assert_eq!(statuses[0]["state"], "success");
    assert_eq!(statuses[0]["context"], "sentra/approved");
    assert_eq!(planned["result"]["status_context"], "sentra/approved");
    assert!(w.actions().await.iter().any(|a| a == "git.status"));

    let mut w = World::new().await;
    w.set_remote("status_context", json!("sentra/approved"));
    w.fake.fail_status.store(true, Ordering::SeqCst);
    let asked = w.publish().await.unwrap();
    let done = w.decide(asked.id, ApprovalStatus::Approved).await.unwrap();
    let result = done.planned_action.unwrap()["result"].clone();
    assert!(result["status_error"].as_str().unwrap().contains("403"));
    assert!(result["pull_request_url"].is_string() && done.apply_error.is_none());
}

async fn apply_one(w: &World) -> Vec<ApprovalRecord> {
    let record: ApprovalRecord = serde_json::from_value(json!({
        "id": Uuid::new_v4(), "session_id": w.session.id, "kind": "changeset", "subject": CS,
        "planned_action": {"changeset_id": CS}, "prompt": "apply?", "status": "pending",
        "created_at": Utc::now(),
    }))
    .unwrap();
    // Only this one is applied: the world's own approved changeset would count as already published.
    w.state.store.save_approval(record.clone()).await.unwrap();
    w.decide(record.id, ApprovalStatus::Approved).await.unwrap();
    w.state
        .store
        .approvals_of_session(w.session.id)
        .await
        .into_iter()
        .filter(|a| a.kind == ApprovalKind::GitPublish)
        .collect()
}

#[tokio::test]
async fn publish_on_apply_asks_about_the_push_and_pushes_nothing() {
    let w = World::new().await;
    assert!(apply_one(&w).await.is_empty(), "off by default");

    let mut w = World::new().await;
    w.set_remote("publish_on_apply", json!(true));
    let asked = apply_one(&w).await;
    assert_eq!(asked.len(), 1, "{:?}", w.actions().await);
    assert_eq!(asked[0].status, ApprovalStatus::Pending);
    assert_eq!(w.branches(), "refs/heads/main");

    // Nobody asked for it, so the session's user cannot approve it.
    let refused = as_user(&w, asked[0].id, ApprovalStatus::Approved)
        .await
        .unwrap_err();
    assert!(refused.message().contains("operator"));
    assert_eq!(w.branches(), "refs/heads/main");
    w.decide(asked[0].id, ApprovalStatus::Approved)
        .await
        .unwrap();
    assert!(w.branches().contains("refs/heads/sentra/"));
}

#[test]
fn the_new_remote_settings_are_checked() {
    let remote = |extra: Value| {
        let mut r = json!({"name": "app", "url": "/r.git", "base": "main", "guest_root": "/w/app"});
        for (k, v) in extra.as_object().unwrap() {
            r[k] = v.clone();
        }
        check_remote(&serde_json::from_value(r).unwrap())
    };
    assert!(remote(json!({})).is_ok());
    assert!(remote(json!({"review_comments": true})).is_err());
    assert!(remote(json!({"status_context": "x"})).is_err());
    let pr = json!({"api_url": "https://api.github.com", "repo": "o/r"});
    let with = |context: &str| {
        remote(json!({"pull_request": pr, "token_env": "T", "status_context": context}))
    };
    assert!(with("sentra/approved").is_ok());
    assert!(with("  ").is_err() && with("a\nb").is_err() && with(&"x".repeat(101)).is_err());
}
