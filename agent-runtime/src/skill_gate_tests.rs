// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! The skill gate end to end: real deploys and eval sessions against the release tests' fake FluxVM, where a skill's
//! `SKILL.md` is the fake model's script, so a skill version decides what the agent answers.

use super::*;
use crate::app;
use crate::model::EgressMode;
use crate::skills::{SkillFile, SkillTrust};
use std::time::Duration;

async fn setup() -> Arc<AppState> {
    let url = crate::release::tests::fake_fluxvm().await;
    let mut state = crate::goals::tests::test_state_with_fluxvm(&url).await;
    Arc::get_mut(&mut state)
        .unwrap()
        .config
        .egress_advertise_host = Some("127.0.0.1".into());
    tokio::spawn(app::sync_loop(state.clone()));
    state
}

fn skill(answer: &str) -> PublishSkillRequest {
    let script = json!({"answer": answer, "cost": 0.01}).to_string();
    PublishSkillRequest {
        name: "math".into(),
        description: None,
        scope: None,
        signature: None,
        files: vec![SkillFile {
            path: "SKILL.md".into(),
            content_base64: base64::engine::general_purpose::STANDARD.encode(script),
            executable: false,
        }],
    }
}

async fn send(state: &Arc<AppState>, answer: &str) -> (SkillRecord, Option<SkillGate>) {
    publish(state, skill(answer))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()))
}

fn request(skills: &[String]) -> DeployAgentRequest {
    let mut manifest = crate::egress::ask_tests::manifest(EgressMode::Deny, Some(30));
    manifest.skills = skills.to_vec();
    DeployAgentRequest {
        name: "bot".into(),
        bundle_base64: base64::engine::general_purpose::STANDARD.encode("x"),
        manifest,
    }
}

async fn ship(state: &Arc<AppState>) -> AgentRecord {
    let mut req = request(&["math".into()]);
    app::validate_deploy(state, &mut req)
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
    app::commit_deploy(state, req)
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()))
}

async fn golden(state: &Arc<AppState>) {
    let set: EvalSet = serde_json::from_value(json!({
        "id": Uuid::new_v4(), "name": "golden", "agent": "bot", "created_at": Utc::now(),
        "gate": {"max_drop": 10.0},
        "cases": [{"name": "sum", "input": {}, "checks": [{"kind": "completed"}, {"kind": "contains", "text": "42"}]}],
    }))
    .unwrap();
    state.store.save_eval(set).await.unwrap();
}

