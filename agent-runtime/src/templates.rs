// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Create an agent from a template in a public GitHub repository, pinned to one commit.
//!
//! Off unless `ZYVOR_AGENT_TEMPLATE_FETCH=1`. `POST /v1/templates/deploy` takes `{name, repo: "owner/repo",
//! commit: <40 hex>, path?, overrides?, confirm?}`. The commit must be the full 40-character hash: a branch, a tag
//! or a short hash is refused, so the code that runs is the code that was reviewed. The runtime downloads that one
//! commit's zip archive from the one fixed host (no redirects, no credentials, so only a public repository works),
//! checks the archive's top folder really is `repo-<commit>`, and reads `sentra-agent.json` from `path` (the repo
//! root by default):
//!
//! ```json
//! { "manifest": { "template": "node22-agent", "runtime": "claude" }, "bundle": "CLAUDE.md",
//!   "files": ["skills/review.md"] }
//! ```
//!
//! `bundle` is the instruction file (or the JavaScript bundle of a node agent). `files` are extra text files for a
//! coding-agent runtime to find in its workspace; they are packed into the bundle the harness already reads.
//!
//! A template is somebody else's manifest, and a manifest can ask for credentials and for hosts to reach. So
//! nothing is stored on the first call: without `confirm` the answer is a preview (what the manifest grants, the
//! files, and a `digest` of the manifest and bundle together). The deploy has to repeat that digest as `confirm`.
//! If the repo, commit or overrides changed the digest, it does not match and nothing is stored. `overrides` may
//! set only `owner`, `department`, `role`, `reports_to` and `may_call`. Admin only. The usual deploy checks still run.

use crate::{
    app::{header_str, ApiError, ApiResult},
    audit::AuditPhase,
    model::{AgentManifest, DeployAgentRequest},
    AppState,
};
use axum::{extract::State, http::HeaderMap, http::StatusCode, Json};
use base64::Engine;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, sync::Arc, time::Duration};

pub const FILE: &str = "sentra-agent.json";
const MAX_ARCHIVE: usize = 20 * 1024 * 1024;
const MAX_TOTAL: u64 = 8 * 1024 * 1024;
const MAX_FILE: u64 = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 3000;
const MAX_EXTRA_FILES: usize = 64;
const OVERRIDABLE: &[&str] = &["owner", "department", "role", "reports_to", "may_call"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TemplateRef {
    pub owner: String,
    pub repo: String,
    pub commit: String,
    pub path: String,
}

fn safe_path(p: &str) -> bool {
    p.len() <= 200
        && !p.starts_with('/')
        && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
        && p.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
}

pub fn parse_ref(repo: &str, commit: &str, path: Option<&str>) -> Result<TemplateRef, String> {
    let (owner, name) = repo.split_once('/').ok_or("repo must be \"owner/repo\"")?;
    let owner_ok = (1..=39).contains(&owner.len())
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-');
    let name_ok = (1..=100).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && name != "."
        && name != ".."
        && !name.contains('/');
    if !owner_ok || !name_ok {
        return Err(
            "repo must be \"owner/repo\" with a GitHub user or organization and repository name"
                .into(),
        );
    }
    if commit.len() != 40
        || !commit
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("commit must be the full 40-character lowercase commit hash; a branch, tag or short hash is not accepted".into());
    }
    let path = path.unwrap_or("").trim_matches('/').to_string();
    if !path.is_empty() && !safe_path(&path) {
        return Err("path must be a plain relative folder inside the repository".into());
    }
    Ok(TemplateRef {
        owner: owner.into(),
        repo: name.into(),
        commit: commit.into(),
        path,
    })
}

pub fn archive_url(base: &str, r: &TemplateRef) -> String {
    format!("{base}/{}/{}/zip/{}", r.owner, r.repo, r.commit)
}

/// The files of the template folder, by path relative to it.
pub type Files = BTreeMap<String, Vec<u8>>;

