// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! `GET /api/cloud` and `GET /api/cloud/hosts`: the console's Cloud page.
//!
//! The facts come from the same code as `sentractl cloud check` (`sentra-cloud-check`), so the two cannot disagree. The only
//! network traffic is the instance metadata request that check already makes (and none at all on a host that is not a
//! recognised cloud); no cloud API is called and no credential is read. The answer is cached briefly so a page that polls
//! cannot turn into a stream of metadata requests.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::server::AppState;
use security::RequireRead;
use sentra_cloud_check::view::{collect, CloudView};

/// How long an answer is reused.
const TTL: Duration = Duration::from_secs(30);
/// `?refresh=true` skips the cache, but never faster than this: the metadata service is rate limited by some providers.
const MIN_REFRESH: Duration = Duration::from_secs(5);

static CACHE: Mutex<Option<(Instant, CloudView)>> = Mutex::const_new(None);

#[derive(Debug, Default, Deserialize)]
pub struct CloudQuery {
    #[serde(default)]
    pub refresh: bool,
}

async fn local_view(refresh: bool) -> CloudView {
    // Held across the collection on purpose: concurrent requests wait for one answer instead of each asking the metadata service.
    let mut cache = CACHE.lock().await;
    let wanted = if refresh { MIN_REFRESH } else { TTL };
    if let Some((at, v)) = cache.as_ref() {
        if at.elapsed() < wanted {
            return v.clone();
        }
    }
    let v = collect().await;
    *cache = Some((Instant::now(), v.clone()));
    v
}

/// GET /api/cloud
pub async fn get_cloud(
    RequireRead(_claims): RequireRead,
    Query(q): Query<CloudQuery>,
) -> Json<CloudView> {
    Json(local_view(q.refresh).await)
}

/// GET /api/cloud/hosts: this host, and each federation peer's own answer (a peer that is down, refuses the token or runs a
/// version without this page shows as such, never as an empty card).
pub async fn get_cloud_hosts(
    RequireRead(_claims): RequireRead,
    State(state): State<Arc<AppState>>,
    Query(q): Query<CloudQuery>,
) -> Json<Value> {
    let local = local_view(q.refresh).await;
    let hostname = std::fs::read_to_string("/proc/sys/kernel/hostname")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let peers = crate::api::federation::peers_cloud(&state).await;
    Json(json!({
        "local": { "hostname": hostname, "view": local },
        "peers": peers,
    }))
}
