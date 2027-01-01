// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A tenant token reaches the console and screen of its own VMs only.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use std::sync::Arc;
use tower::ServiceExt;

#[tokio::test]
async fn console_and_vnc_are_scoped_to_the_callers_tenant() {
    let (app, state) =
        common::create_test_app_with_history("ws-tenant", Default::default(), Default::default())
            .await;
    drop(app);
    let mut state = Arc::into_inner(state).expect("only this test holds the state");
    let jwt = security::JwtConfig::new("ws-tenant-test-secret-0123456789abcdef".into());
    let token = |tenant: Option<&str>| {
        jwt.generate_token_with_tenant("op", security::Role::User, tenant.map(Into::into))
            .unwrap()
    };
    let (acme, other, none) = (token(Some("acme")), token(Some("other")), token(None));
    state.jwt_config = Some(Arc::new(jwt));
    let vm: vm_model::VM = serde_json::from_value(serde_json::json!({
        "name": "web-01", "cpus": 1, "memory": 512, "disk": 1, "state": "running", "image": "x", "created": "2026-12-31T00:00:00Z",
        "labels": {"tenant": "acme"}
    }))
    .unwrap();
    state.store.save_vm(&vm).unwrap();
    let router = sentrad::server::build_router(Arc::new(state));

    // Without upgrade headers a request that gets past the guard is turned away by the WebSocket
    // handshake itself, so "not 404" means the guard let it through.
    let status = |uri: String| {
        let router = router.clone();
        async move {
            router
                .oneshot(Request::get(uri).body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status()
        }
    };
    for kind in ["console", "vnc"] {
        let at = |vm: &str, t: &str| format!("/ws/{kind}/{vm}?token={t}");
        assert_eq!(
            status(at("web-01", &other)).await,
            StatusCode::NOT_FOUND,
            "{kind}"
        );
        assert_eq!(
            status(at("nope", &acme)).await,
            StatusCode::NOT_FOUND,
            "{kind}"
        );
        for allowed in [&acme, &none] {
            let got = status(at("web-01", allowed)).await;
            assert!(
                got != StatusCode::NOT_FOUND && got != StatusCode::UNAUTHORIZED,
                "{kind}: {got}"
            );
        }
    }
}