async fn settled(state: &Arc<AppState>, version: &str) -> SkillGate {
    for _ in 0..600 {
        let found = state.store.skill_gates.of("math").await;
        if let Some(g) = found.into_iter().find(|g| g.version == version) {
            if g.state != GateState::Evaluating {
                return g;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the skill gate never settled");
}

async fn current(state: &Arc<AppState>) -> String {
    state.store.skills.current_version("math").await.unwrap()
}

#[tokio::test]
async fn a_skill_version_that_regresses_is_held_and_a_good_one_becomes_current() {
    let state = setup().await;
    let (v1, gate) = send(&state, "it is 42").await;
    assert!(
        gate.is_none(),
        "a first publish has nothing to compare with"
    );
    let agent = ship(&state).await;
    golden(&state).await;

    let (bad, gate) = send(&state, "no idea").await;
    assert_eq!(gate.unwrap().state, GateState::Evaluating);
    assert_eq!(
        current(&state).await,
        v1.version,
        "not current while unscored"
    );
    let g = settled(&state, &bad.version).await;
    assert_eq!(g.state, GateState::Held, "{:?}", g.reason);
    assert!(g
        .reason
        .as_deref()
        .unwrap()
        .contains("pass rate drops from 100% to 0%"));
    assert_eq!(current(&state).await, v1.version);
    let live = state.store.get_agent("bot").await.unwrap();
    assert_eq!(
        live.version, agent.version,
        "scoring makes no agent version live"
    );

    // Neither a deploy that names the held version nor the stored candidate can go live.
    let mut req = request(&[format!("math@{}", bad.version)]);
    let refused = app::validate_deploy(&state, &mut req).await.unwrap_err();
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    let candidate = &g.agents[0].candidate_version;
    assert!(crate::release::check_promotable(&state, "bot", candidate)
        .await
        .is_err());
    assert!(
        crate::release::check_promotable(&state, "bot", &agent.version)
            .await
            .is_ok()
    );

    let (good, gate) = send(&state, "the answer is 42").await;
    assert!(gate.is_some());
    let g = settled(&state, &good.version).await;
    assert_eq!(g.state, GateState::Released, "{:?}", g.reason);
    assert_eq!(current(&state).await, good.version);
    let audit = state.store.audit.list(None, usize::MAX).await.unwrap();
    for action in ["skill.held", "skill.released"] {
        assert!(audit.iter().any(|a| a.action == action), "{action}");
    }

    // Rolling back to a version that was live does not wait for an eval.
    let (again, gate) = send(&state, "it is 42").await;
    assert!(gate.is_none());
    assert_eq!(current(&state).await, again.version);

    // An admin overrides a held version; it may then be deployed.
    let _ = promote_skill(
        State(state.clone()),
        Path(("math".into(), bad.version.clone())),
    )
    .await
    .unwrap_or_else(|e| panic!("{}", e.message()));
    assert_eq!(current(&state).await, bad.version);
    let mut req = request(&["math".into()]);
    app::validate_deploy(&state, &mut req)
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
}

#[tokio::test]
async fn a_publish_over_the_api_says_whether_it_is_current() {
    let state = setup().await;
    let (status, _) = publish_skill(State(state.clone()), Json(skill("42")))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
    assert_eq!(status, StatusCode::CREATED);
    ship(&state).await;
    // An agent with no golden set does not hold anything back.
    let (status, _) = publish_skill(State(state.clone()), Json(skill("43")))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
    assert_eq!(status, StatusCode::CREATED);
    golden(&state).await;
    let (status, Json(body)) = publish_skill(State(state.clone()), Json(skill("no")))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(body["gate"]["state"], "evaluating");
    let version = body["version"].as_str().unwrap();
    settled(&state, version).await;
    let Json(gates) = get_gates(State(state.clone()), Path("math".into()))
        .await
        .unwrap_or_else(|e| panic!("{}", e.message()));
    assert_eq!(gates["items"][0]["version"], version);
    assert_ne!(gates["current"], version);
}

#[tokio::test]
async fn a_refused_publish_records_nothing_and_a_restart_holds_an_unscored_version() {
    let state = setup().await;
    send(&state, "42").await;
    ship(&state).await;
    golden(&state).await;
    let trust = SkillTrust::parse(&hex::encode(
        ed25519_dalek::SigningKey::from_bytes(&[3; 32])
            .verifying_key()
            .to_bytes(),
    ))
    .unwrap();
    // The background tasks of `setup` hold the state, so the trust is set on a fresh one over the same directory.
    let url = crate::release::tests::fake_fluxvm().await;
    let mut strict = crate::goals::tests::test_state_with_fluxvm(&url).await;
    Arc::get_mut(&mut Arc::get_mut(&mut strict).unwrap().store)
        .unwrap()
        .skills
        .set_trust(trust);
    let error = publish(&strict, skill("unsigned")).await.unwrap_err();
    assert!(
        error.message().contains("not signed"),
        "{}",
        error.message()
    );
    assert!(strict.store.skill_gates.is_empty().await);

    let path = std::env::temp_dir().join(format!("zyvor-gates-{}.json", Uuid::new_v4()));
    let store = SkillGateStore::open(&path).await.unwrap();
    let gate = SkillGate {
        id: Uuid::new_v4(),
        skill: "math".into(),
        version: "abc".into(),
        baseline_version: None,
        state: GateState::Evaluating,
        started_at: Utc::now(),
        finished_at: None,
        reason: None,
        agents: vec![],
    };
    store.save(&[gate]).await.unwrap();
    let reopened = SkillGateStore::open(&path).await.unwrap();
    assert_eq!(reopened.of("math").await[0].state, GateState::Held);
    assert!(reopened
        .blocking(&["math@abc".into()])
        .await
        .unwrap()
        .contains("restart"));
    reopened.forget("math").await;
    assert!(reopened.is_empty().await);
    let _ = fs::remove_file(path).await;
}
