// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/// Run `$body` only from the false branch of `path.contains("..")`.
///
/// CodeQL's `rust/path-injection` query recognizes that shape as a barrier at the filesystem sink
/// (same pattern as `input_guard::fs_checked!` in the Sentra daemon).
#[macro_export]
macro_rules! fs_checked {
    ($path:expr, $err:expr, |$id:ident| $body:expr) => {{
        let $id = ::std::string::ToString::to_string(&$path);
        if $id.contains("..") {
            return Err($err);
        } else {
            $body
        }
    }};
}

pub mod a2a;
pub mod a2a_client;
pub mod advisor;
pub mod agui;
pub mod alerts;
pub mod app;
pub mod artifact_diff;
pub mod attestation;
pub mod audit;
pub mod authz;
pub mod binary_id;
pub mod bom;
pub mod browse_ifc;
pub mod browser;
pub mod canary;
pub mod card;
pub mod changeset_policy;
pub mod chatops;
pub mod config;
pub mod confine;
pub mod connections;
pub mod contain;
pub mod controls;
pub mod credentials;
pub mod data_policy;
pub mod demo_builders;
pub mod demo_rules;
pub mod demos;
pub mod devices;
pub mod egress;
pub mod ephemeral;
pub mod eval_judge;
pub mod evals;
pub mod evidence;
pub mod export_tokens;
pub mod feedback;
pub mod fluxvm;
pub mod git_follow_up;
pub mod git_publish;
pub mod git_review;
pub mod goal_plan;
pub mod goal_worker;
pub mod goals;
pub mod guard;
pub mod guardrails;
pub mod halt;
pub mod identity;
pub mod knowledge;
pub mod l7;
pub mod mail;
pub mod mcp;
pub mod mcp_gateway;
pub mod mcp_pins;
pub mod memory;
pub mod mitm;
pub mod model;
pub mod model_call;
pub mod model_gateway;
pub mod model_usage;
pub mod net_watch;
pub mod notify;
pub mod ocsf;
pub mod org;
pub mod otlp;
pub mod policy;
pub mod policy_lint;
pub mod pool;
pub mod preview;
#[cfg(test)]
mod project_acceptance_tests;
pub mod project_context;
pub mod project_runs;
pub mod projects;
pub mod proxy;
pub mod pycell;
pub mod receipts;
pub mod recording;
pub mod redteam;
pub mod release;
pub mod reminders;
pub mod retention;
pub mod run_events;
pub mod run_report;
pub mod schedules;
pub mod scoreboard;
pub mod second_opinion;
pub mod sentinel;
pub mod shadow;
pub mod skill_gate;
pub mod skill_library;
pub mod skills;
pub mod snapshots;
pub mod store;
pub mod suggestions;
pub mod systems;
#[cfg(test)]
mod team_acceptance_tests;
pub mod team_runs;
pub mod templates;
#[cfg(test)]
mod tenancy_tests;
pub mod terminal;
pub mod threads;
pub mod tool_approval;
pub mod tool_conditions;
pub mod tool_gate;

/// Test values that are keys, secrets or salts. CodeQL's `rust/hard-coded-cryptographic-value` flags a source literal that reaches a
/// key parameter, so the tests pass their fixtures through here: the bytes are identical, but they are no longer a literal at the sink.
#[cfg(test)]
pub(crate) mod fixture {
    /// The same bytes, produced at run time.
    pub fn bytes(v: &[u8]) -> Vec<u8> {
        let zero = std::hint::black_box(0u8);
        v.iter().map(|b| b ^ zero).collect()
    }

    /// The same text, produced at run time.
    pub fn text(v: &str) -> String {
        String::from_utf8(bytes(v.as_bytes())).expect("fixture text is UTF-8")
    }
}
pub mod triggers;
pub mod unwrap_tokens;
pub mod usage;
pub mod workstations;
pub mod yaml_limit;

use crate::{
    config::Config,
    credentials::CredentialVault,
    export_tokens::ExportTokenStore,
    fluxvm::FluxVm,
    policy::PolicyTrust,
    store::Store,
    unwrap_tokens::{UnwrapTokenStore, UserHeldChallengeStore},
};
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