/// Read the archive: the top folder must be `repo-commit`, and only files under `path` are kept. Size and count are
/// capped by what the archive says and by what it actually yields.
pub fn unpack(archive: &[u8], r: &TemplateRef) -> Result<Files, String> {
    unpack_modes(archive, r).map(|(files, _)| files)
}

/// [`unpack`], and which of the files the archive marks executable.
pub fn unpack_modes(
    archive: &[u8],
    r: &TemplateRef,
) -> Result<(Files, std::collections::BTreeSet<String>), String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive))
        .map_err(|_| "the download is not a zip archive")?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!("the archive has more than {MAX_ENTRIES} entries"));
    }
    let root = format!("{}-{}", r.repo, r.commit);
    let prefix = if r.path.is_empty() {
        String::new()
    } else {
        format!("{}/", r.path)
    };
    let (mut files, mut total) = (Files::new(), 0u64);
    let mut executable = std::collections::BTreeSet::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|_| "the archive is damaged")?;
        // `enclosed_name` is None for an absolute path or one that climbs out with `..`.
        let Some(name) = entry.enclosed_name() else {
            return Err("the archive has an entry outside its folder".into());
        };
        let name = name.to_string_lossy().replace('\\', "/");
        let first = name.split('/').next().unwrap_or_default();
        if !first.eq_ignore_ascii_case(&root) {
            // A global header entry such as pax_global_header is not a file of the repo; anything else is a mismatch.
            if name.starts_with("pax_global_header") {
                continue;
            }
            return Err(format!(
                "the archive's folder is not {root}: this is not that commit"
            ));
        }
        if entry.is_dir() || entry.is_symlink() {
            continue;
        }
        let rel = name[first.len()..].trim_start_matches('/');
        let Some(rel) = rel.strip_prefix(prefix.as_str()) else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }
        if entry.size() > MAX_FILE {
            return Err(format!(
                "{rel} is larger than {} MiB",
                MAX_FILE / 1024 / 1024
            ));
        }
        let mut data = Vec::new();
        entry
            .by_ref()
            .take(MAX_FILE + 1)
            .read_to_end(&mut data)
            .map_err(|_| "the archive is damaged")?;
        if data.len() as u64 > MAX_FILE {
            return Err(format!(
                "{rel} is larger than {} MiB",
                MAX_FILE / 1024 / 1024
            ));
        }
        total += data.len() as u64;
        if total > MAX_TOTAL {
            return Err(format!(
                "the template is larger than {} MiB",
                MAX_TOTAL / 1024 / 1024
            ));
        }
        if entry.unix_mode().is_some_and(|m| m & 0o111 != 0) {
            executable.insert(rel.to_string());
        }
        files.insert(rel.to_string(), data);
    }
    if files.is_empty() {
        return Err("nothing was found at that path in the archive".into());
    }
    Ok((files, executable))
}

#[derive(Debug)]
pub struct Resolved {
    pub manifest: AgentManifest,
    pub bundle: Vec<u8>,
    pub file_names: Vec<String>,
    pub digest: String,
}

fn plain_file(name: &str) -> bool {
    safe_path(name) && name.len() <= 240
}

