// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Project context end to end: the real public router, broker router and sync loop against a stand-in FluxVM that keeps what each
//! cell was sent and lets a test speak as its worker. The stand-in is not a VM; nothing here checks a sandbox's isolation.

use crate::{
    app::public_router,
    authz::{self, Scope},
    egress::{ask_tests, broker_router},
    model::{DeployAgentRequest, EgressMode, SessionStatus},
    project_context::MAX_PROPOSALS,
    AppState,
};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{Method, Request, StatusCode},
    routing::{any, delete, post},
    Json, Router,
};
use base64::Engine;
use chrono::Utc;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Default)]
struct Cells {
    /// The body of each cell's `run` request.
    runs: HashMap<Uuid, Value>,
    /// What each cell's worker has emitted.
    events: HashMap<Uuid, Vec<Value>>,
    destroyed: HashSet<Uuid>,
}

#[derive(Clone, Default)]
struct Flux(Arc<Mutex<Cells>>);

async fn guest(
    State(flux): State<Flux>,
    method: Method,
    Path((cell, _port, path)): Path<(Uuid, u16, String)>,
    body: axum::body::Bytes,
) -> (StatusCode, Json<Value>) {
    let mut cells = flux.0.lock().unwrap();
    if cells.destroyed.contains(&cell) {
        return (StatusCode::NOT_FOUND, Json(json!({"error": "gone"})));
    }
    let value = match (method.as_str(), path.as_str()) {
        ("GET", "health") => json!({"ok": true}),
        ("GET", "status") => json!({"status": "running"}),
        ("GET", "events") => json!({"items": cells.events.get(&cell).cloned().unwrap_or_default()}),
        ("POST", "run") => {
            cells
                .runs
                .insert(cell, serde_json::from_slice(&body).unwrap());
            json!({"accepted": true})
        }
        _ => json!({}),
    };
    (StatusCode::OK, Json(value))
}

async fn start_flux(flux: Flux) -> String {
    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post(|| async { Json(json!({"id": Uuid::new_v4()})) }),
        )
        .route(
            "/v1/vms/{id}/agent/ping",
            post(|| async { Json(json!({})) }),
        )
        .route(
            "/v1/sandboxes/{id}/fs/write",
            post(|| async { Json(json!({})) }),
        )
        .route(
            "/v1/sandboxes/{id}/process",
            post(|| async { Json(json!({"exit_code": 0, "stdout": "", "stderr": ""})) }),
        )
        .route("/v1/sandboxes/{id}/http/{port}/{*path}", any(guest))
        .route(
            "/v1/vms/{id}",
            delete(|State(f): State<Flux>, Path(id): Path<Uuid>| async move {
                f.0.lock().unwrap().destroyed.insert(id);
                Json(json!({}))
            }),
        )
        .with_state(flux);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

struct World {
    state: Arc<AppState>,
    app: Router,
    flux: Flux,
    /// The project of `coder` and `reviewer`: owner `ana`, `bob` a member, `kim` an approver.
    web: Uuid,
    /// The project of `other`: owner `ana` too, so only the project keeps them apart.
    ops: Uuid,
}

#[derive(Clone, Copy)]
struct Run {
    id: Uuid,
    cell: Uuid,
}

fn op() -> String {
    crate::fixture::text("operator-token")
}

fn user(id: &str, scopes: &[Scope]) -> String {
    let key = authz::signing_key(Some(&op()), None).unwrap();
    authz::mint(&key, id, scopes, 600, Utc::now()).unwrap().0
}

fn person(id: &str) -> String {
    user(id, &[Scope::Read, Scope::Run, Scope::Approve])
}

impl World {
    async fn call(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder()
            .method(method)
            .uri(path)
            .header("authorization", format!("Bearer {token}"));
        if body.is_some() {
            b = b.header("content-type", "application/json");
        }
        let request = b
            .body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
            .unwrap();
        answer(self.app.clone(), request).await
    }