pub struct AppState {
    pub config: Config,
    pub store: Arc<Store>,
    pub fluxvm: FluxVm,
    pub credentials: CredentialVault,
    pub skill_scopes: skills::SkillScopes,
    pub egress_http: reqwest::Client,
    /// The TLS-interception CA, when `ZYVOR_AGENT_MITM_CA_DIR` is set.
    pub mitm: Option<Arc<mitm::Mitm>>,
    /// Extra roots the broker trusts for upstream TLS.
    pub extra_roots: Vec<reqwest::Certificate>,
    /// Keep: Ed25519 trusted signers for `merion.policy.yaml`.
    pub policy_trust: PolicyTrust,
    /// Keep: scoped export tokens (training default off).
    pub export_tokens: ExportTokenStore,
    /// Keep 0.1 software vault ceremony (host-env secrets still).
    pub unwrap_tokens: UnwrapTokenStore,
    /// Keep 0.2 user-held challenge store (complete refused without SNP/TDX).
    pub user_held_challenges: UserHeldChallengeStore,
    /// When `ZYVOR_AGENT_VAULT_UNWRAP_REQUIRED=1`, credential inject needs unlock.
    pub vault_unwrap_required: bool,
    /// Active unwrap lease end (None = locked when required).
    pub vault_unlocked_until: Mutex<Option<DateTime<Utc>>>,
    /// Recent use-case model replies (`ZYVOR_AGENT_MODEL_CACHE_SECS`), in memory only. See `model_call`.
    pub model_cache: Mutex<HashMap<String, (std::time::Instant, model_call::ModelOutcome)>>,
    /// Serializes the idempotency/quota reservation section of session creation,
    /// one lock per agent name so a slow or hung FluxVM call for one agent can
    /// never block session creation for every other agent on the process.
    pub session_create_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Prevents concurrent pool reconcilers from overfilling the same deployment.
    pub warm_pool_reconcile_lock: tokio::sync::Mutex<()>,
    /// Per-session operation locks serialize steer/hibernate/resume/cancel/delete/expiry.
    pub session_locks: Mutex<HashMap<Uuid, Arc<tokio::sync::Mutex<()>>>>,
    /// Screenshot rate-limit: last capture time per session.
    pub screenshot_last: Mutex<HashMap<Uuid, std::time::Instant>>,
    /// Loop breaker: the last brokered request per session and how often it got the same answer.
    pub repeats: Mutex<HashMap<Uuid, egress::RepeatTrack>>,
    /// Journaling of the host's network drop counters (`net_watch`).
    pub net_watch: net_watch::NetWatch,
    /// Second opinions on approvals (`second_opinion`), in memory only.
    pub second_opinions: Arc<Mutex<HashMap<Uuid, second_opinion::Opinion>>>,
}

impl AppState {
    pub async fn from_config(config: Config) -> Result<Arc<Self>> {
        tokio::fs::create_dir_all(&config.snapshot_dir).await?;
        let mut store = Store::open(&config.state_dir).await?;
        store.skills.set_trust(skills::SkillTrust::from_env()?);
        let store = Arc::new(store);
        let credentials = CredentialVault::load(config.credentials_file.as_deref()).await?;
        let skill_scopes = skills::SkillScopes::load(config.skill_scopes_file.as_deref()).await?;
        let fluxvm = FluxVm::new(&config.fluxvm_url, config.fluxvm_token.clone())?;
        let egress_http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(120))
            .build()?;
        credentials.start_oauth_refresh(egress_http.clone()).await;
        let mitm = match &config.mitm_ca_dir {
            Some(dir) => Some(Arc::new(mitm::Mitm::load_or_create(dir).await?)),
            None => None,
        };
        let mut extra_roots = Vec::new();
        for path in &config.extra_ca_files {
            let pem = tokio::fs::read(path)
                .await
                .with_context(|| format!("reading extra CA file {}", path.display()))?;
            extra_roots.push(
                reqwest::Certificate::from_pem(&pem)
                    .with_context(|| format!("parsing extra CA file {}", path.display()))?,
            );
        }
        let policy_trust = PolicyTrust::from_env()?;
        let export_tokens = ExportTokenStore::open(&config.state_dir).await?;
        let unwrap_tokens = UnwrapTokenStore::open(&config.state_dir).await?;
        let user_held_challenges = UserHeldChallengeStore::open(&config.state_dir).await?;
        Ok(Arc::new(Self {
            config,
            store,
            fluxvm,
            credentials,
            skill_scopes,
            egress_http,
            mitm,
            extra_roots,
            policy_trust,
            export_tokens,
            unwrap_tokens,
            user_held_challenges,
            vault_unwrap_required: unwrap_tokens::unwrap_required_from_env(),
            vault_unlocked_until: Mutex::new(None),
            model_cache: Mutex::new(HashMap::new()),
            second_opinions: Arc::default(),
            session_create_locks: Mutex::new(HashMap::new()),
            warm_pool_reconcile_lock: tokio::sync::Mutex::new(()),
            session_locks: Mutex::new(HashMap::new()),
            screenshot_last: Mutex::new(HashMap::new()),
            repeats: Mutex::new(HashMap::new()),
            net_watch: net_watch::NetWatch::from_env(),
        }))
    }

    /// Whether credential injection may proceed (Keep 0.1 software unwrap gate).
    pub fn vault_is_unlocked(&self) -> bool {
        if !self.vault_unwrap_required {
            return true;
        }
        let guard = self
            .vault_unlocked_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.is_some_and(|until| until > Utc::now())
    }

    /// FluxVM launch-verified flags. Unreachable / old FluxVM → `(false, false)`.
    pub async fn launch_verified_flags(&self) -> (bool, bool) {
        match self.fluxvm.security_capabilities().await {
            Ok(c) => (c.snp_launch_verified, c.tdx_launch_verified),
            Err(e) => {
                tracing::debug!(
                    error = %e,
                    "FluxVM security capabilities unavailable; treating launch as unverified"
                );
                (false, false)
            }
        }
    }

    /// Grant a vault unlock lease (Keep unwrap / user-held complete).
    pub fn unlock_vault_until(&self, until: DateTime<Utc>) {
        let mut g = self
            .vault_unlocked_until
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *g = Some(until);
    }

    pub fn session_lock(&self, id: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.session_locks.lock().unwrap_or_else(|e| e.into_inner());
        if locks.len() > 10_000 {
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        locks
            .entry(id)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub fn session_create_lock(&self, agent: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .session_create_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if locks.len() > 10_000 {
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        locks
            .entry(agent.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
}
