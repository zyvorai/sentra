// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Team runs end to end: the real public router, sync loop and team loop against a stand-in FluxVM that keeps what each cell was
//! sent and lets a test speak as its worker with scripted answers. The stand-in is not a VM; nothing here checks a sandbox's
//! isolation, and no model is called.

use crate::{
    app::public_router,
    authz::{self, Scope},
    egress::ask_tests,
    model::{DeployAgentRequest, EgressMode, SessionStatus},
    team_runs::{RunStatus, StepStatus, MAX_HANDOFF_BYTES},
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
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;
use uuid::Uuid;

#[derive(Default)]
struct Cells {
    runs: HashMap<Uuid, Value>,
    events: HashMap<Uuid, Vec<Value>>,
}

#[derive(Clone, Default)]
struct Flux(Arc<Mutex<Cells>>);

async fn guest(
    State(flux): State<Flux>,
    method: Method,
    Path((cell, _port, path)): Path<(Uuid, u16, String)>,
    body: axum::body::Bytes,
) -> Json<Value> {
    let mut cells = flux.0.lock().unwrap();
    Json(match (method.as_str(), path.as_str()) {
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
    })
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
        .route("/v1/vms/{id}", delete(|| async { Json(json!({})) }))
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
    project: Uuid,
}

fn op() -> String {
    crate::fixture::text("operator-token")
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

const ROLES: [&str; 4] = ["planner", "coder", "reviewer", "tester"];

impl World {
    async fn call_as(
        &self,
        token: &str,
        method: &str,
        path: &str,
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
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.call_as(&op(), method, path, body).await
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
        for name in ROLES.iter().chain(&["outsider"]) {
            let mut manifest = ask_tests::manifest(EgressMode::Deny, None);
            manifest.max_concurrent_sessions = Some(20);
            state
                .store
                .deploy_agent(DeployAgentRequest {
                    name: (*name).into(),
                    bundle_base64: base64::engine::general_purpose::STANDARD.encode("agent"),
                    manifest,
                })
                .await
                .unwrap();
        }
        tokio::spawn(crate::app::sync_loop(state.clone()));
        tokio::spawn(crate::team_runs::team_loop(state.clone()));
        let mut world = World {
            app: public_router(state.clone()),
            state,
            flux,
            project: Uuid::nil(),
        };
        let (status, project) = world
            .call(
                "POST",
                "/v1/projects",
                Some(json!({"name": "Web", "owner": "ana", "agents": ROLES})),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{project}");
        world.project = project["id"].as_str().unwrap().parse().unwrap();
        world
    }

    fn base(&self) -> String {
        format!("/v1/projects/{}/team-runs", self.project)
    }

    /// Start a run of the four roles; `gates` name the roles that need approval first.
    async fn team(&self, gates: &[&str]) -> Uuid {
        let steps: Vec<Value> = ROLES
            .iter()
            .map(|r| json!({"role": r, "agent": r, "instructions": format!("do the {r} part"), "requires_approval": gates.contains(r)}))
            .collect();
        let (status, run) = self
            .call(
                "POST",
                &self.base(),
                Some(json!({"goal": "add a health route", "steps": steps})),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{run}");
        run["id"].as_str().unwrap().parse().unwrap()
    }

    async fn run(&self, id: Uuid) -> Value {
        let (status, run) = self
            .call("GET", &format!("{}/{id}", self.base()), None)
            .await;
        assert_eq!(status, StatusCode::OK, "{run}");
        run
    }

    /// Wait for step `index` to have a session whose worker has been sent the run request: (session, cell, input).
    async fn started(&self, run: Uuid, index: usize) -> (Uuid, Uuid, Value) {
        eventually(|| async {
            let Some(session) =
                self.state.store.team_runs.get(run).await.unwrap().steps[index].session_id
            else {
                return false;
            };
            let s = self.state.store.get_session(session).await.unwrap();
            s.status == SessionStatus::Running
                && self.flux.0.lock().unwrap().runs.contains_key(&s.sandbox_id)
        })
        .await;
        let id = self.state.store.team_runs.get(run).await.unwrap().steps[index]
            .session_id
            .unwrap();
        let cell = self.state.store.get_session(id).await.unwrap().sandbox_id;
        let input = self.flux.0.lock().unwrap().runs[&cell]["input"].clone();
        (id, cell, input)
    }

    fn emit(&self, cell: Uuid, kind: &str, data: Value) {
        let mut cells = self.flux.0.lock().unwrap();
        let events = cells.events.entry(cell).or_default();
        let seq = events.len() + 1;
        events.push(
            json!({"seq": seq, "kind": kind, "data": data, "timestamp": "2026-01-01T00:00:00Z"}),
        );
    }

    async fn reaches(&self, run: Uuid, status: RunStatus) {
        eventually(|| async {
            self.state.store.team_runs.get(run).await.unwrap().status == status
        })
        .await;
    }

    async fn gate(&self, run: Uuid, verb: &str, digest: &str) -> StatusCode {
        self.call(
            "POST",
            &format!("{}/{run}/{verb}", self.base()),
            Some(json!({"input_sha256": digest})),
        )
        .await
        .0
    }

    async fn sessions(&self) -> usize {
        // The fixture already holds one session of its own.
        self.state.store.list_sessions().await.len() - 1
    }
}

#[tokio::test]
async fn a_team_hands_work_on_through_gates_with_one_timeline() {
    let w = World::new().await;
    let run = w.team(&["coder", "tester"]).await;

    let (planner, planner_cell, input) = w.started(run, 0).await;
    assert_eq!(input["goal"], "add a health route");
    assert_eq!(input["role"], "planner");
    assert_eq!(input["handoff"], Value::Null);
    // What the planner delegates belongs to the run too.
    w.emit(
        planner_cell,
        "delegate.request",
        json!({"agent": "outsider"}),
    );
    eventually(|| async { w.sessions().await == 2 }).await;
    w.emit(planner_cell, "session.result", json!({"plan": "one route"}));

    // The coder waits: no session until a person decides, and only for the input they read.
    w.reaches(run, RunStatus::AwaitingApproval).await;
    let shown = w.run(run).await;
    assert_eq!(shown["gate"]["step"], 2);
    assert_eq!(
        shown["gate"]["input"]["handoff"]["output"]["plan"],
        "one route"
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(w.sessions().await, 2);
    assert_eq!(
        w.gate(run, "approve", &"0".repeat(64)).await,
        StatusCode::CONFLICT
    );
    let digest = shown["gate"]["input_sha256"].as_str().unwrap().to_string();
    assert_eq!(w.gate(run, "approve", &digest).await, StatusCode::OK);
    assert_eq!(w.gate(run, "approve", &digest).await, StatusCode::CONFLICT);

    let (coder, coder_cell, input) = w.started(run, 1).await;
    assert_eq!(input, shown["gate"]["input"], "what was approved is sent");
    assert_ne!(coder_cell, planner_cell);
    assert_ne!(coder, planner);

    // A restart that lost the record of a started step finds the same session; no second cell.
    w.state
        .store
        .team_runs
        .forget_session_for_test(run, 1)
        .await;
    let (again, _, _) = w.started(run, 1).await;
    assert_eq!(again, coder);
    assert_eq!(w.sessions().await, 3);

    // A session's own approval shows on the run and is decided where approvals always are.
    w.emit(
        coder_cell,
        "approval.requested",
        json!({"prompt": "apply the patch?"}),
    );
    eventually(|| async {
        !w.run(run).await["pending_approvals"]
            .as_array()
            .unwrap()
            .is_empty()
    })
    .await;
    let approval = w.run(run).await["pending_approvals"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, body) = w
        .call(
            "POST",
            &format!("/v1/approvals/{approval}"),
            Some(json!({"decision": "approved"})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    w.emit(
        coder_cell,
        "session.result",
        json!({"diff": "+ GET /health"}),
    );

    let (_, reviewer_cell, input) = w.started(run, 2).await;
    assert_eq!(input["handoff"]["from_role"], "coder");
    assert_eq!(input["handoff"]["output"]["diff"], "+ GET /health");
    w.emit(reviewer_cell, "session.result", json!({"verdict": "ok"}));

    w.reaches(run, RunStatus::AwaitingApproval).await;
    let digest = w.run(run).await["gate"]["input_sha256"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(w.gate(run, "approve", &digest).await, StatusCode::OK);
    let (_, tester_cell, _) = w.started(run, 3).await;
    w.emit(tester_cell, "session.result", json!({"tests": "passed"}));
    w.reaches(run, RunStatus::Done).await;
    assert_eq!(w.sessions().await, 5);

    let (status, timeline) = w
        .call("GET", &format!("{}/{run}/timeline", w.base()), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{timeline}");
    assert_eq!(timeline["chain"]["chain_ok"], true);
    assert_eq!(timeline["session_ids"].as_array().unwrap().len(), 5);
    let actions: Vec<&str> = timeline["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["action"].as_str().unwrap())
        .collect();
    let count = |a: &str| actions.iter().filter(|x| **x == a).count();
    assert_eq!(count("team.run_created"), 1, "{actions:?}");
    assert_eq!(count("team.gate_opened"), 2, "{actions:?}");
    assert_eq!(count("team.gate_approved"), 2, "{actions:?}");
    assert_eq!(count("team.step_started"), 5, "{actions:?}");
    assert_eq!(count("team.step_completed"), 4, "{actions:?}");
    assert_eq!(count("team.run_finished"), 1, "{actions:?}");
    assert!(
        actions.contains(&"approval.custom"),
        "the session's own approval is on the timeline: {actions:?}"
    );
}

#[tokio::test]
async fn what_one_step_read_taints_every_later_one() {
    let w = World::new().await;
    let run = w.team(&["coder"]).await;
    let (planner, cell, _) = w.started(run, 0).await;
    w.state
        .store
        .update_session(planner, |s| s.tainted_by = vec!["evil.example".into()])
        .await
        .unwrap();
    w.emit(cell, "session.result", json!({"plan": "read a web page"}));
    w.reaches(run, RunStatus::AwaitingApproval).await;
    let gate = w.run(run).await["gate"].clone();
    assert_eq!(gate["tainted_by"], json!(["evil.example"]));
    w.gate(run, "approve", gate["input_sha256"].as_str().unwrap())
        .await;
    let (coder, cell, _) = w.started(run, 1).await;
    let session = w.state.store.get_session(coder).await.unwrap();
    assert_eq!(session.tainted_by, ["evil.example"]);
    // The coder read nothing new, and the reviewer is still tainted.
    w.emit(cell, "session.result", json!({"diff": "x"}));
    let (reviewer, _, _) = w.started(run, 2).await;
    let session = w.state.store.get_session(reviewer).await.unwrap();
    assert_eq!(session.tainted_by, ["evil.example"]);
}

#[tokio::test]
async fn a_rejected_gate_or_a_cancel_ends_the_run() {
    let w = World::new().await;
    let run = w.team(&["planner"]).await;
    w.reaches(run, RunStatus::AwaitingApproval).await;
    let digest = w.run(run).await["gate"]["input_sha256"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(w.gate(run, "reject", &digest).await, StatusCode::OK);
    assert_eq!(w.gate(run, "approve", &digest).await, StatusCode::CONFLICT);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(w.sessions().await, 0);
    assert_eq!(w.run(run).await["status"], "rejected");

    let run = w.team(&[]).await;
    let (planner, _, _) = w.started(run, 0).await;
    let cancel = format!("{}/{run}/cancel", w.base());
    assert_eq!(w.call("POST", &cancel, None).await.0, StatusCode::OK);
    assert_eq!(w.call("POST", &cancel, None).await.0, StatusCode::CONFLICT);
    let session = w.state.store.get_session(planner).await.unwrap();
    assert_eq!(session.status, SessionStatus::Cancelled);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(w.sessions().await, 1);
}

#[tokio::test]
async fn a_failed_session_an_oversized_result_or_a_removed_agent_stops_the_run() {
    let w = World::new().await;
    let run = w.team(&[]).await;
    let (_, cell, _) = w.started(run, 0).await;
    w.emit(cell, "session.failed", json!({"error": "no plan"}));
    w.reaches(run, RunStatus::Failed).await;
    assert_eq!(w.run(run).await["steps"][0]["detail"], "no plan");

    let run = w.team(&[]).await;
    let (_, cell, _) = w.started(run, 0).await;
    w.emit(cell, "session.result", json!("x".repeat(MAX_HANDOFF_BYTES)));
    w.reaches(run, RunStatus::Failed).await;
    assert_eq!(w.sessions().await, 2);

    // Removed from the project while the gate waited: approval does not start it.
    let run = w.team(&["planner"]).await;
    w.reaches(run, RunStatus::AwaitingApproval).await;
    let digest = w.run(run).await["gate"]["input_sha256"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, body) = w
        .call(
            "PUT",
            &format!("/v1/projects/{}", w.project),
            Some(json!({"name": "Web", "owner": "ana", "agents": ["coder"]})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(w.gate(run, "approve", &digest).await, StatusCode::OK);
    w.reaches(run, RunStatus::Failed).await;
    assert_eq!(w.sessions().await, 2);
    let step = w.state.store.team_runs.get(run).await.unwrap().steps[0].status;
    assert_eq!(step, StepStatus::Failed);
}

#[tokio::test]
async fn only_the_operator_runs_teams_and_only_with_the_projects_agents() {
    let w = World::new().await;
    let steps = |agent: &str| json!([{"role": "planner", "agent": agent}]);
    for (body, why) in [
        (json!({"goal": " ", "steps": steps("planner")}), "goal"),
        (json!({"goal": "g", "steps": []}), "steps"),
        (
            json!({"goal": "g", "steps": steps("outsider")}),
            "not in the project",
        ),
        (
            json!({"goal": "g", "steps": steps("planner"), "user_id": "mallory"}),
            "people",
        ),
    ] {
        let (status, answer) = w.call("POST", &w.base(), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{why}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains(why), "{answer}");
    }
    // The project's owner, with every scope, is still not the operator.
    let key = authz::signing_key(Some(&op()), None).unwrap();
    let ana = authz::mint(
        &key,
        "ana",
        &[Scope::Read, Scope::Run, Scope::Approve],
        600,
        Utc::now(),
    )
    .unwrap()
    .0;
    let run = w.team(&["planner"]).await;
    let base = w.base();
    for (method, path) in [
        ("GET", base.clone()),
        ("POST", base.clone()),
        ("GET", format!("{base}/{run}")),
        ("GET", format!("{base}/{run}/timeline")),
        ("POST", format!("{base}/{run}/approve")),
        ("POST", format!("{base}/{run}/reject")),
        ("POST", format!("{base}/{run}/cancel")),
    ] {
        let (status, _) = w.call_as(&ana, method, &path, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    // Another project cannot reach the run by its id.
    let other = format!("/v1/projects/{}/team-runs/{run}", Uuid::new_v4());
    assert_eq!(w.call("GET", &other, None).await.0, StatusCode::NOT_FOUND);
}

/// A local upstream that counts what reaches it.
async fn upstream() -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = hits.clone();
    let app = Router::new().route(
        "/send",
        any(move || {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { "ok" }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (port, hits)
}

impl World {
    /// (Re)deploy `name` so it may reach the local upstream, with or without a taint policy.
    async fn agent(&self, name: &str, tracks_taint: bool) {
        let mut manifest = ask_tests::manifest(EgressMode::Deny, Some(30));
        manifest.max_concurrent_sessions = Some(20);
        manifest.egress_allow_hosts = vec!["127.0.0.1".into()];
        manifest.allow_private_networks = true;
        manifest.taint = tracks_taint.then(Default::default);
        self.state
            .store
            .deploy_agent(DeployAgentRequest {
                name: name.into(),
                bundle_base64: base64::engine::general_purpose::STANDARD.encode("agent"),
                manifest,
            })
            .await
            .unwrap();
    }

    async fn create(&self, path: &str, body: Value) -> Uuid {
        let (status, view) = self.call("POST", path, Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{path}: {view}");
        view["id"].as_str().unwrap().parse().unwrap()
    }

    async fn running(&self, id: Uuid) -> crate::model::SessionRecord {
        eventually(|| async {
            self.state.store.get_session(id).await.unwrap().status == SessionStatus::Running
        })
        .await;
        self.state.store.get_session(id).await.unwrap()
    }

    /// The child that `parent`'s worker asked for with a `delegate.request` event.
    async fn delegated_by_worker(&self, parent: Uuid, agent: &str) -> Uuid {
        let cell = self.running(parent).await.sandbox_id;
        self.emit(cell, "delegate.request", json!({"agent": agent}));
        let child = || async {
            self.state
                .store
                .list_sessions()
                .await
                .into_iter()
                .find(|s| s.parent_session_id == Some(parent) && s.agent == agent)
        };
        eventually(|| async { child().await.is_some() }).await;
        child().await.unwrap().id
    }

    async fn taint_of(&self, id: Uuid) -> Vec<String> {
        self.state.store.get_session(id).await.unwrap().tainted_by
    }

    /// A brokered POST from `session`: `true` if the broker holds it for a person, `false` if it reaches the upstream.
    async fn write_is_held(&self, session: Uuid, port: u16) -> bool {
        let record = self.running(session).await;
        let request = Request::post("/v1/egress")
            .header("content-type", "application/json")
            .header("x-zyvor-session-id", session.to_string())
            .header("x-zyvor-egress-capability", record.capability_token)
            .body(Body::from(
                json!({"url": format!("http://127.0.0.1:{port}/send"), "method": "POST"})
                    .to_string(),
            ))
            .unwrap();
        let broker = crate::egress::broker_router(self.state.clone());
        let mut sent = tokio::spawn(async move { broker.oneshot(request).await.unwrap().status() });
        for _ in 0..500 {
            let pending = self.state.store.list_approvals().await;
            if pending.iter().any(|a| a.session_id == session) {
                sent.abort();
                return true;
            }
            tokio::select! {
                status = &mut sent => {
                    assert_eq!(status.unwrap(), StatusCode::OK);
                    return false;
                }
                () = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        panic!("the write was neither held nor sent");
    }
}

#[tokio::test]
async fn every_way_of_making_a_child_passes_the_parents_taint_on() {
    let w = World::new().await;
    w.agent("planner", true).await;
    w.agent("outsider", true).await;
    let parent = w
        .create("/v1/sessions", json!({"agent": "planner", "input": {}}))
        .await;
    w.running(parent).await;
    w.state
        .store
        .taint_session(parent, "evil.example")
        .await
        .unwrap();

    let by_worker = w.delegated_by_worker(parent, "outsider").await;
    assert_eq!(w.taint_of(by_worker).await, ["evil.example"], "worker");
    let by_route = w
        .create(
            &format!("/v1/sessions/{parent}/delegate"),
            json!({"agent": "outsider"}),
        )
        .await;
    assert_eq!(w.taint_of(by_route).await, ["evil.example"], "delegate");
    let by_field = w
        .create(
            "/v1/sessions",
            json!({"agent": "outsider", "input": {}, "parent_session_id": parent}),
        )
        .await;
    assert_eq!(w.taint_of(by_field).await, ["evil.example"], "create");
    let (status, spawned) = w
        .call(
            "POST",
            &format!("/v1/sessions/{parent}/ephemeral"),
            Some(json!({"max_tool_calls": 5, "ttl_seconds": 600})),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{spawned}");
    let ephemeral: Uuid = spawned["session"]["id"].as_str().unwrap().parse().unwrap();
    assert_eq!(w.taint_of(ephemeral).await, ["evil.example"], "ephemeral");
}

#[tokio::test]
async fn delegating_does_not_free_a_tainted_sessions_writes() {
    let (port, hits) = upstream().await;
    let w = World::new().await;
    w.agent("planner", true).await;
    // The target of the delegation tracks no taint of its own.
    w.agent("outsider", false).await;
    w.agent("coder", false).await;
    w.agent("reviewer", false).await;
    let parent = w
        .create("/v1/sessions", json!({"agent": "planner", "input": {}}))
        .await;
    w.running(parent).await;

    // Delegated while clean: nothing to carry, and the child's writes are its own policy's business.
    let clean = w.delegated_by_worker(parent, "coder").await;
    assert!(w.taint_of(clean).await.is_empty());
    assert!(!w.write_is_held(clean, port).await);

    w.state
        .store
        .taint_session(parent, "evil.example")
        .await
        .unwrap();
    assert!(w.write_is_held(parent, port).await, "the parent is held");
    let child = w.delegated_by_worker(parent, "outsider").await;
    assert!(w.write_is_held(child, port).await, "so is its child");
    let grandchild = w.delegated_by_worker(child, "reviewer").await;
    assert!(w.write_is_held(grandchild, port).await, "and its child's");
    assert_eq!(
        hits.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "only the clean child's"
    );
}