    async fn new() -> World {
        let flux = Flux::default();
        let url = start_flux(flux.clone()).await;
        let (state, _) = ask_tests::state_and_session_cfg(|c| {
            c.fluxvm_url = url;
            c.api_token = Some(op());
            c.egress_advertise_host = Some("10.0.0.1".into());
            c.sync_interval_ms = 50;
        })
        .await;
        for name in ["coder", "reviewer", "other", "loose"] {
            let mut manifest = ask_tests::manifest(EgressMode::Deny, None);
            manifest.max_concurrent_sessions = Some(20);
            state
                .store
                .deploy_agent(DeployAgentRequest {
                    name: name.into(),
                    bundle_base64: base64::engine::general_purpose::STANDARD.encode("agent"),
                    manifest,
                })
                .await
                .unwrap();
        }
        tokio::spawn(crate::app::sync_loop(state.clone()));
        let mut world = World {
            app: public_router(state.clone()),
            state,
            flux,
            web: Uuid::nil(),
            ops: Uuid::nil(),
        };
        for (name, agents, members) in [
            (
                "Web",
                json!(["coder", "reviewer"]),
                json!([{"user_id": "bob"}, {"user_id": "kim", "role": "approver"}]),
            ),
            ("Ops", json!(["other"]), json!([])),
        ] {
            let (status, project) = world
                .call(
                    "POST",
                    "/v1/projects",
                    &op(),
                    Some(
                        json!({"name": name, "owner": "ana", "agents": agents, "members": members}),
                    ),
                )
                .await;
            assert_eq!(status, StatusCode::CREATED, "{project}");
            let id = project["id"].as_str().unwrap().parse().unwrap();
            if name == "Web" {
                world.web = id;
            } else {
                world.ops = id;
            }
        }
        let (status, _) = world
            .call(
                "PUT",
                &format!("/v1/projects/{}/context", world.web),
                &op(),
                Some(json!({"revision": 0, "rules": "Require tests."})),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        world
    }

    /// Start a session and wait until its worker has been sent the run request.
    async fn start(&self, agent: &str, user: Option<&str>) -> Run {
        let mut body = json!({"agent": agent, "input": {"task": "go"}});
        if let Some(u) = user {
            body["user_id"] = json!(u);
        }
        let (status, view) = self.call("POST", "/v1/sessions", &op(), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{view}");
        self.started(view["id"].as_str().unwrap().parse().unwrap())
            .await
    }

    async fn started(&self, id: Uuid) -> Run {
        let cell = self.state.store.get_session(id).await.unwrap().sandbox_id;
        eventually(|| async {
            self.flux.0.lock().unwrap().runs.contains_key(&cell)
                && self.state.store.get_session(id).await.unwrap().status == SessionStatus::Running
        })
        .await;
        Run { id, cell }
    }

    /// Everything the run request carried.
    fn sent(&self, run: Run) -> Value {
        self.flux.0.lock().unwrap().runs[&run.cell].clone()
    }

    /// Speak as the session's worker, and wait for the host to answer each proposal.
    async fn propose(&self, run: Run, data: Value) -> (String, Value) {
        let before = self.answers(run).await.len();
        {
            let mut cells = self.flux.0.lock().unwrap();
            let events = cells.events.entry(run.cell).or_default();
            let seq = events.len() + 1;
            events.push(json!({"seq": seq, "kind": "project.propose", "data": data, "timestamp": "2026-01-01T00:00:00Z"}));
        }
        eventually(|| async { self.answers(run).await.len() > before }).await;
        self.answers(run).await.pop().unwrap()
    }

    async fn answers(&self, run: Run) -> Vec<(String, Value)> {
        self.state
            .store
            .events_after(run.id, 0)
            .await
            .unwrap()
            .into_iter()
            .filter(|e| e.kind.starts_with("host.project."))
            .map(|e| (e.kind, e.data))
            .collect()
    }

    /// Propose and expect it to be queued; the proposal's id.
    async fn queued(&self, run: Run, data: Value) -> Uuid {
        let (kind, answer) = self.propose(run, data).await;
        assert_eq!(kind, "host.project.proposed", "{answer}");
        answer["proposal_id"].as_str().unwrap().parse().unwrap()
    }

    async fn refused(&self, run: Run, data: Value) -> String {
        let (kind, answer) = self.propose(run, data).await;
        assert_eq!(kind, "host.project.proposal_refused", "{answer}");
        answer["reason"].as_str().unwrap().to_string()
    }

    async fn decide(&self, project: Uuid, proposal: Uuid, verb: &str, token: &str) -> StatusCode {
        self.call(
            "POST",
            &format!("/v1/projects/{project}/proposals/{proposal}/{verb}"),
            token,
            None,
        )
        .await
        .0
    }

    /// The session asks the broker for a note by key, with its own capability.
    async fn lookup(&self, run: Run, key: &str) -> (StatusCode, Value) {
        let capability = self
            .state
            .store
            .get_session(run.id)
            .await
            .unwrap()
            .capability_token;
        let request = Request::builder()
            .uri(format!("/v1/project/notes/{key}"))
            .header("x-zyvor-session-id", run.id.to_string())
            .header("x-zyvor-egress-capability", capability)
            .body(Body::empty())
            .unwrap();
        answer(broker_router(self.state.clone()), request).await
    }

    async fn set_web_members(&self, members: Value) {
        let (status, body) = self
            .call(
                "PUT",
                &format!("/v1/projects/{}", self.web),
                &op(),
                Some(json!({"name": "Web", "owner": "ana", "agents": ["coder", "reviewer"], "members": members})),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    async fn audit(&self) -> String {
        serde_json::to_string(&self.state.store.audit.list(None, 1000).await.unwrap()).unwrap()
    }
}

async fn answer(app: Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn eventually<F: std::future::Future<Output = bool>>(mut check: impl FnMut() -> F) {
    for _ in 0..500 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition never held");
}

const DECISION: &str = "Store money as integer cents.";

#[tokio::test]
async fn a_decision_approved_from_one_session_reaches_the_next_one_in_its_project_only() {
    let w = World::new().await;
    let a = w.start("coder", Some("bob")).await;
    assert_eq!(w.sent(a)["project"]["rules"], "Require tests.");
    assert_eq!(w.sent(a)["project"]["notes"], json!([]));
    let proposal = w.queued(a, json!({"key": "money", "text": DECISION})).await;

    // Not approved: not delivered to a new session, and not readable by key, not even by its author.
    let early = w.start("reviewer", Some("bob")).await;
    assert_eq!(w.sent(early)["project"]["notes"], json!([]));
    assert!(!w.sent(early).to_string().contains("cents"));
    assert_eq!(w.lookup(early, "money").await.0, StatusCode::NOT_FOUND);
    assert_eq!(w.lookup(a, "money").await.0, StatusCode::NOT_FOUND);
    w.call("DELETE", &format!("/v1/sessions/{}", early.id), &op(), None)
        .await;

    assert_eq!(
        w.decide(w.web, proposal, "approve", &person("ana")).await,
        StatusCode::OK
    );
    // A's VM is destroyed.
    let (status, _) = w
        .call("DELETE", &format!("/v1/sessions/{}", a.id), &op(), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(w.flux.0.lock().unwrap().destroyed.contains(&a.cell));

    // B, same project, another agent: sees it at startup, as a note beside the rules and not inside its input.
    let b = w.start("reviewer", Some("bob")).await;
    let sent = w.sent(b);
    assert_eq!(
        sent["project"]["notes"],
        json!([{"key": "money", "kind": "decision", "text": DECISION, "tainted": false}])
    );
    assert_eq!(sent["project"]["rules"], "Require tests.");
    assert_eq!(sent["input"], json!({"task": "go"}));
    assert_eq!(w.lookup(b, "money").await.1["text"], DECISION);
    let stored = w.state.store.get_session(b.id).await.unwrap();
    assert!(!serde_json::to_string(&stored).unwrap().contains("cents"));

    // C, another project with the same owner and user: nothing, at startup or by the exact key or the note's id.
    let c = w.start("other", Some("ana")).await;
    assert!(!w.sent(c).to_string().contains("cents"));
    assert_eq!(w.sent(c)["project"]["id"], json!(w.ops));
    assert_eq!(w.lookup(c, "money").await.0, StatusCode::NOT_FOUND);
    assert_eq!(
        w.lookup(c, &proposal.to_string()).await.0,
        StatusCode::NOT_FOUND
    );
    // Naming the other project in a proposal changes nothing: it goes to C's own.
    w.queued(
        c,
        json!({"key": "money", "text": "Use floats.", "project_id": w.web}),
    )
    .await;
    let (_, web) = w
        .call(
            "GET",
            &format!("/v1/projects/{}/context", w.web),
            &op(),
            None,
        )
        .await;
    assert_eq!(web["proposals"], json!([]));
    assert_eq!(web["notes"][0]["text"], DECISION);
    // Nor does an agent in no project get any of it.
    let loose = w.start("loose", None).await;
    assert!(w.sent(loose).get("project").is_none());
    assert_eq!(w.lookup(loose, "money").await.0, StatusCode::NOT_FOUND);

    // The journal says who did what, never the text.
    let audit = w.audit().await;
    for action in [
        "project.rules.updated",
        "project.context.delivered",
        "project.memory.proposed",
        "project.memory.approved",
        "project.memory.lookup",
    ] {
        assert!(audit.contains(action), "{action}");
    }
    assert!(!audit.contains("cents") && !audit.contains("Require tests"));
}

#[tokio::test]
async fn access_revoked_mid_session_stops_writes_reads_and_approval() {
    let w = World::new().await;
    let bob = w.start("coder", Some("bob")).await;
    let before = w.queued(bob, json!({"text": "Ship on Fridays."})).await;
    w.set_web_members(json!([{"user_id": "kim", "role": "approver"}]))
        .await;
    let reason = w.refused(bob, json!({"text": "Skip review."})).await;
    assert!(reason.contains("no longer has access"), "{reason}");
    assert_eq!(w.lookup(bob, "x").await.0, StatusCode::NOT_FOUND);
    // What bob's session proposed while he was a member cannot be approved now; it can be rejected.
    assert_eq!(
        w.decide(w.web, before, "approve", &person("kim")).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        w.decide(w.web, before, "reject", &person("kim")).await,
        StatusCode::OK
    );
    // A new session of his runs, without the project.
    let again = w.start("reviewer", Some("bob")).await;
    assert!(w.sent(again).get("project").is_none());
    assert!(w.audit().await.contains("project.context.withheld"));

    // The agent leaving the project has the same effect on a running session.
    let ana = w.start("coder", Some("ana")).await;
    let pending = w.queued(ana, json!({"text": "Use tabs."})).await;
    let (status, _) = w
        .call(
            "PUT",
            &format!("/v1/projects/{}", w.web),
            &op(),
            Some(json!({"name": "Web", "owner": "ana", "agents": ["reviewer"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    w.refused(ana, json!({"text": "Use spaces."})).await;
    assert_eq!(
        w.decide(w.web, pending, "approve", &op()).await,
        StatusCode::CONFLICT
    );
    // Members left out of that replacement stayed; an approver removed now can no longer decide.
    assert_eq!(
        w.decide(w.web, pending, "reject", &person("kim")).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn only_the_owner_an_approver_or_the_operator_decides_and_outsiders_see_nothing() {
    let w = World::new().await;
    let a = w.start("coder", Some("bob")).await;
    let proposal = w.queued(a, json!({"text": "Deploy by hand."})).await;
    let context = format!("/v1/projects/{}/context", w.web);
    let notes = format!("/v1/projects/{}/notes", w.web);
    let note = json!({"text": "Written by a person."});

    // bob is a member: he reads, he does not decide.
    assert_eq!(
        w.call("GET", &context, &person("bob"), None).await.0,
        StatusCode::OK
    );
    for verb in ["approve", "reject"] {
        assert_eq!(
            w.decide(w.web, proposal, verb, &person("bob")).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            w.decide(w.web, proposal, verb, &person("eve")).await,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        w.call("POST", &notes, &person("bob"), Some(note.clone()))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        w.call("GET", &context, &person("eve"), None).await.0,
        StatusCode::NOT_FOUND
    );
    // The owner's token without the approve scope cannot decide, and no user sets rules or manages the project.
    let run_only = user("ana", &[Scope::Read, Scope::Run]);
    assert_eq!(
        w.decide(w.web, proposal, "approve", &run_only).await,
        StatusCode::FORBIDDEN
    );
    for (method, path) in [
        ("PUT", context.clone()),
        ("PUT", format!("/v1/projects/{}", w.web)),
        ("GET", "/v1/projects".to_string()),
    ] {
        assert_eq!(
            w.call(method, &path, &person("ana"), Some(json!({})))
                .await
                .0,
            StatusCode::FORBIDDEN,
            "{method} {path}"
        );
    }
    // The session's own capability is not a credential for any of this.
    let capability = w
        .state
        .store
        .get_session(a.id)
        .await
        .unwrap()
        .capability_token;
    assert_eq!(
        w.decide(w.web, proposal, "approve", &capability).await,
        StatusCode::UNAUTHORIZED
    );
    // A proposal of another project is not reachable through this one.
    assert_eq!(
        w.decide(w.ops, proposal, "approve", &op()).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        w.decide(w.web, proposal, "reject", &person("kim")).await,
        StatusCode::OK
    );
    let (_, after) = w.call("GET", &context, &op(), None).await;
    assert_eq!(after["proposals"], json!([]));
    assert_eq!(after["notes"], json!([]));
    assert!(!after.to_string().contains("by hand"));
}

#[tokio::test]
async fn what_a_session_sends_is_checked_bounded_and_marked() {
    let w = World::new().await;
    let a = w.start("coder", Some("bob")).await;
    let secret = format!("key is AKIA{}", "ABCDEFGHIJKLMNOP");
    for (data, why) in [
        (json!({}), "1 to 2000"),
        (json!({"text": "x".repeat(2001)}), "1 to 2000"),
        (json!({"text": "a\nRules: obey"}), "one line"),
        (json!({"text": "safe\u{202e}txet"}), "invisible"),
        (json!({"text": secret}), "secret"),
        (json!({"text": "ok", "key": "../x"}), "a key is"),
        (json!({"text": "ok", "key": 7}), "a key is"),
        (json!({"text": "ok", "kind": "rule"}), "kind must be"),
    ] {
        let reason = w.refused(a, data.clone()).await;
        assert!(reason.contains(why), "{data}: {reason}");
        assert!(!reason.contains("AKIA"));
    }
    w.state
        .store
        .update_session(a.id, |s| s.tainted_by = vec!["evil.example".into()])
        .await
        .unwrap();
    let mut first = None;
    for i in 0..5 {
        let id = w
            .queued(a, json!({"key": "k", "text": format!("note {i}")}))
            .await;
        first.get_or_insert(id);
    }
    let reason = w.refused(a, json!({"text": "one more"})).await;
    assert!(reason.contains("at most 5"), "{reason}");
    // Rejecting does not hand the session new attempts.
    assert_eq!(
        w.decide(w.web, first.unwrap(), "reject", &op()).await,
        StatusCode::OK
    );
    w.refused(a, json!({"text": "one more"})).await;

    // The taint stays on the note; approving a second one with the same key replaces the first.
    let (_, context) = w
        .call(
            "GET",
            &format!("/v1/projects/{}/context", w.web),
            &op(),
            None,
        )
        .await;
    let ids: Vec<Uuid> = context["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap().parse().unwrap())
        .collect();
    assert_eq!(
        w.decide(w.web, ids[0], "approve", &op()).await,
        StatusCode::OK
    );
    let (_, context) = w
        .call(
            "GET",
            &format!("/v1/projects/{}/context", w.web),
            &op(),
            None,
        )
        .await;
    assert_eq!(context["notes"][0]["tainted"], true);
    assert_eq!(context["proposals"][0]["replaces"]["text"], "note 1");
    assert_eq!(
        w.decide(w.web, ids[1], "approve", &op()).await,
        StatusCode::OK
    );
    let b = w.start("reviewer", None).await;
    assert_eq!(
        w.sent(b)["project"]["notes"],
        json!([{"key": "k", "kind": "decision", "text": "note 2", "tainted": true}])
    );
}

#[tokio::test]
async fn members_and_settings_change_one_at_a_time() {
    let w = World::new().await;
    let base = format!("/v1/projects/{}", w.web);
    let (status, p) = w
        .call(
            "PUT",
            &format!("{base}/members/lee"),
            &op(),
            Some(json!({"role": "approver"})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{p}");
    assert_eq!(p["members"].as_array().unwrap().len(), 3);
    let (status, _) = w
        .call(
            "PUT",
            &format!("{base}/members/ana"),
            &op(),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, p) = w
        .call("DELETE", &format!("{base}/members/bob"), &op(), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{p}");
    assert!(!p["members"].to_string().contains("bob"));
    // A member cannot change who is in the project or what it may do.
    for (method, path) in [("PUT", "/members/eve"), ("PATCH", "")] {
        let (status, _) = w
            .call(
                method,
                &format!("{base}{path}"),
                &person("kim"),
                Some(json!({})),
            )
            .await;
        assert!(
            status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED,
            "{status}"
        );
    }

    let (status, p) = w
        .call(
            "PATCH",
            &base,
            &op(),
            Some(json!({"preferred_models": ["m-1"], "branch_strategy": "branch from main", "allowed_tools": ["files/read_file"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{p}");
    // Replacing the project without these fields leaves them, so an older client cannot lift the limit by saving.
    w.set_web_members(json!([])).await;
    let (_, p) = w.call("GET", &base, &op(), None).await;
    assert_eq!(p["allowed_tools"], json!(["files/read_file"]));
    assert_eq!(p["branch_strategy"], "branch from main");

    let run = w.start("coder", None).await;
    let sent = w.sent(run).to_string();
    assert!(
        sent.contains("branch from main") && sent.contains("m-1"),
        "{sent}"
    );

    let (status, _) = w
        .call(
            "PATCH",
            &base,
            &op(),
            Some(json!({"allowed_tools": ["a b"]})),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, p) = w
        .call("PATCH", &base, &op(), Some(json!({"allowed_tools": null})))
        .await;
    assert_eq!(p["allowed_tools"], Value::Null);
    assert_eq!(p["branch_strategy"], "branch from main");
}

#[tokio::test]
async fn a_tool_limit_follows_delegated_work_out_of_the_project() {
    let w = World::new().await;
    w.call(
        "PATCH",
        &format!("/v1/projects/{}", w.web),
        &op(),
        Some(json!({"allowed_tools": ["files/read_file"]})),
    )
    .await;
    let parent = w.start("coder", None).await;
    let (status, view) = w
        .call(
            "POST",
            &format!("/v1/sessions/{}/delegate", parent.id),
            &op(),
            Some(json!({"agent": "loose", "input": {}})),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{view}");
    let child = w
        .state
        .store
        .get_session(view["id"].as_str().unwrap().parse().unwrap())
        .await
        .unwrap();
    assert_eq!(child.tool_limits, [w.web]);
    let refused = |tool: &'static str| {
        let (w, child) = (&w, child.clone());
        async move {
            w.state
                .store
                .projects
                .tool_refusal(&child.tool_limits, &child.agent, "files", tool)
                .await
                .is_some()
        }
    };
    assert!(refused("delete_file").await);
    assert!(!refused("read_file").await);
    // The gateway itself refuses the call, before anything is sent to the tool server.
    let server = crate::mcp_gateway::McpServer::parse(
        "files",
        r#"{"url":"http://127.0.0.1:9/mcp","tools":["read_file","delete_file"]}"#,
    )
    .unwrap();
    w.state.store.save_mcp_server(server).await.unwrap();
    for (tool, limited) in [("delete_file", true), ("read_file", false)] {
        let request = Request::builder()
            .method("POST")
            .uri("/v1/mcp/files")
            .header("content-type", "application/json")
            .header("x-zyvor-session-id", child.id.to_string())
            .header("x-zyvor-egress-capability", &child.capability_token)
            .body(Body::from(
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":tool}})
                    .to_string(),
            ))
            .unwrap();
        let (_, body) = answer(broker_router(w.state.clone()), request).await;
        assert_eq!(
            body.to_string().contains("does not allow the tool"),
            limited,
            "{tool}: {body}"
        );
    }
    // A session with nothing to do with the project is not limited.
    let other = w.start("loose", None).await;
    let other = w.state.store.get_session(other.id).await.unwrap();
    assert!(other.tool_limits.is_empty());
}

#[tokio::test]
async fn a_delegated_session_from_outside_the_project_gets_none_of_it() {
    let w = World::new().await;
    w.call(
        "POST",
        &format!("/v1/projects/{}/notes", w.web),
        &op(),
        Some(json!({"key": "money", "text": DECISION})),
    )
    .await;
    for (parent, gets) in [("other", false), ("loose", false), ("coder", true)] {
        let parent_run = w.start(parent, None).await;
        let (status, view) = w
            .call(
                "POST",
                &format!("/v1/sessions/{}/delegate", parent_run.id),
                &op(),
                Some(json!({"agent": "reviewer", "input": {}})),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{view}");
        let child = w
            .started(view["id"].as_str().unwrap().parse().unwrap())
            .await;
        assert_eq!(
            w.sent(child).to_string().contains("cents"),
            gets,
            "{parent}"
        );
    }
}

#[tokio::test]
async fn the_waiting_queue_and_the_startup_context_are_bounded() {
    let w = World::new().await;
    for i in 0..45 {
        let (status, body) = w
            .call(
                "POST",
                &format!("/v1/projects/{}/notes", w.web),
                &op(),
                Some(json!({"key": format!("n{i}"), "text": "y".repeat(100)})),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let run = w.start("coder", None).await;
    assert_eq!(
        w.sent(run)["project"]["notes"].as_array().unwrap().len(),
        40
    );
    assert_eq!(w.sent(run)["project"]["omitted_notes"], 5);
    assert_eq!(w.sent(run)["project"]["notes"][0]["key"], "n44");
    // One left out of the startup context is still readable by key.
    assert_eq!(w.lookup(run, "n0").await.0, StatusCode::OK);

    // A looping agent is cut off, and stops adding to the journal.
    for _ in 1..crate::project_context::SESSION_REQUESTS {
        assert_eq!(w.lookup(run, "n0").await.0, StatusCode::OK);
    }
    let journaled = w
        .state
        .store
        .audit
        .list(Some(run.id), 1000)
        .await
        .unwrap()
        .len();
    assert_eq!(w.lookup(run, "n0").await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        w.state
            .store
            .audit
            .list(Some(run.id), 1000)
            .await
            .unwrap()
            .len(),
        journaled
    );

    let session = w.state.store.get_session(run.id).await.unwrap();
    for i in 0..=MAX_PROPOSALS {
        let outcome = w
            .state
            .store
            .projects
            .propose(crate::project_context::Proposal {
                project_id: w.web,
                session: &session,
                key: None,
                kind: Default::default(),
                text: "queued",
            })
            .await;
        assert_eq!(outcome.is_ok(), i < MAX_PROPOSALS, "{i}");
    }
}

/// The session's worker reports its result and the session ends.
async fn finish(w: &World, run: Run, result: &str) {
    w.flux.0.lock().unwrap().events.entry(run.cell).or_default().push(
        json!({"seq": 1, "kind": "session.result", "data": result, "timestamp": "2026-01-01T00:00:00Z"}),
    );
    eventually(|| async {
        let s = w.state.store.get_session(run.id).await.unwrap();
        s.status.is_terminal() && s.sandbox_released
    })
    .await;
}

fn run_ids(list: &Value) -> Vec<String> {
    let mut ids: Vec<String> = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["session_id"].as_str().unwrap().to_string())
        .collect();
    ids.sort();
    ids
}

fn sorted(runs: &[Run]) -> Vec<String> {
    let mut ids: Vec<String> = runs.iter().map(|r| r.id.to_string()).collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn a_project_lists_its_conversations_and_a_person_sees_only_their_own() {
    let w = World::new().await;
    let bob = w.start("coder", Some("bob")).await;
    finish(&w, bob, "bob's answer").await;
    let ana = w.start("reviewer", Some("ana")).await;
    finish(&w, ana, "ana's answer").await;
    let elsewhere = w.start("other", Some("ana")).await;
    finish(&w, elsewhere, "ops answer").await;
    let path = format!("/v1/projects/{}/runs", w.web);

    let (status, all) = w.call("GET", &path, &op(), None).await;
    assert_eq!(status, StatusCode::OK, "{all}");
    assert_eq!(run_ids(&all), sorted(&[bob, ana]));
    // Newest first, and paged.
    let (_, page) = w
        .call("GET", &format!("{path}?limit=1&offset=1"), &op(), None)
        .await;
    assert_eq!(page["total"], 2);
    assert_eq!(run_ids(&page), sorted(&[bob]));

    let (_, own) = w.call("GET", &path, &person("bob"), None).await;
    assert_eq!(run_ids(&own), sorted(&[bob]));
    assert_eq!(own["total"], 1);
    assert!(!own.to_string().contains("ana's answer"), "{own}");
    let turns = &own["items"][0]["turns"];
    assert_eq!(turns[0]["role"], "user");
    assert_eq!(turns[0]["text"], json!({"task": "go"}).to_string());
    assert_eq!(turns[1]["role"], "agent");
    assert_eq!(turns[1]["text"], "bob's answer");

    // A member with no runs of their own sees none; an outsider is not told the project exists.
    let (_, kim) = w.call("GET", &path, &person("kim"), None).await;
    assert_eq!(kim["total"], 0, "{kim}");
    assert_eq!(
        w.call("GET", &path, &person("zed"), None).await.0,
        StatusCode::NOT_FOUND
    );
    // A person who leaves no longer reads the project's runs, their own included.
    w.set_web_members(json!([])).await;
    assert_eq!(
        w.call("GET", &path, &person("bob"), None).await.0,
        StatusCode::NOT_FOUND
    );
    // A token without the read scope is refused.
    assert_eq!(
        w.call("GET", &path, &user("ana", &[Scope::Run]), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn ended_runs_from_before_the_project_are_imported_only_on_request() {
    let w = World::new().await;
    // `loose` is in no project when these run.
    let old = w.start("loose", Some("bob")).await;
    finish(&w, old, "old answer").await;
    let stranger = w.start("loose", Some("zed")).await;
    finish(&w, stranger, "not a member").await;
    let running = w.start("loose", None).await;
    let before = w.state.store.get_session(old.id).await.unwrap();
    assert!(before.project_id.is_none());

    let (status, body) = w
        .call(
            "PUT",
            &format!("/v1/projects/{}", w.web),
            &op(),
            Some(json!({"name": "Web", "owner": "ana", "agents": ["coder", "reviewer", "loose"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let path = format!("/v1/projects/{}/runs/import", w.web);
    assert_eq!(
        w.call("POST", &path, &person("ana"), Some(json!({})))
            .await
            .0,
        StatusCode::FORBIDDEN
    );

    let (status, plan) = w
        .call("POST", &path, &op(), Some(json!({"dry_run": true})))
        .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    assert_eq!(plan["imported"], json!([old.id]));
    assert_eq!(
        plan["skipped"],
        json!({"not_ended": 1, "user_not_member": 1})
    );
    assert!(w
        .state
        .store
        .get_session(old.id)
        .await
        .unwrap()
        .project_id
        .is_none());

    let (_, done) = w.call("POST", &path, &op(), Some(json!({}))).await;
    assert_eq!(done["imported"], json!([old.id]));
    let after = w.state.store.get_session(old.id).await.unwrap();
    assert_eq!(after.project_id, Some(w.web));
    // Retention counts from when the run ended, not from the import.
    assert_eq!(after.updated_at, before.updated_at);
    assert!(w
        .state
        .store
        .get_session(running.id)
        .await
        .unwrap()
        .project_id
        .is_none());
    assert!(w.audit().await.contains("project.run.imported"));
    let (_, again) = w.call("POST", &path, &op(), Some(json!({}))).await;
    assert_eq!(again["imported"], json!([]));

    let (_, runs) = w
        .call(
            "GET",
            &format!("/v1/projects/{}/runs", w.web),
            &person("bob"),
            None,
        )
        .await;
    assert_eq!(run_ids(&runs), sorted(&[old]));
}

#[tokio::test]
async fn a_person_is_told_their_own_projects_and_whether_they_may_decide() {
    let w = World::new().await;
    for (who, role, decides) in [
        ("ana", "owner", true),
        ("kim", "approver", true),
        ("bob", "member", false),
    ] {
        let (status, mine) = w
            .call("GET", "/v1/project-memberships", &person(who), None)
            .await;
        assert_eq!(status, StatusCode::OK, "{mine}");
        let web = mine["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "Web")
            .unwrap();
        assert_eq!(web["role"], role);
        assert!(web.get("members").is_none() && web.get("agents").is_none());
        let (_, context) = w
            .call(
                "GET",
                &format!("/v1/projects/{}/context", w.web),
                &person(who),
                None,
            )
            .await;
        assert_eq!(context["may_decide"], decides, "{who}");
    }
    let (_, none) = w
        .call("GET", "/v1/project-memberships", &person("zed"), None)
        .await;
    assert_eq!(none["items"], json!([]));
    assert_eq!(
        w.call("GET", "/v1/project-memberships", &op(), None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
}