/// Turn the template's files into a manifest and a bundle, applying `overrides`, and digest them.
pub fn resolve(files: &Files, overrides: &Map<String, Value>) -> Result<Resolved, String> {
    let descriptor: Value = serde_json::from_slice(
        files
            .get(FILE)
            .ok_or(format!("{FILE} is not in the template"))?,
    )
    .map_err(|e| format!("{FILE} is not valid JSON: {e}"))?;
    let mut manifest = descriptor
        .get("manifest")
        .and_then(Value::as_object)
        .cloned()
        .ok_or(format!("{FILE} needs a \"manifest\" object"))?;
    for (k, v) in overrides {
        if !OVERRIDABLE.contains(&k.as_str()) {
            return Err(format!(
                "overrides may set only {}; {k:?} is not allowed",
                OVERRIDABLE.join(", ")
            ));
        }
        manifest.insert(k.clone(), v.clone());
    }
    let manifest: AgentManifest = serde_json::from_value(Value::Object(manifest))
        .map_err(|e| format!("the manifest is not valid: {e}"))?;
    let bundle_name = descriptor
        .get("bundle")
        .and_then(Value::as_str)
        .filter(|n| plain_file(n))
        .ok_or(format!("{FILE} needs a \"bundle\" file name"))?;
    let bundle = files.get(bundle_name).ok_or(format!(
        "the bundle file {bundle_name:?} is not in the template"
    ))?;
    let extra: Vec<String> = match descriptor.get("files") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|n| plain_file(n))
                    .map(str::to_string)
                    .ok_or("files must be plain relative file names")
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err("files must be a list of file names".into()),
    };
    if extra.len() > MAX_EXTRA_FILES {
        return Err(format!(
            "a template lists at most {MAX_EXTRA_FILES} extra files"
        ));
    }
    let bundle = if extra.is_empty() {
        bundle.clone()
    } else {
        if !manifest.runtime.is_harness() {
            return Err(
                "extra files are for a coding-agent runtime (claude, codex, gemini or opencode)"
                    .into(),
            );
        }
        let mut packed = Map::new();
        for name in &extra {
            let text = std::str::from_utf8(
                files
                    .get(name)
                    .ok_or(format!("{name:?} is listed but not in the template"))?,
            )
            .map_err(|_| format!("{name:?} is not UTF-8 text"))?;
            packed.insert(name.clone(), Value::String(text.to_string()));
        }
        let instructions =
            std::str::from_utf8(bundle).map_err(|_| "the bundle file is not UTF-8 text")?;
        serde_json::to_vec(&json!({"instructions": instructions, "files": packed}))
            .map_err(|e| e.to_string())?
    };
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(&manifest).map_err(|e| e.to_string())?);
    h.update([0]);
    h.update(&bundle);
    Ok(Resolved {
        manifest,
        bundle,
        file_names: extra,
        digest: hex::encode(h.finalize()),
    })
}

pub(crate) async fn download(base: &str, r: &TemplateRef) -> Result<Vec<u8>, ApiError> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .user_agent("sentra-agent-runtime")
        .build()
        .map_err(ApiError::internal)?;
    let mut resp =
        client.get(archive_url(base, r)).send().await.map_err(|e| {
            ApiError::bad_gateway(format!("could not reach the template host: {e}"))
        })?;
    if resp.status() != reqwest::StatusCode::OK {
        return Err(ApiError::bad_request(format!(
            "the template host answered {} for {}/{} at that commit: it must be a public repository and the commit must exist",
            resp.status().as_u16(), r.owner, r.repo
        )));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| ApiError::bad_gateway(format!("download failed: {e}")))?
    {
        out.extend_from_slice(&chunk);
        if out.len() > MAX_ARCHIVE {
            return Err(ApiError::bad_request(format!(
                "the archive is larger than {} MiB",
                MAX_ARCHIVE / 1024 / 1024
            )));
        }
    }
    Ok(out)
}

#[derive(Debug, Deserialize)]
pub struct TemplateRequest {
    pub name: String,
    pub repo: String,
    pub commit: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub overrides: Map<String, Value>,
    /// The `digest` of a preview. Absent: preview only.
    #[serde(default)]
    pub confirm: Option<String>,
}

fn grants(m: &AgentManifest) -> Value {
    json!({
        "runtime": m.runtime.as_str(),
        "credentials": m.credentials,
        "egress_allow_hosts": m.egress_allow_hosts,
        "identity_hosts": m.identity_hosts,
        "allow_private_networks": m.allow_private_networks,
        "may_call": m.may_call,
    })
}

