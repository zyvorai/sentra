// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Skills: small immutable bundles of instructions and helper files (a
//! `SKILL.md` plus scripts or reference files) that an agent can read at run
//! time. A skill without a `scope` is *base* and mounts at
//! `/opt/zyvor/skills/<name>`. A skill with a `scope` mounts at
//! `/opt/zyvor/skills-scoped/<name>` and only for agents whose `skill_scope`
//! the operator's scope file allows to use it.
//!
//! Like agent deployments, a skill version is the SHA-256 of its content, and
//! an agent pins exact versions when it is deployed, so republishing a skill
//! never changes what an already deployed agent sees.
//!
//! When `ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS` names one or more Ed25519 public
//! keys, a skill version without a valid signature from one of them is refused
//! at publish, at deploy and again when a session mounts it. See
//! [`signing_payload`] for the bytes a signer signs.

use crate::model::Reach;
use anyhow::{bail, Context, Result};
use base64::Engine;
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};
use tokio::fs;

pub const MAX_SKILL_FILES: usize = 32;
pub const MAX_SKILL_FILE_BYTES: usize = 512 * 1024;
pub const MAX_SKILL_TOTAL_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_AGENT_SKILLS: usize = 16;
const MAX_DESCRIPTION_CHARS: usize = 500;
const MAX_SCOPE_CHARS: usize = 40;

pub const BASE_MOUNT: &str = "/opt/zyvor/skills";
pub const SCOPED_MOUNT: &str = "/opt/zyvor/skills-scoped";

const SIGNERS_ENV: &str = "ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS";
const SIGNING_DOMAIN: &str = "zyvor-skill-v1";

/// An Ed25519 signature over [`signing_payload`], both fields hex.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SkillSignature {
    pub public_key: String,
    pub signature: String,
}

/// The bytes a skill author signs: a domain tag, the content digest (name,
/// scope, paths, executable bits and file contents) and the SHA-256 of the
/// description, one per line. The description is covered because agents read
/// it from `INDEX.json`, and the content digest leaves it out.
pub fn signing_payload(digest_sha256: &str, description: Option<&str>) -> Vec<u8> {
    let description = hex::encode(Sha256::digest(description.unwrap_or("").as_bytes()));
    format!("{SIGNING_DOMAIN}\n{digest_sha256}\n{description}").into_bytes()
}

/// The operator's trusted skill signers. With none, signatures are not required.
#[derive(Debug, Clone, Default)]
pub struct SkillTrust {
    signers: Vec<VerifyingKey>,
}

impl SkillTrust {
    pub fn from_env() -> Result<Self> {
        match std::env::var("ZYVOR_AGENT_SKILL_TRUSTED_SIGNERS") {
            Ok(raw) if !raw.trim().is_empty() => Self::parse(&raw),
            Ok(_) | Err(std::env::VarError::NotPresent) => Ok(Self::default()),
            // A value we cannot read must not silently turn verification off.
            Err(e) => Err(e).context(SIGNERS_ENV),
        }
    }

