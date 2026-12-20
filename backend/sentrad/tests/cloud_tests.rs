// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Router tests for `GET /api/cloud` and `GET /api/cloud/hosts`. The test machine may or may not be a cloud instance, so the
//! assertions are about shape and internal consistency, not about a provider. The detection itself is tested against fixtures in
//! `sentra-cloud-check`.

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use serde_json::Value;
use tower::ServiceExt;

mod common;

async fn get(app: &axum::Router, uri: &str) -> (StatusCode, Value) {
    let resp = app
        .clone()
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn assert_view(v: &Value) {
    for k in [
        "cloud",
        "provider",
        "region",
        "zone",
        "instance_type",
        "instance_id",
        "spot",
        "kvm",
        "time_sync",
        "mtu",
        "imds_guard",
        "checks",
        "conditions",
        "ok",
    ] {
        assert!(v.get(k).is_some(), "missing {k}: {v}");
    }
    let cloud = v["cloud"].as_bool().unwrap();
    assert_eq!(cloud, v["provider"] != "other");
    let kinds: Vec<&str> = v["conditions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds.contains(&"not_cloud"), !cloud, "{kinds:?}");
    if !cloud {
        assert_eq!(v["imds_guard"]["state"], "not_applicable");
        assert_eq!(v["region"], "");
    }
    // /dev/kvm missing is reported as a condition, never silently
    assert_eq!(
        kinds.contains(&"kvm_missing"),
        !v["kvm"]["dev_kvm"].as_bool().unwrap()
    );
    assert!(v["checks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["name"] == "dev_kvm"));
}

#[tokio::test]
async fn cloud_returns_the_host_facts() {
    let app = common::create_test_app().await;
    let (status, v) = get(&app, "/api/cloud").await;
    assert_eq!(status, StatusCode::OK);
    assert_view(&v);
    // the versioned prefix serves the same route
    let (status, v) = get(&app, "/api/v1/cloud?refresh=true").await;
    assert_eq!(status, StatusCode::OK);
    assert_view(&v);
}

#[tokio::test]
async fn cloud_hosts_lists_this_host_and_no_peers_when_none_are_registered() {
    let app = common::create_test_app().await;
    let (status, v) = get(&app, "/api/cloud/hosts").await;
    assert_eq!(status, StatusCode::OK);
    assert_view(&v["local"]["view"]);
    assert!(v["local"]["hostname"].is_string());
    assert_eq!(v["peers"], serde_json::json!([]));
}

#[tokio::test]
async fn a_viewer_can_read_it() {
    let app = common::create_test_app_with_role(security::Role::Viewer).await;
    let (status, _) = get(&app, "/api/cloud").await;
    assert_eq!(status, StatusCode::OK);
}