/// `POST /v1/templates/deploy`.
pub(crate) async fn deploy_template(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Some(base) = state.config.template_fetch.clone() else {
        return Err(ApiError::not_found(
            "templates from a repository are not enabled (ZYVOR_AGENT_TEMPLATE_FETCH=1)",
        ));
    };
    let signature = header_str(&headers, "x-merion-manifest-signature");
    state
        .policy_trust
        .verify_deployment(&body, signature)
        .map_err(ApiError::forbidden)?;
    let req: TemplateRequest = serde_json::from_slice(&body).map_err(ApiError::bad_request)?;
    crate::store::validate_name(&req.name).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let r =
        parse_ref(&req.repo, &req.commit, req.path.as_deref()).map_err(ApiError::bad_request)?;
    let archive = download(&base, &r).await?;
    let files = unpack(&archive, &r).map_err(ApiError::bad_request)?;
    let resolved = resolve(&files, &req.overrides).map_err(ApiError::bad_request)?;
    let preview = json!({
        "repo": format!("{}/{}", r.owner, r.repo), "commit": r.commit, "path": r.path,
        "name": req.name, "digest": resolved.digest, "grants": grants(&resolved.manifest),
        "manifest": resolved.manifest, "bundle_bytes": resolved.bundle.len(), "files": resolved.file_names,
    });
    let Some(confirm) = req.confirm.as_deref() else {
        return Ok((
            StatusCode::OK,
            Json(json!({"preview": true, "template": preview})),
        ));
    };
    if confirm != resolved.digest {
        return Err(ApiError::conflict(format!(
            "confirm does not match this template's digest {}; read the preview and confirm that one",
            resolved.digest
        )));
    }
    let mut deploy = DeployAgentRequest {
        name: req.name.clone(),
        bundle_base64: base64::engine::general_purpose::STANDARD.encode(&resolved.bundle),
        manifest: resolved.manifest,
    };
    crate::org::validate_links(&deploy.name, &deploy.manifest).map_err(ApiError::bad_request)?;
    crate::app::validate_deploy(&state, &mut deploy).await?;
    let record = crate::app::commit_deploy(&state, deploy).await?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "template.deployed",
            Some(record.name.clone()),
            json!({"repo": format!("{}/{}", r.owner, r.repo), "commit": r.commit, "path": r.path,
                   "digest": resolved.digest, "version": record.version}),
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!({"template": preview, "agent": record})),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn zip_of(root: &str, entries: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, body) in entries {
            w.start_file(format!("{root}/{name}"), opts).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn template_zip(descriptor: &str) -> Vec<u8> {
        zip_of(
            &format!("tpl-{SHA}"),
            &[
                (FILE, descriptor),
                ("CLAUDE.md", "You triage tickets."),
                ("skills/review.md", "Be brief."),
                ("other/x.txt", "x"),
            ],
        )
    }

    fn r(path: &str) -> TemplateRef {
        parse_ref("acme/tpl", SHA, Some(path)).unwrap()
    }

    #[test]
    fn only_a_full_commit_hash_of_a_plain_repo_is_accepted() {
        assert!(parse_ref("acme/tpl", SHA, None).is_ok());
        for bad in [
            "main",
            "v1.0",
            "0123456",
            &SHA.to_uppercase(),
            &format!("{SHA}0"),
            "",
        ] {
            assert!(parse_ref("acme/tpl", bad, None).is_err(), "{bad}");
        }
        for bad in [
            "acme",
            "acme/",
            "/tpl",
            "a/b/c",
            "-a/tpl",
            "acme/..",
            "acme/t p",
            "ac me/tpl",
            "acme/tpl?x=1",
        ] {
            assert!(parse_ref(bad, SHA, None).is_err(), "{bad}");
        }
        for bad in ["../x", "a//b", "a/./b", "a b", "a?b"] {
            assert!(parse_ref("acme/tpl", SHA, Some(bad)).is_err(), "{bad}");
        }
        assert_eq!(
            parse_ref("acme/tpl", SHA, Some("/agents/triage/"))
                .unwrap()
                .path,
            "agents/triage"
        );
        assert_eq!(
            archive_url("https://codeload.github.com", &r("")),
            format!("https://codeload.github.com/acme/tpl/zip/{SHA}")
        );
    }

    #[test]
    fn the_archive_must_be_that_commit_and_only_the_path_is_kept() {
        let bytes = template_zip("{}");
        let all = unpack(&bytes, &r("")).unwrap();
        assert!(
            all.contains_key("CLAUDE.md")
                && all.contains_key("skills/review.md")
                && all.contains_key("other/x.txt")
        );
        let wrong = zip_of(
            "tpl-ffffffffffffffffffffffffffffffffffffffff",
            &[("a", "a")],
        );
        assert!(unpack(&wrong, &r(""))
            .unwrap_err()
            .contains("not that commit"));
        let sub = zip_of(
            &format!("tpl-{SHA}"),
            &[("agents/a/x.md", "x"), ("agents/b/y.md", "y")],
        );
        assert_eq!(
            unpack(&sub, &r("agents/a"))
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["x.md"]
        );
        assert!(unpack(&sub, &r("agents/none"))
            .unwrap_err()
            .contains("nothing"));
        assert!(unpack(b"not a zip", &r("")).is_err());
    }

    #[test]
    fn size_limits_hold() {
        let big = "x".repeat((MAX_FILE + 1) as usize);
        let z = zip_of(&format!("tpl-{SHA}"), &[("big.bin", &big)]);
        assert!(unpack(&z, &r("")).unwrap_err().contains("larger than"));
        let each = "x".repeat(MAX_FILE as usize);
        let many: Vec<(String, &str)> = (0..5).map(|i| (format!("f{i}"), each.as_str())).collect();
        let refs: Vec<(&str, &str)> = many.iter().map(|(n, b)| (n.as_str(), *b)).collect();
        assert!(unpack(&zip_of(&format!("tpl-{SHA}"), &refs), &r(""))
            .unwrap_err()
            .contains("template is larger"));
    }

    #[test]
    fn a_template_resolves_to_a_manifest_and_a_bundle_and_a_digest_that_follows_every_byte() {
        let d = r#"{"manifest": {"template": "t", "runtime": "claude", "credentials": ["anthropic"]}, "bundle": "CLAUDE.md", "files": ["skills/review.md"]}"#;
        let files = unpack(&template_zip(d), &r("")).unwrap();
        let a = resolve(&files, &Map::new()).unwrap();
        assert_eq!(a.manifest.credentials, ["anthropic"]);
        let packed: Value = serde_json::from_slice(&a.bundle).unwrap();
        assert_eq!(packed["instructions"], "You triage tickets.");
        assert_eq!(packed["files"]["skills/review.md"], "Be brief.");
        assert_eq!(a.digest, resolve(&files, &Map::new()).unwrap().digest);
        let mut changed = files.clone();
        changed.insert("CLAUDE.md".into(), b"You do something else.".to_vec());
        assert_ne!(resolve(&changed, &Map::new()).unwrap().digest, a.digest);
        let ov: Map<String, Value> =
            serde_json::from_value(json!({"owner": "ana", "may_call": []})).unwrap();
        let b = resolve(&files, &ov).unwrap();
        assert_eq!(b.manifest.owner.as_deref(), Some("ana"));
        assert_ne!(
            b.digest, a.digest,
            "an override is part of what is confirmed"
        );
        let grab: Map<String, Value> =
            serde_json::from_value(json!({"credentials": ["everything"]})).unwrap();
        assert!(resolve(&files, &grab).unwrap_err().contains("not allowed"));
    }

    #[test]
    fn a_template_that_is_malformed_is_refused_with_a_reason() {
        let case = |d: &str, files: &[(&str, &str)]| {
            let mut f = Files::new();
            f.insert(FILE.into(), d.as_bytes().to_vec());
            for (n, b) in files {
                f.insert((*n).into(), b.as_bytes().to_vec());
            }
            resolve(&f, &Map::new()).unwrap_err()
        };
        assert!(resolve(&Files::new(), &Map::new())
            .unwrap_err()
            .contains(FILE));
        assert!(case("nope", &[]).contains("not valid JSON"));
        assert!(case("{}", &[]).contains("\"manifest\""));
        assert!(case(r#"{"manifest": {"template": "t"}}"#, &[]).contains("\"bundle\""));
        assert!(
            case(r#"{"manifest": {"template": "t"}, "bundle": "../x"}"#, &[])
                .contains("\"bundle\"")
        );
        assert!(
            case(r#"{"manifest": {"template": "t"}, "bundle": "a.js"}"#, &[])
                .contains("not in the template")
        );
        assert!(case(
            r#"{"manifest": {"template": "t"}, "bundle": "a.js", "files": ["b"]}"#,
            &[("a.js", "1"), ("b", "2")]
        )
        .contains("coding-agent"));
        assert!(case(
            r#"{"manifest": {"template": "t", "runtime": "codex"}, "bundle": "a", "files": ["b"]}"#,
            &[("a", "1")]
        )
        .contains("not in the template"));
        assert!(case(
            r#"{"manifest": {"template": "t", "bogus": 1, "runtime": 5}, "bundle": "a"}"#,
            &[("a", "1")]
        )
        .contains("manifest is not valid"));
    }

    /// Serves one archive at the path GitHub would, on a loopback port.
    async fn serve(archive: Vec<u8>) -> String {
        let app = axum::Router::new().route(
            "/acme/tpl/zip/{sha}",
            axum::routing::get(
                move |axum::extract::Path(sha): axum::extract::Path<String>| {
                    let body = archive.clone();
                    async move {
                        if sha == SHA {
                            (StatusCode::OK, body).into_response()
                        } else {
                            StatusCode::NOT_FOUND.into_response()
                        }
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    use axum::response::IntoResponse;

    async fn call(state: &Arc<AppState>, body: Value) -> ApiResult<(StatusCode, Json<Value>)> {
        deploy_template(
            State(state.clone()),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await
    }

    #[tokio::test]
    async fn nothing_is_stored_until_the_preview_digest_is_confirmed() {
        let descriptor =
            r#"{"manifest": {"template": "t", "credentials": []}, "bundle": "CLAUDE.md"}"#;
        let base = serve(template_zip(descriptor)).await;
        let mut state = crate::goals::tests::test_state().await;
        let req = |extra: Value| {
            let mut v = json!({"name": "triage", "repo": "acme/tpl", "commit": SHA});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        // Off by default.
        assert_eq!(
            call(&state, req(json!({}))).await.unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
        Arc::get_mut(&mut state).unwrap().config.template_fetch = Some(base);

        let (status, Json(preview)) = call(&state, req(json!({}))).await.unwrap();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(preview["preview"], true);
        assert!(
            state.store.get_agent("triage").await.is_none(),
            "a preview stores nothing"
        );
        let digest = preview["template"]["digest"].as_str().unwrap().to_string();
        assert_eq!(preview["template"]["grants"]["credentials"], json!([]));

        let wrong = call(&state, req(json!({"confirm": "0".repeat(64)})))
            .await
            .unwrap_err();
        assert_eq!(wrong.status(), StatusCode::CONFLICT);
        assert!(state.store.get_agent("triage").await.is_none());
        // A different override changes the digest, so the old confirmation no longer fits.
        let stale = call(
            &state,
            req(json!({"confirm": digest, "overrides": {"owner": "ana"}})),
        )
        .await
        .unwrap_err();
        assert_eq!(stale.status(), StatusCode::CONFLICT);

        let (status, Json(done)) = call(&state, req(json!({"confirm": digest}))).await.unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(done["agent"]["name"], "triage");
        assert!(state.store.get_agent("triage").await.is_some());

        // Not that commit, and not a public repo / unknown commit.
        let other = "f".repeat(40);
        let missing = call(&state, req(json!({"commit": other})))
            .await
            .unwrap_err();
        assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
        assert!(
            missing.message().contains("public repository"),
            "{}",
            missing.message()
        );
        let branch = call(&state, req(json!({"commit": "main"})))
            .await
            .unwrap_err();
        assert_eq!(branch.status(), StatusCode::BAD_REQUEST);
    }
}