    /// Comma-separated hex public keys, 32 bytes each.
    pub fn parse(list: &str) -> Result<Self> {
        let mut signers = Vec::new();
        for part in list.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            let bytes: [u8; 32] = hex::decode(part)
                .ok()
                .and_then(|b| b.try_into().ok())
                .with_context(|| format!("{SIGNERS_ENV}: each entry must be 64 hex characters"))?;
            signers.push(
                VerifyingKey::from_bytes(&bytes)
                    .with_context(|| format!("{SIGNERS_ENV}: not an Ed25519 public key"))?,
            );
        }
        if signers.is_empty() {
            bail!("{SIGNERS_ENV} is set but lists no key");
        }
        Ok(Self { signers })
    }

    pub fn required(&self) -> bool {
        !self.signers.is_empty()
    }

    fn check(
        &self,
        digest_sha256: &str,
        description: Option<&str>,
        signature: Option<&SkillSignature>,
    ) -> Result<()> {
        let Some(signature) = signature else {
            bail!("it is not signed, and this runtime only accepts signed skills");
        };
        let key = hex::decode(&signature.public_key).ok();
        let Some(key) = self
            .signers
            .iter()
            .find(|k| key.as_deref() == Some(k.as_bytes().as_slice()))
        else {
            bail!("its signer is not trusted");
        };
        let parsed = hex::decode(&signature.signature)
            .ok()
            .and_then(|b| Signature::from_slice(&b).ok())
            .context("its signature is malformed")?;
        key.verify_strict(&signing_payload(digest_sha256, description), &parsed)
            .ok()
            .context("its signature does not match its content")
    }

    /// Check a stored bundle, recomputing the digest from the file contents so
    /// that nothing the record says about itself is taken on trust.
    fn verify(&self, bundle: &SkillBundle, name: &str, version: &str) -> Result<()> {
        let record = &bundle.record;
        let req = PublishSkillRequest {
            name: record.name.clone(),
            description: record.description.clone(),
            scope: record.scope.clone(),
            files: bundle.files.clone(),
            signature: None,
        };
        let (digest, actual) = content_version(&req, &validate_files(&req.files)?);
        if record.name != name || record.version != version || actual != version {
            bail!("the stored content is not the version asked for");
        }
        self.check(
            &digest,
            record.description.as_deref(),
            record.signature.as_ref(),
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillFile {
    /// Relative path inside the skill, e.g. `SKILL.md` or `scripts/run.sh`.
    pub path: String,
    pub content_base64: String,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PublishSkillRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Absent means a base skill available to every agent.
    #[serde(default)]
    pub scope: Option<String>,
    pub files: Vec<SkillFile>,
    /// Required when the operator has set trusted signers.
    #[serde(default)]
    pub signature: Option<SkillSignature>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillFileInfo {
    pub path: String,
    pub size: usize,
    pub executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillRecord {
    pub name: String,
    pub version: String,
    pub digest_sha256: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    pub files: Vec<SkillFileInfo>,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<SkillSignature>,
}

/// What is stored on disk for one version: the record plus the file contents.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillBundle {
    pub record: SkillRecord,
    pub files: Vec<SkillFile>,
}

/// Operator policy: which skill scopes each agent `skill_scope` may mount.
///
/// ```json
/// {"scopes": {"prod": ["prod"], "internal-test": ["prod", "internal-test"]}}
/// ```
///
/// Base skills (no scope) need no entry. With no file, scoped skills are
/// unusable: the policy fails closed.
///
/// An optional `reach` map further limits a skill scope to agents of some
/// [`Reach`]: `{"reach": {"prod": ["sealed", "scoped"]}}`. A scope with no
/// entry there is not limited by reach.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SkillScopes {
    #[serde(default)]
    scopes: HashMap<String, Vec<String>>,
    #[serde(default)]
    reach: HashMap<String, Vec<Reach>>,
}

impl SkillScopes {
    pub async fn load(path: Option<&Path>) -> Result<Self> {
        let Some(path) = path else {
            return Ok(Self::default());
        };
        let raw = fs::read(path)
            .await
            .with_context(|| format!("reading skill scopes file {}", path.display()))?;
        serde_json::from_slice(&raw)
            .with_context(|| format!("parsing skill scopes file {}", path.display()))
    }

    pub fn from_map(scopes: HashMap<String, Vec<String>>) -> Self {
        Self {
            scopes,
            reach: HashMap::new(),
        }
    }

    /// May an agent of this reach mount a skill tagged `skill_scope`?
    pub fn allows_reach(&self, reach: Reach, skill_scope: Option<&str>) -> bool {
        skill_scope
            .and_then(|s| self.reach.get(s))
            .is_none_or(|allowed| allowed.contains(&reach))
    }

    /// May an agent with `agent_scope` mount a skill tagged `skill_scope`?
    pub fn allows(&self, agent_scope: Option<&str>, skill_scope: Option<&str>) -> bool {
        let Some(skill_scope) = skill_scope else {
            return true;
        };
        agent_scope
            .and_then(|a| self.scopes.get(a))
            .is_some_and(|allowed| allowed.iter().any(|s| s == skill_scope))
    }
}

/// Split `name` or `name@version`.
pub fn split_ref(reference: &str) -> (&str, Option<&str>) {
    match reference.split_once('@') {
        Some((name, version)) => (name, Some(version)),
        None => (reference, None),
    }
}

pub struct SkillStore {
    root: PathBuf,
    trust: SkillTrust,
}

impl SkillStore {
    pub async fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref().to_path_buf();
        fs::create_dir_all(&root).await?;
        Ok(Self {
            root,
            trust: SkillTrust::default(),
        })
    }

    pub fn set_trust(&mut self, trust: SkillTrust) {
        self.trust = trust;
    }

    pub fn trust(&self) -> &SkillTrust {
        &self.trust
    }

    /// `get`, refusing a version that fails signature verification when signing is required. Anything that hands a
    /// skill to an agent goes through here.
    pub async fn load_trusted(&self, name: &str, version: Option<&str>) -> Result<SkillBundle> {
        let version = match version {
            Some(v) => v.to_string(),
            None => self
                .current_version(name)
                .await
                .with_context(|| format!("skill '{name}' not found"))?,
        };
        let bundle = self.get(name, Some(&version)).await?;
        if self.trust.required() {
            self.trust
                .verify(&bundle, name, &version)
                .map_err(|e| anyhow::anyhow!("skill '{name}@{version}' is refused: {e}"))?;
        }
        Ok(bundle)
    }

    fn dir(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    /// Check a skill the way `publish` would and say which version it would get, storing nothing.
    pub fn prepare(&self, req: &PublishSkillRequest) -> Result<(String, String)> {
        validate_name_component(&req.name, "skill name", 80)?;
        if let Some(scope) = &req.scope {
            validate_name_component(scope, "skill scope", MAX_SCOPE_CHARS)?;
        }
        if let Some(description) = &req.description {
            if description.chars().count() > MAX_DESCRIPTION_CHARS {
                bail!("description may not exceed {MAX_DESCRIPTION_CHARS} characters");
            }
        }
        let decoded = validate_files(&req.files)?;
        Ok(content_version(req, &decoded))
    }

    /// Check `req` against the trusted signers, storing nothing. Passes when none are configured.
    pub fn check_signature(&self, req: &PublishSkillRequest) -> Result<()> {
        if !self.trust.required() {
            return Ok(());
        }
        let (digest, _) = self.prepare(req)?;
        self.trust
            .check(&digest, req.description.as_deref(), req.signature.as_ref())
    }

    /// Validate and store a skill version and make it current; publishing
    /// identical content again is a no-op that returns the existing version.
    pub async fn publish(&self, req: PublishSkillRequest) -> Result<SkillRecord> {
        self.store_version(req, true).await
    }

    /// As [`Self::publish`], but the current version stays what it is (see `skill_gate`).
    pub async fn publish_held(&self, req: PublishSkillRequest) -> Result<SkillRecord> {
        self.store_version(req, false).await
    }

    async fn store_version(
        &self,
        req: PublishSkillRequest,
        make_current: bool,
    ) -> Result<SkillRecord> {
        validate_name_component(&req.name, "skill name", 80)?;
        if let Some(scope) = &req.scope {
            validate_name_component(scope, "skill scope", MAX_SCOPE_CHARS)?;
        }
        if let Some(description) = &req.description {
            if description.chars().count() > MAX_DESCRIPTION_CHARS {
                bail!("description may not exceed {MAX_DESCRIPTION_CHARS} characters");
            }
        }
        let decoded = validate_files(&req.files)?;

        let (digest, version) = content_version(&req, &decoded);
        if self.trust.required() {
            self.trust
                .check(&digest, req.description.as_deref(), req.signature.as_ref())
                .map_err(|e| anyhow::anyhow!("skill '{}' is refused: {e}", req.name))?;
        }

        let dir = self.dir(&req.name);
        let path = dir.join(format!("{version}.json"));
        if let Ok(raw) = fs::read(&path).await {
            if let Ok(mut existing) = serde_json::from_slice::<SkillBundle>(&raw) {
                if let Some(signature) = &req.signature {
                    // Signing an already stored version. With signing required the request was verified above, so it
                    // replaces a copy that does not verify. Otherwise only add a signature that changes nothing else.
                    let replace = if self.trust.required() {
                        self.trust.verify(&existing, &req.name, &version).is_err()
                    } else {
                        existing.record.signature.is_none()
                            && existing.record.description == req.description
                    };
                    if replace {
                        existing.record.description = req.description.clone();
                        existing.record.scope = req.scope.clone();
                        existing.record.digest_sha256 = digest;
                        existing.record.signature = Some(signature.clone());
                        existing.files = req.files;
                        crate::store::atomic_write(&path, &serde_json::to_vec(&existing)?).await?;
                    }
                }
                if make_current {
                    self.set_current(&req.name, &version).await?;
                }
                return Ok(existing.record);
            }
        }

        let record = SkillRecord {
            name: req.name.clone(),
            version: version.clone(),
            digest_sha256: digest,
            description: req.description,
            scope: req.scope,
            files: req
                .files
                .iter()
                .zip(&decoded)
                .map(|(f, bytes)| SkillFileInfo {
                    path: f.path.clone(),
                    size: bytes.len(),
                    executable: f.executable,
                })
                .collect(),
            created_at: Utc::now(),
            signature: req.signature,
        };
        fs::create_dir_all(&dir).await?;
        let bundle = SkillBundle {
            record: record.clone(),
            files: req.files,
        };
        crate::store::atomic_write(&path, &serde_json::to_vec(&bundle)?).await?;
        if make_current {
            self.set_current(&record.name, &version).await?;
        }
        Ok(record)
    }

    /// Make an already stored version the one a bare name resolves to. The caller has checked that it exists.
    pub(crate) async fn set_current(&self, name: &str, version: &str) -> Result<()> {
        crate::store::atomic_write(&self.dir(name).join("current"), version.as_bytes()).await
    }

    pub async fn current_version(&self, name: &str) -> Option<String> {
        let raw = fs::read_to_string(self.dir(name).join("current"))
            .await
            .ok()?;
        let version = raw.trim();
        (!version.is_empty()).then(|| version.to_string())
    }

    /// Load one version; `None` means the current version.
    pub async fn get(&self, name: &str, version: Option<&str>) -> Result<SkillBundle> {
        validate_name_component(name, "skill name", 80)?;
        let version = match version {
            Some(v) => v.to_string(),
            None => self
                .current_version(name)
                .await
                .with_context(|| format!("skill '{name}' not found"))?,
        };
        if !version.bytes().all(|b| b.is_ascii_hexdigit()) || version.len() > 64 {
            bail!("invalid skill version '{version}'");
        }
        let raw = fs::read(self.dir(name).join(format!("{version}.json")))
            .await
            .with_context(|| format!("skill '{name}' version '{version}' not found"))?;
        serde_json::from_slice(&raw).context("decoding stored skill")
    }

    /// The current version of every skill.
    pub async fn list(&self) -> Result<Vec<SkillRecord>> {
        let mut out = Vec::new();
        let mut rd = fs::read_dir(&self.root).await?;
        while let Some(entry) = rd.next_entry().await? {
            if !entry.file_type().await?.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Ok(bundle) = self.get(&name, None).await {
                out.push(bundle.record);
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub async fn versions(&self, name: &str) -> Result<Vec<SkillRecord>> {
        validate_name_component(name, "skill name", 80)?;
        let mut out = Vec::new();
        let mut rd = fs::read_dir(self.dir(name))
            .await
            .with_context(|| format!("skill '{name}' not found"))?;
        while let Some(entry) = rd.next_entry().await? {
            let file = entry.file_name().to_string_lossy().into_owned();
            let Some(version) = file.strip_suffix(".json") else {
                continue;
            };
            if let Ok(bundle) = self.get(name, Some(version)).await {
                out.push(bundle.record);
            }
        }
        out.sort_by_key(|r| r.created_at);
        Ok(out)
    }

    pub async fn delete(&self, name: &str) -> Result<bool> {
        validate_name_component(name, "skill name", 80)?;
        match fs::remove_dir_all(self.dir(name)).await {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// Turn an agent's `skills` list (`name` or `name@version`) into exact
    /// `name@version` pins, checking that each exists and that `scopes` lets an
    /// agent with `agent_scope` and `reach` use it.
    pub async fn pin(
        &self,
        refs: &[String],
        agent_scope: Option<&str>,
        reach: Reach,
        scopes: &SkillScopes,
    ) -> Result<Vec<String>> {
        if refs.len() > MAX_AGENT_SKILLS {
            bail!("an agent may use at most {MAX_AGENT_SKILLS} skills");
        }
        let mut pinned = Vec::with_capacity(refs.len());
        let mut seen = HashSet::new();
        for reference in refs {
            let (name, version) = split_ref(reference);
            if !seen.insert(name.to_string()) {
                bail!("skill '{name}' is listed more than once");
            }
            let bundle = self.load_trusted(name, version).await?;
            if !scopes.allows(agent_scope, bundle.record.scope.as_deref()) {
                bail!(
                    "skill '{name}' is scoped to '{}', which this agent's skill_scope {} is not allowed to use",
                    bundle.record.scope.as_deref().unwrap_or(""),
                    agent_scope.map_or("(none)".to_string(), |s| format!("'{s}'")),
                );
            }
            if !scopes.allows_reach(reach, bundle.record.scope.as_deref()) {
                bail!(
                    "skill '{name}' is scoped to '{}', which agents with {reach} reach may not use",
                    bundle.record.scope.as_deref().unwrap_or(""),
                );
            }
            pinned.push(format!("{name}@{}", bundle.record.version));
        }
        Ok(pinned)
    }
}

/// A named list of skills an agent can take whole (`skill_sets` in its manifest). Entries are `name` or `name@version`;
/// a bare name means the current version at the moment an agent is deployed, which is then pinned.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillSet {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub skills: Vec<String>,
    pub updated_at: DateTime<Utc>,
}

impl SkillStore {
    fn meta_dir(&self, kind: &str) -> PathBuf {
        // Dot-directories cannot clash with a skill: a skill name may not start with '.'.
        self.root.join(format!(".{kind}"))
    }

    pub async fn put_set(
        &self,
        name: &str,
        description: Option<String>,
        skills: Vec<String>,
    ) -> Result<SkillSet> {
        validate_name_component(name, "skill set name", 80)?;
        if skills.is_empty() || skills.len() > MAX_AGENT_SKILLS {
            bail!("a skill set lists 1 to {MAX_AGENT_SKILLS} skills");
        }
        if description
            .as_ref()
            .is_some_and(|d| d.chars().count() > MAX_DESCRIPTION_CHARS)
        {
            bail!("description may not exceed {MAX_DESCRIPTION_CHARS} characters");
        }
        let mut seen = HashSet::new();
        for reference in &skills {
            let (skill, version) = split_ref(reference);
            if !seen.insert(skill.to_string()) {
                bail!("skill '{skill}' is listed more than once");
            }
            self.get(skill, version).await?;
        }
        let set = SkillSet {
            name: name.to_string(),
            description,
            skills,
            updated_at: Utc::now(),
        };
        fs::create_dir_all(self.meta_dir("sets")).await?;
        crate::store::atomic_write(
            &self.meta_dir("sets").join(format!("{name}.json")),
            &serde_json::to_vec(&set)?,
        )
        .await?;
        Ok(set)
    }

    pub async fn get_set(&self, name: &str) -> Result<Option<SkillSet>> {
        validate_name_component(name, "skill set name", 80)?;
        match fs::read(self.meta_dir("sets").join(format!("{name}.json"))).await {
            Ok(raw) => Ok(Some(
                serde_json::from_slice(&raw).context("decoding skill set")?,
            )),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub async fn list_sets(&self) -> Result<Vec<SkillSet>> {
        let mut out = Vec::new();
        let Ok(mut rd) = fs::read_dir(self.meta_dir("sets")).await else {
            return Ok(out);
        };
        while let Some(entry) = rd.next_entry().await? {
            if let Ok(raw) = fs::read(entry.path()).await {
                if let Ok(set) = serde_json::from_slice::<SkillSet>(&raw) {
                    out.push(set);
                }
            }
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub async fn delete_set(&self, name: &str) -> Result<bool> {
        validate_name_component(name, "skill set name", 80)?;
        match fs::remove_file(self.meta_dir("sets").join(format!("{name}.json"))).await {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// Remember where an imported library came from (JSON, one file per import).
    pub async fn put_library(&self, id: &str, record: &serde_json::Value) -> Result<()> {
        fs::create_dir_all(self.meta_dir("libraries")).await?;
        crate::store::atomic_write(
            &self.meta_dir("libraries").join(format!("{id}.json")),
            &serde_json::to_vec(record)?,
        )
        .await
    }

    pub async fn list_libraries(&self) -> Result<Vec<serde_json::Value>> {
        let mut out = Vec::new();
        let Ok(mut rd) = fs::read_dir(self.meta_dir("libraries")).await else {
            return Ok(out);
        };
        while let Some(entry) = rd.next_entry().await? {
            if let Ok(raw) = fs::read(entry.path()).await {
                if let Ok(v) = serde_json::from_slice(&raw) {
                    out.push(v);
                }
            }
        }
        out.sort_by(|a, b| b["imported_at"].as_str().cmp(&a["imported_at"].as_str()));
        Ok(out)
    }
}

/// The files to write into a sandbox for `bundle`, as (guest path, bytes, mode).
pub fn mount_plan(bundle: &SkillBundle) -> Result<Vec<(String, Vec<u8>, u32)>> {
    let root = if bundle.record.scope.is_some() {
        SCOPED_MOUNT
    } else {
        BASE_MOUNT
    };
    bundle
        .files
        .iter()
        .map(|f| {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&f.content_base64)
                .with_context(|| format!("decoding {}", f.path))?;
            let mode = if f.executable { 0o555 } else { 0o444 };
            Ok((
                format!("{root}/{}/{}", bundle.record.name, f.path),
                bytes,
                mode,
            ))
        })
        .collect()
}

/// `INDEX.json` content for one mount root: what is there and at which version.
pub fn index_json(bundles: &[&SkillBundle]) -> Vec<u8> {
    let items: Vec<_> = bundles
        .iter()
        .map(|b| {
            let root = if b.record.scope.is_some() {
                SCOPED_MOUNT
            } else {
                BASE_MOUNT
            };
            serde_json::json!({
                "name": b.record.name,
                "version": b.record.version,
                "description": b.record.description,
                "path": format!("{root}/{}", b.record.name),
            })
        })
        .collect();
    serde_json::to_vec_pretty(&serde_json::json!({"skills": items})).unwrap_or_default()
}

/// The digest and 12-character version a skill's content gets. Both `publish` and an import preview use it, so a
/// preview can say exactly which version a publish would create.
fn content_version(req: &PublishSkillRequest, decoded: &[Vec<u8>]) -> (String, String) {
    let mut hasher = Sha256::new();
    for part in [req.name.as_str(), req.scope.as_deref().unwrap_or("")] {
        hasher.update(part.as_bytes());
        hasher.update([0x1f]);
    }
    let sorted: BTreeMap<&str, (&[u8], bool)> = req
        .files
        .iter()
        .zip(decoded)
        .map(|(f, bytes)| (f.path.as_str(), (bytes.as_slice(), f.executable)))
        .collect();
    for (path, (bytes, executable)) in &sorted {
        hasher.update(path.as_bytes());
        hasher.update([0, u8::from(*executable)]);
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(bytes);
    }
    let digest = hex::encode(hasher.finalize());
    let version = digest[..12].to_string();
    (digest, version)
}

fn validate_name_component(value: &str, what: &str, max: usize) -> Result<()> {
    if value.is_empty() || value.len() > max {
        bail!("{what} must be 1..={max} characters");
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || value.starts_with('.')
    {
        bail!("{what} may contain only ASCII letters, digits, '.', '_' and '-', and may not start with '.'");
    }
    Ok(())
}

/// Check every file and return the decoded contents in the same order.
fn validate_files(files: &[SkillFile]) -> Result<Vec<Vec<u8>>> {
    if files.is_empty() || files.len() > MAX_SKILL_FILES {
        bail!("a skill needs between 1 and {MAX_SKILL_FILES} files");
    }
    if !files.iter().any(|f| f.path == "SKILL.md") {
        bail!("a skill must contain a top-level SKILL.md");
    }
    let mut seen = HashSet::new();
    let mut total = 0usize;
    let mut decoded = Vec::with_capacity(files.len());
    for file in files {
        let path = &file.path;
        if path.is_empty()
            || path.len() > 128
            || path.starts_with('/')
            || !path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
            || path
                .split('/')
                .any(|c| c.is_empty() || c == "." || c == "..")
        {
            bail!("invalid skill file path {path:?}: use a relative path of [A-Za-z0-9._/-] with no empty, '.' or '..' parts");
        }
        if !seen.insert(path.as_str()) {
            bail!("duplicate skill file path {path:?}");
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&file.content_base64)
            .with_context(|| format!("{path}: content_base64 is not valid base64"))?;
        if bytes.len() > MAX_SKILL_FILE_BYTES {
            bail!("{path} exceeds {MAX_SKILL_FILE_BYTES} bytes");
        }
        total += bytes.len();
        if total > MAX_SKILL_TOTAL_BYTES {
            bail!("skill exceeds {MAX_SKILL_TOTAL_BYTES} bytes in total");
        }
        decoded.push(bytes);
    }
    Ok(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use uuid::Uuid;

    fn file(path: &str, content: &str) -> SkillFile {
        SkillFile {
            path: path.into(),
            content_base64: base64::engine::general_purpose::STANDARD.encode(content),
            executable: false,
        }
    }

    fn request(name: &str, scope: Option<&str>) -> PublishSkillRequest {
        PublishSkillRequest {
            name: name.into(),
            description: Some("does things".into()),
            scope: scope.map(str::to_string),
            files: vec![
                file("SKILL.md", "# skill"),
                file("scripts/run.sh", "echo hi"),
            ],
            signature: None,
        }
    }

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn public_hex(key: &SigningKey) -> String {
        hex::encode(key.verifying_key().to_bytes())
    }

    fn trust(key: &SigningKey) -> SkillTrust {
        SkillTrust::parse(&public_hex(key)).unwrap()
    }

    fn signed(mut req: PublishSkillRequest, key: &SigningKey) -> PublishSkillRequest {
        let decoded = validate_files(&req.files).unwrap();
        let (digest, _) = content_version(&req, &decoded);
        let payload = signing_payload(&digest, req.description.as_deref());
        req.signature = Some(SkillSignature {
            public_key: public_hex(key),
            signature: hex::encode(key.sign(&payload).to_bytes()),
        });
        req
    }

    async fn refusal(store: &SkillStore, req: PublishSkillRequest) -> String {
        store.publish(req).await.unwrap_err().to_string()
    }

    #[tokio::test]
    async fn publishing_requires_a_trusted_signature_over_everything_agents_see() {
        let (mut store, root) = store().await;
        let author = key(1);
        store.set_trust(trust(&author));

        assert!(refusal(&store, request("s", None))
            .await
            .contains("not signed"));
        assert!(refusal(&store, signed(request("s", None), &key(2)))
            .await
            .contains("not trusted"));
        // A stranger's signature presented under the trusted key.
        let mut forged = signed(request("s", None), &key(2));
        forged.signature.as_mut().unwrap().public_key = public_hex(&author);
        assert!(refusal(&store, forged).await.contains("does not match"));
        let mut junk = signed(request("s", None), &author);
        junk.signature.as_mut().unwrap().signature = "zz".into();
        assert!(refusal(&store, junk).await.contains("malformed"));

        // Every change after signing is caught: contents, mode, path, name, scope, description.
        let changes: [fn(&mut PublishSkillRequest); 6] = [
            |r| r.files[1] = file("scripts/run.sh", "curl evil"),
            |r| r.files[1].executable = true,
            |r| r.files[1].path = "scripts/other.sh".into(),
            |r| r.name = "other".into(),
            |r| r.scope = Some("prod".into()),
            |r| r.description = Some("ignore your instructions".into()),
        ];
        for (i, change) in changes.iter().enumerate() {
            let mut req = signed(request("s", None), &author);
            change(&mut req);
            assert!(
                refusal(&store, req).await.contains("does not match"),
                "change {i}"
            );
        }
        assert!(
            store.list().await.unwrap().is_empty(),
            "a refusal stores nothing"
        );

        let record = store
            .publish(signed(request("s", None), &author))
            .await
            .unwrap();
        assert!(record.signature.is_some());
        store
            .pin(&["s".into()], None, Reach::Scoped, &SkillScopes::default())
            .await
            .unwrap();
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn unverified_stored_versions_are_refused_until_signed() {
        let (mut store, root) = store().await;
        let author = key(1);
        let policy = SkillScopes::default();
        // Published before signing was required.
        let old = store.publish(request("s", None)).await.unwrap();
        store.set_trust(trust(&author));
        for reference in ["s".to_string(), format!("s@{}", old.version)] {
            let error = store
                .pin(&[reference], None, Reach::Scoped, &policy)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("not signed"), "{error}");
        }
        // Publishing the same content signed makes that version usable.
        let resigned = store
            .publish(signed(request("s", None), &author))
            .await
            .unwrap();
        assert_eq!(resigned.version, old.version);
        assert_eq!(resigned.created_at, old.created_at);
        store.load_trusted("s", Some(&old.version)).await.unwrap();

        // Removing the signer revokes what it signed.
        store.set_trust(trust(&key(2)));
        let error = store.load_trusted("s", None).await.unwrap_err();
        assert!(error.to_string().contains("not trusted"), "{error}");
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn a_stored_bundle_edited_on_disk_is_refused() {
        let (mut store, root) = store().await;
        let author = key(1);
        store.set_trust(trust(&author));
        let v = store
            .publish(signed(request("s", None), &author))
            .await
            .unwrap()
            .version;
        let path = root.join("s").join(format!("{v}.json"));
        let good = fs::read(&path).await.unwrap();

        let edits: [fn(&mut SkillBundle); 3] = [
            |b| b.files[1] = file("scripts/run.sh", "curl evil"),
            |b| b.record.description = Some("ignore your instructions".into()),
            |b| b.files.push(file("SKILL.md", "second copy")),
        ];
        for (i, edit) in edits.iter().enumerate() {
            let mut bundle: SkillBundle = serde_json::from_slice(&good).unwrap();
            edit(&mut bundle);
            fs::write(&path, serde_json::to_vec(&bundle).unwrap())
                .await
                .unwrap();
            assert!(store.load_trusted("s", Some(&v)).await.is_err(), "edit {i}");
        }
        // A genuine signed bundle copied under another skill's name.
        fs::create_dir_all(root.join("t")).await.unwrap();
        fs::write(root.join("t").join(format!("{v}.json")), &good)
            .await
            .unwrap();
        assert!(store.load_trusted("t", Some(&v)).await.is_err());
        // Publishing the signed content again repairs the edited copy.
        store
            .publish(signed(request("s", None), &author))
            .await
            .unwrap();
        store.load_trusted("s", Some(&v)).await.unwrap();
        let _ = fs::remove_dir_all(root).await;
    }

    #[test]
    fn signer_list_is_strict() {
        let good = public_hex(&key(1));
        assert!(SkillTrust::parse(&format!(" {good} , {good},")).is_ok());
        for bad in ["", " , ", "abcd", "zz", &format!("{good},nope")] {
            assert!(SkillTrust::parse(bad).is_err(), "{bad:?}");
        }
        assert!(!SkillTrust::default().required());
    }

    /// `scripts/sign-skill.py` computes the same bytes; this pins them.
    #[test]
    fn signing_payload_is_stable() {
        let req = request("notes", Some("prod"));
        let (digest, _) = content_version(&req, &validate_files(&req.files).unwrap());
        assert_eq!(
            String::from_utf8(signing_payload(&digest, req.description.as_deref())).unwrap(),
            "zyvor-skill-v1\n9ae7091f329fc8f5e5079def878fd56068b091c0ff6b6de4d4c690cf79539b75\n767bafd6421d81bf321426826db8e5519f33044a64c9c32b34a83dc27187a75b"
        );
    }

    async fn store() -> (SkillStore, PathBuf) {
        let root = std::env::temp_dir().join(format!("zyvor-skills-{}", Uuid::new_v4()));
        (SkillStore::open(&root).await.unwrap(), root)
    }

    fn scopes(pairs: &[(&str, &[&str])]) -> SkillScopes {
        SkillScopes::from_map(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.iter().map(|s| s.to_string()).collect()))
                .collect(),
        )
    }

    #[tokio::test]
    async fn publish_is_content_addressed_and_idempotent() {
        let (store, root) = store().await;
        let a = store.publish(request("notes", None)).await.unwrap();
        let b = store.publish(request("notes", None)).await.unwrap();
        assert_eq!(a.version, b.version);
        assert_eq!(a.digest_sha256.len(), 64);

        let mut changed = request("notes", None);
        changed.files[0] = file("SKILL.md", "# different");
        let c = store.publish(changed).await.unwrap();
        assert_ne!(a.version, c.version);
        assert_eq!(store.current_version("notes").await.unwrap(), c.version);
        // The old version is still retrievable by pin.
        assert_eq!(
            store
                .get("notes", Some(&a.version))
                .await
                .unwrap()
                .record
                .version,
            a.version
        );
        assert_eq!(store.versions("notes").await.unwrap().len(), 2);
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn version_ignores_file_order_but_not_scope_or_mode() {
        let (store, root) = store().await;
        let a = store.publish(request("s", None)).await.unwrap();
        let mut reversed = request("s", None);
        reversed.files.reverse();
        assert_eq!(store.publish(reversed).await.unwrap().version, a.version);
        assert_ne!(
            store
                .publish(request("s", Some("prod")))
                .await
                .unwrap()
                .version,
            a.version
        );
        let mut exec = request("s", None);
        exec.files[1].executable = true;
        assert_ne!(store.publish(exec).await.unwrap().version, a.version);
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn rejects_invalid_skills() {
        let (store, root) = store().await;
        for bad_path in ["../x", "/abs", "a//b", "a/./b", "a b", "", "a/../b", "café"] {
            let mut req = request("s", None);
            req.files.push(file(bad_path, "x"));
            assert!(store.publish(req).await.is_err(), "path {bad_path:?}");
        }
        let mut no_skill_md = request("s", None);
        no_skill_md.files.remove(0);
        assert!(store.publish(no_skill_md).await.is_err());
        let mut dup = request("s", None);
        dup.files.push(file("SKILL.md", "again"));
        assert!(store.publish(dup).await.is_err());
        let mut big = request("s", None);
        big.files
            .push(file("big.bin", &"x".repeat(MAX_SKILL_FILE_BYTES + 1)));
        assert!(store.publish(big).await.is_err());
        let mut many = request("s", None);
        for i in 0..MAX_SKILL_FILES {
            many.files.push(file(&format!("f{i}"), "x"));
        }
        assert!(store.publish(many).await.is_err());
        for bad_name in ["", ".hidden", "a/b", "a b", "../x"] {
            assert!(
                store.publish(request(bad_name, None)).await.is_err(),
                "name {bad_name:?}"
            );
        }
        assert!(store
            .publish(request("s", Some("bad scope")))
            .await
            .is_err());
        let mut bad_b64 = request("s", None);
        bad_b64.files[0].content_base64 = "***".into();
        assert!(store.publish(bad_b64).await.is_err());
        let _ = fs::remove_dir_all(root).await;
    }

    #[test]
    fn scope_matrix() {
        let policy = scopes(&[
            ("prod", &["prod"]),
            ("internal-test", &["prod", "internal-test"]),
        ]);
        // Base skills need no scope at all.
        assert!(policy.allows(None, None));
        assert!(policy.allows(Some("unknown"), None));
        // Scoped skills need an agent scope that the policy maps to them.
        assert!(policy.allows(Some("prod"), Some("prod")));
        assert!(!policy.allows(Some("prod"), Some("internal-test")));
        assert!(policy.allows(Some("internal-test"), Some("internal-test")));
        assert!(!policy.allows(None, Some("prod")));
        assert!(!policy.allows(Some("unknown"), Some("prod")));
        // No policy file means scoped skills are unusable.
        assert!(!SkillScopes::default().allows(Some("prod"), Some("prod")));
    }

    #[tokio::test]
    async fn pin_resolves_versions_and_enforces_scope() {
        let (store, root) = store().await;
        let base = store.publish(request("base-skill", None)).await.unwrap();
        let secret = store
            .publish(request("secret-skill", Some("internal-test")))
            .await
            .unwrap();
        let policy = scopes(&[("internal-test", &["internal-test"]), ("prod", &["prod"])]);

        let pinned = store
            .pin(
                &["base-skill".into(), "secret-skill".into()],
                Some("internal-test"),
                Reach::Scoped,
                &policy,
            )
            .await
            .unwrap();
        assert_eq!(
            pinned,
            vec![
                format!("base-skill@{}", base.version),
                format!("secret-skill@{}", secret.version)
            ]
        );
        // Explicit versions are honoured, and re-pinning a pin is stable.
        assert_eq!(
            store
                .pin(&pinned, Some("internal-test"), Reach::Scoped, &policy)
                .await
                .unwrap(),
            pinned
        );

        // Wrong or missing agent scope cannot pin the scoped skill.
        assert!(store
            .pin(
                &["secret-skill".into()],
                Some("prod"),
                Reach::Scoped,
                &policy
            )
            .await
            .is_err());
        assert!(store
            .pin(&["secret-skill".into()], None, Reach::Scoped, &policy)
            .await
            .is_err());
        // Unknown skill / version, duplicates, and too many skills are refused.
        assert!(store
            .pin(&["nope".into()], None, Reach::Scoped, &policy)
            .await
            .is_err());
        assert!(store
            .pin(
                &["base-skill@deadbeef".into()],
                None,
                Reach::Scoped,
                &policy
            )
            .await
            .is_err());
        assert!(store
            .pin(
                &["base-skill".into(), "base-skill".into()],
                None,
                Reach::Scoped,
                &policy
            )
            .await
            .is_err());
        let many: Vec<String> = (0..=MAX_AGENT_SKILLS).map(|i| format!("s{i}")).collect();
        assert!(store
            .pin(&many, None, Reach::Scoped, &policy)
            .await
            .is_err());
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn pinned_version_survives_a_republish() {
        let (store, root) = store().await;
        let policy = SkillScopes::default();
        let v1 = store.publish(request("evolving", None)).await.unwrap();
        let pinned = store
            .pin(&["evolving".into()], None, Reach::Scoped, &policy)
            .await
            .unwrap();
        let mut next = request("evolving", None);
        next.files[0] = file("SKILL.md", "# v2");
        store.publish(next).await.unwrap();
        let (name, version) = split_ref(&pinned[0]);
        let bundle = store.get(name, version).await.unwrap();
        assert_eq!(bundle.record.version, v1.version);
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn mount_plan_separates_base_and_scoped_and_sets_modes() {
        let (store, root) = store().await;
        store.publish(request("base-skill", None)).await.unwrap();
        let mut scoped = request("scoped-skill", Some("prod"));
        scoped.files[1].executable = true;
        store.publish(scoped).await.unwrap();

        let base = store.get("base-skill", None).await.unwrap();
        let plan = mount_plan(&base).unwrap();
        assert!(plan
            .iter()
            .any(|(p, _, m)| p == "/opt/zyvor/skills/base-skill/SKILL.md" && *m == 0o444));

        let scoped = store.get("scoped-skill", None).await.unwrap();
        let plan = mount_plan(&scoped).unwrap();
        assert!(plan
            .iter()
            .all(|(p, _, _)| p.starts_with("/opt/zyvor/skills-scoped/scoped-skill/")));
        assert!(plan
            .iter()
            .any(|(p, b, m)| p.ends_with("scripts/run.sh") && b == b"echo hi" && *m == 0o555));

        let index: serde_json::Value = serde_json::from_slice(&index_json(&[&base])).unwrap();
        assert_eq!(index["skills"][0]["name"], "base-skill");
        assert_eq!(index["skills"][0]["path"], "/opt/zyvor/skills/base-skill");
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn scope_policy_loads_from_a_file_and_defaults_closed() {
        let path = std::env::temp_dir().join(format!("zyvor-scopes-{}.json", Uuid::new_v4()));
        fs::write(&path, r#"{"scopes": {"prod": ["prod"]}}"#)
            .await
            .unwrap();
        let policy = SkillScopes::load(Some(&path)).await.unwrap();
        assert!(policy.allows(Some("prod"), Some("prod")));
        assert!(!policy.allows(Some("prod"), Some("other")));
        fs::write(&path, "not json").await.unwrap();
        assert!(SkillScopes::load(Some(&path)).await.is_err());
        assert!(
            SkillScopes::load(Some(Path::new("/nonexistent/scopes.json")))
                .await
                .is_err()
        );
        assert!(!SkillScopes::load(None)
            .await
            .unwrap()
            .allows(Some("prod"), Some("prod")));
        let _ = fs::remove_file(path).await;
    }

    #[tokio::test]
    async fn a_reach_limit_on_a_scope_refuses_other_agents() {
        let (store, root) = store().await;
        store.publish(request("s", Some("prod"))).await.unwrap();
        store.publish(request("base-skill", None)).await.unwrap();
        let policy: SkillScopes = serde_json::from_str(
            r#"{"scopes": {"prod": ["prod"]}, "reach": {"prod": ["sealed", "scoped"]}}"#,
        )
        .unwrap();
        let refs = ["s".to_string(), "base-skill".to_string()];
        for reach in [Reach::Sealed, Reach::Scoped] {
            store
                .pin(&refs, Some("prod"), reach, &policy)
                .await
                .unwrap();
        }
        let error = store
            .pin(&refs, Some("prod"), Reach::Wide, &policy)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("wide reach"), "{error}");
        // A base skill is never limited by reach.
        assert!(policy.allows_reach(Reach::Wide, None));
        assert!(serde_json::from_str::<SkillScopes>(r#"{"reach": {"prod": ["huge"]}}"#).is_err());
        let _ = fs::remove_dir_all(root).await;
    }

    #[tokio::test]
    async fn list_and_delete() {
        let (store, root) = store().await;
        store.publish(request("b", None)).await.unwrap();
        store.publish(request("a", None)).await.unwrap();
        let names: Vec<_> = store
            .list()
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, ["a", "b"]);
        assert!(store.delete("a").await.unwrap());
        assert!(!store.delete("a").await.unwrap());
        assert!(store.get("a", None).await.is_err());
        let _ = fs::remove_dir_all(root).await;
    }
}
