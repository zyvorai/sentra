// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Skill libraries and skill sets.
//!
//! **Import.** `POST /v1/skill-libraries/import {repo, commit, path?, prefix?, scope?, confirm?}` publishes every
//! skill in a public GitHub repository at one commit (the full 40-character hash, as for templates, and behind the same
//! `ZYVOR_AGENT_TEMPLATE_FETCH=1` switch). A skill is any folder holding a `SKILL.md`; its name is the folder's name
//! with `prefix` in front, and its files (with the executable bit the archive records) become the skill's files. A
//! `SKILL.sig` in a skill's folder is the author's signature, not one of the files: with trusted signers configured,
//! every skill needs one that verifies, so a `prefix` or `scope` the author did not sign for is refused.
//! Skills can carry scripts that run in a sandbox, so nothing is stored on the first call: the answer is a preview
//! (each skill, the version it would get, which files are executable) and a `digest`, and the import repeats that
//! digest as `confirm`. Publishing a skill makes it the current version of its name, which changes what every agent
//! that lists the bare name gets at its next deploy, so an import never replaces a skill of the same name that has
//! different content: that is a `conflict`, and the whole import is refused. A `prefix` avoids it.
//!
//! **Sets.** A skill set is a named list of skills (`PUT /v1/skill-sets/{name}`). An agent that names sets in its
//! manifest's `skill_sets` gets their skills added to its own `skills` at deploy and pinned there like any other, so
//! a deployed agent never changes underneath anyone. When a skill in a set later gets a new version, nothing moves by
//! itself: `GET /v1/skill-sets/{name}/drift` lists the agents that are behind it, and bringing one up to date is a
//! deploy.

use crate::{
    app::{ApiError, ApiResult},
    audit::AuditPhase,
    skills::{split_ref, PublishSkillRequest, SkillFile, SkillSet, SkillSignature, SkillStore},
    templates::{self, Files},
    AppState,
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub const MAX_SETS_PER_AGENT: usize = 8;
const MAX_SKILLS_PER_LIBRARY: usize = 64;
/// `{"public_key": …, "signature": …}` in a skill's folder, as `sentractl skill sign` writes it.
pub const SIGNATURE_FILE: &str = "SKILL.sig";

/// The agent's own `skills` plus the skills of its `skill_sets`, without repeating a name: an entry the agent lists
/// itself wins over the same skill from a set.
pub async fn expand_sets(
    store: &SkillStore,
    sets: &[String],
    explicit: &[String],
) -> Result<Vec<String>, String> {
    if sets.is_empty() {
        return Ok(explicit.to_vec());
    }
    if sets.len() > MAX_SETS_PER_AGENT {
        return Err(format!(
            "an agent may use at most {MAX_SETS_PER_AGENT} skill sets"
        ));
    }
    let mut names: BTreeSet<String> = explicit
        .iter()
        .map(|r| split_ref(r).0.to_string())
        .collect();
    let mut out = explicit.to_vec();
    for set in sets {
        let found = store
            .get_set(set)
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("skill set '{set}' does not exist"))?;
        for reference in found.skills {
            if names.insert(split_ref(&reference).0.to_string()) {
                out.push(reference);
            }
        }
    }
    Ok(out)
}

/// What a `SKILL.md` says about itself in its `---` front matter, if anything.
fn description_of(skill_md: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(skill_md).ok()?;
    let rest = text.strip_prefix("---")?;
    let block = rest.split("\n---").next()?;
    block.lines().find_map(|l| {
        let v = l
            .trim()
            .strip_prefix("description:")?
            .trim()
            .trim_matches(['"', '\'']);
        (!v.is_empty()).then(|| v.chars().take(500).collect())
    })
}

/// Every folder holding a `SKILL.md`, as one skill. `repo` names a skill that sits at the top of the folder.
pub fn discover(
    files: &Files,
    executable: &BTreeSet<String>,
    repo: &str,
    prefix: &str,
    scope: Option<&str>,
) -> Result<Vec<PublishSkillRequest>, String> {
    let roots: Vec<String> = files
        .keys()
        .filter_map(|p| p.strip_suffix("SKILL.md"))
        .filter(|d| d.is_empty() || d.ends_with('/'))
        .map(str::to_string)
        .collect();
    if roots.is_empty() {
        return Err("no SKILL.md was found at that path".into());
    }
    if roots.len() > MAX_SKILLS_PER_LIBRARY {
        return Err(format!(
            "a library has at most {MAX_SKILLS_PER_LIBRARY} skills"
        ));
    }
    let mut out = Vec::new();
    let mut names = BTreeSet::new();
    for root in &roots {
        let dir_name = root
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|n| !n.is_empty())
            .unwrap_or(repo);
        let name = format!("{prefix}{dir_name}");
        if !names.insert(name.clone()) {
            return Err(format!("two folders would both be the skill {name:?}"));
        }
        // An author's signature travels beside the files it covers and is not one of them.
        let signature_path = format!("{root}{SIGNATURE_FILE}");
        let signature = files
            .get(&signature_path)
            .map(|raw| {
                serde_json::from_slice::<SkillSignature>(raw).map_err(|_| {
                    format!("{signature_path} is not a signature (public_key and signature)")
                })
            })
            .transpose()?;
        let own: Vec<SkillFile> = files
            .iter()
            .filter(|(p, _)| p.starts_with(root.as_str()) && **p != signature_path)
            // A folder inside this one that is itself a skill belongs to that skill.
            .filter(|(p, _)| {
                !roots
                    .iter()
                    .any(|o| o.len() > root.len() && p.starts_with(o.as_str()))
            })
            .map(|(p, data)| SkillFile {
                path: p[root.len()..].to_string(),
                content_base64: base64::engine::general_purpose::STANDARD.encode(data),
                executable: executable.contains(p),
            })
            .collect();
        let description = files
            .get(&format!("{root}SKILL.md"))
            .and_then(|b| description_of(b));
        out.push(PublishSkillRequest {
            name,
            description,
            scope: scope.map(str::to_string),
            files: own,
            signature,
        });
    }
    Ok(out)
}

#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    pub repo: String,
    pub commit: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub confirm: Option<String>,
}

/// `POST /v1/skill-libraries/import`.
pub(crate) async fn import_library(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportRequest>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let Some(base) = state.config.template_fetch.clone() else {
        return Err(ApiError::not_found(
            "importing from a repository is not enabled (ZYVOR_AGENT_TEMPLATE_FETCH=1)",
        ));
    };
    let r = templates::parse_ref(&req.repo, &req.commit, req.path.as_deref())
        .map_err(ApiError::bad_request)?;
    let prefix = req.prefix.clone().unwrap_or_default();
    let archive = templates::download(&base, &r).await?;
    let (files, executable) =
        templates::unpack_modes(&archive, &r).map_err(ApiError::bad_request)?;
    let requests = discover(&files, &executable, &r.repo, &prefix, req.scope.as_deref())
        .map_err(ApiError::bad_request)?;

    let skills = &state.store.skills;
    let (mut rows, mut conflicts, mut hasher) = (Vec::new(), 0usize, Sha256::new());
    let mut refused: Vec<String> = Vec::new();
    for s in &requests {
        let (digest, version) = skills
            .prepare(s)
            .map_err(|e| ApiError::bad_request(format!("skill {}: {e}", s.name)))?;
        let current = skills.current_version(&s.name).await;
        let status = match current.as_deref() {
            None => "new",
            Some(c) if c == version => "unchanged",
            Some(_) => {
                conflicts += 1;
                "conflict"
            }
        };
        hasher.update(digest.as_bytes());
        let signature = match (skills.trust().required(), &s.signature) {
            (false, None) => "none",
            (false, Some(_)) => "unchecked",
            (true, _) => match skills.check_signature(s) {
                Ok(()) => "verified",
                Err(e) => {
                    refused.push(format!("{}: {e}", s.name));
                    "refused"
                }
            },
        };
        rows.push(json!({
            "signature": signature,
            "name": s.name, "version": version, "status": status, "description": s.description,
            "files": s.files.len(), "executable": s.files.iter().filter(|f| f.executable).map(|f| &f.path).collect::<Vec<_>>(),
            "current": current,
        }));
    }
    let digest = hex::encode(hasher.finalize());
    let preview = json!({
        "repo": format!("{}/{}", r.owner, r.repo), "commit": r.commit, "path": r.path, "prefix": prefix,
        "scope": req.scope, "digest": digest, "skills": rows, "conflicts": conflicts,
    });
    let Some(confirm) = req.confirm.as_deref() else {
        return Ok((
            StatusCode::OK,
            Json(json!({"preview": true, "library": preview})),
        ));
    };
    if conflicts > 0 {
        return Err(ApiError::conflict(format!(
            "{conflicts} skill(s) already exist with different content; import with a prefix so nothing is replaced"
        )));
    }
    if confirm != digest {
        return Err(ApiError::conflict(format!(
            "confirm does not match this library's digest {digest}; read the preview and confirm that one"
        )));
    }
    // Checked for every skill before the first is stored, so a refused import stores nothing.
    if !refused.is_empty() {
        return Err(ApiError::bad_request(format!(
            "this runtime only accepts signed skills, so nothing was imported: {}",
            refused.join("; ")
        )));
    }
    for s in requests {
        skills.publish(s).await.map_err(ApiError::bad_request)?;
    }
    let id = hex::encode(Sha256::digest(format!(
        "{}/{}@{}:{}:{prefix}",
        r.owner, r.repo, r.commit, r.path
    )))[..12]
        .to_string();
    let record = json!({
        "id": id, "repo": format!("{}/{}", r.owner, r.repo), "commit": r.commit, "path": r.path, "prefix": prefix,
        "scope": req.scope, "digest": digest, "imported_at": chrono::Utc::now().to_rfc3339(),
        "skills": preview["skills"].as_array().map(|a| a.iter().map(|s| json!({"name": s["name"], "version": s["version"]})).collect::<Vec<_>>()),
    });
    skills
        .put_library(&id, &record)
        .await
        .map_err(ApiError::internal)?;
    let _ = state
        .store
        .audit
        .append(
            None,
            AuditPhase::Performed,
            "skill.library.imported",
            Some(record["repo"].as_str().unwrap_or_default().to_string()),
            json!({"commit": r.commit, "digest": digest, "skills": record["skills"]}),
        )
        .await;
    Ok((
        StatusCode::CREATED,
        Json(json!({"library": preview, "record": record})),
    ))
}

/// `GET /v1/skill-libraries`: what was imported, newest first.
pub(crate) async fn list_libraries(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let items = state
        .store
        .skills
        .list_libraries()
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({"items": items})))
}

#[derive(Debug, Deserialize)]
pub struct PutSet {
    #[serde(default)]
    pub description: Option<String>,
    pub skills: Vec<String>,
}

pub(crate) async fn list_sets(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let items = state
        .store
        .skills
        .list_sets()
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({"items": items})))
}

pub(crate) async fn put_set(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Json(req): Json<PutSet>,
) -> ApiResult<Json<SkillSet>> {
    state
        .store
        .skills
        .put_set(&name, req.description, req.skills)
        .await
        .map(Json)
        .map_err(ApiError::bad_request)
}

pub(crate) async fn get_set(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<SkillSet>> {
    state
        .store
        .skills
        .get_set(&name)
        .await
        .map_err(ApiError::bad_request)?
        .map(Json)
        .ok_or_else(|| ApiError::not_found("skill set not found"))
}

pub(crate) async fn delete_set(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<StatusCode> {
    match state
        .store
        .skills
        .delete_set(&name)
        .await
        .map_err(ApiError::bad_request)?
    {
        true => Ok(StatusCode::NO_CONTENT),
        false => Err(ApiError::not_found("skill set not found")),
    }
}

/// `GET /v1/skill-sets/{name}/drift`: the agents that name this set and run a skill that is not what the set now gives.
pub(crate) async fn drift(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> ApiResult<Json<Value>> {
    let set = state
        .store
        .skills
        .get_set(&name)
        .await
        .map_err(ApiError::bad_request)?
        .ok_or_else(|| ApiError::not_found("skill set not found"))?;
    let mut latest: BTreeMap<String, Option<String>> = BTreeMap::new();
    for reference in &set.skills {
        let (skill, version) = split_ref(reference);
        let v = match version {
            Some(v) => Some(v.to_string()),
            None => state.store.skills.current_version(skill).await,
        };
        latest.insert(skill.to_string(), v);
    }
    let (mut behind, mut up_to_date) = (Vec::new(), 0usize);
    for agent in state.store.list_agents().await {
        if !agent.manifest.skill_sets.iter().any(|s| s == &name) {
            continue;
        }
        let pinned: BTreeMap<&str, &str> = agent
            .manifest
            .skills
            .iter()
            .map(|r| split_ref(r))
            .filter_map(|(n, v)| Some((n, v?)))
            .collect();
        let (mut stale, mut missing) = (Vec::new(), Vec::new());
        for (skill, want) in &latest {
            match (pinned.get(skill.as_str()), want) {
                (None, _) => missing.push(skill.clone()),
                (Some(have), Some(want)) if have != want => {
                    stale.push(json!({"skill": skill, "pinned": have, "latest": want}))
                }
                _ => {}
            }
        }
        if stale.is_empty() && missing.is_empty() {
            up_to_date += 1;
        } else {
            behind.push(json!({"agent": agent.name, "version": agent.version, "behind": stale, "missing": missing}));
        }
    }
    Ok(Json(
        json!({"set": name, "agents_behind": behind, "up_to_date": up_to_date}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn files(list: &[(&str, &str)]) -> Files {
        list.iter()
            .map(|(p, b)| (p.to_string(), b.as_bytes().to_vec()))
            .collect()
    }

    #[test]
    fn every_folder_with_a_skill_md_is_one_skill_and_nested_skills_stay_apart() {
        let f = files(&[
            (
                "review/SKILL.md",
                "---\nname: review\ndescription: \"Review a diff\"\n---\nbody",
            ),
            ("review/scripts/run.sh", "echo"),
            ("deep/inner/SKILL.md", "x"),
            ("deep/inner/ref.md", "y"),
            ("README.md", "not a skill"),
        ]);
        let exec: BTreeSet<String> = ["review/scripts/run.sh".to_string()].into();
        let skills = discover(&f, &exec, "repo", "lib-", Some("prod")).unwrap();
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["lib-inner", "lib-review"], "{names:?}");
        let review = skills.iter().find(|s| s.name == "lib-review").unwrap();
        assert_eq!(review.description.as_deref(), Some("Review a diff"));
        assert_eq!(review.scope.as_deref(), Some("prod"));
        let paths: Vec<&str> = review.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["SKILL.md", "scripts/run.sh"]);
        assert!(
            review
                .files
                .iter()
                .find(|f| f.path == "scripts/run.sh")
                .unwrap()
                .executable
        );
        assert!(
            !review
                .files
                .iter()
                .find(|f| f.path == "SKILL.md")
                .unwrap()
                .executable
        );
        // A SKILL.md at the top of the folder is one skill named after the repo.
        let single = discover(
            &files(&[("SKILL.md", "x")]),
            &BTreeSet::new(),
            "tools",
            "",
            None,
        )
        .unwrap();
        assert_eq!(single[0].name, "tools");
        assert!(
            discover(&files(&[("a.md", "x")]), &BTreeSet::new(), "r", "", None)
                .unwrap_err()
                .contains("no SKILL.md")
        );
        let dup = files(&[("a/x/SKILL.md", "1"), ("b/x/SKILL.md", "2")]);
        assert!(discover(&dup, &BTreeSet::new(), "r", "", None)
            .unwrap_err()
            .contains("both be"));
    }

    async fn store() -> (tempfile::TempDir, SkillStore) {
        let dir = tempfile::tempdir().unwrap();
        let s = SkillStore::open(dir.path()).await.unwrap();
        (dir, s)
    }

    fn skill(name: &str, body: &str) -> PublishSkillRequest {
        PublishSkillRequest {
            name: name.into(),
            description: None,
            scope: None,
            signature: None,
            files: vec![SkillFile {
                path: "SKILL.md".into(),
                content_base64: base64::engine::general_purpose::STANDARD.encode(body),
                executable: false,
            }],
        }
    }

    #[tokio::test]
    async fn a_set_is_checked_stored_and_expanded_with_the_agents_own_entry_winning() {
        let (_d, s) = store().await;
        let a = s.publish(skill("a", "one")).await.unwrap();
        s.publish(skill("b", "two")).await.unwrap();
        assert!(s.put_set("bad name", None, vec!["a".into()]).await.is_err());
        assert!(s.put_set("x", None, vec![]).await.is_err());
        assert!(
            s.put_set("x", None, vec!["ghost".into()]).await.is_err(),
            "a skill that does not exist"
        );
        assert!(
            s.put_set("x", None, vec!["a".into(), "a@zzz".into()])
                .await
                .is_err(),
            "listed twice"
        );
        s.put_set("core", Some("basics".into()), vec!["a".into(), "b".into()])
            .await
            .unwrap();
        assert_eq!(s.list_sets().await.unwrap().len(), 1);
        assert!(
            s.list()
                .await
                .unwrap()
                .iter()
                .all(|r| r.name == "a" || r.name == "b"),
            "the sets folder is not a skill"
        );

        let merged = expand_sets(&s, &["core".into()], &[format!("a@{}", a.version)])
            .await
            .unwrap();
        assert_eq!(
            merged,
            [format!("a@{}", a.version), "b".to_string()],
            "the agent's own a wins; b comes from the set"
        );
        assert_eq!(expand_sets(&s, &[], &["a".into()]).await.unwrap(), ["a"]);
        assert!(expand_sets(&s, &["nope".into()], &[])
            .await
            .unwrap_err()
            .contains("does not exist"));
        let nine: Vec<String> = (0..9).map(|i| format!("s{i}")).collect();
        assert!(expand_sets(&s, &nine, &[])
            .await
            .unwrap_err()
            .contains("at most"));
        assert!(s.delete_set("core").await.unwrap());
        assert!(!s.delete_set("core").await.unwrap());
    }

    fn zip_of(entries: &[(&str, &str, u32)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, body, mode) in entries {
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored)
                .unix_permissions(*mode);
            w.start_file(format!("lib-{SHA}/{name}"), opts).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    async fn serve(archive: Vec<u8>) -> String {
        use axum::response::IntoResponse;
        let app = axum::Router::new().route(
            "/acme/lib/zip/{sha}",
            axum::routing::get(move |Path(sha): Path<String>| {
                let body = archive.clone();
                async move {
                    if sha == SHA {
                        (StatusCode::OK, body).into_response()
                    } else {
                        StatusCode::NOT_FOUND.into_response()
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    async fn run(state: &Arc<AppState>, v: Value) -> ApiResult<(StatusCode, Json<Value>)> {
        import_library(
            State(state.clone()),
            Json(serde_json::from_value(v).unwrap()),
        )
        .await
    }

    #[tokio::test]
    async fn an_import_previews_confirms_by_digest_and_never_replaces_a_different_skill() {
        let base = serve(zip_of(&[
            (
                "skills/review/SKILL.md",
                "---\ndescription: Review\n---\n",
                0o644,
            ),
            ("skills/review/run.sh", "echo hi", 0o755),
            ("skills/triage/SKILL.md", "Triage", 0o644),
        ]))
        .await;
        let mut state = crate::goals::tests::test_state().await;
        let req = |extra: Value| {
            let mut v = json!({"repo": "acme/lib", "commit": SHA, "path": "skills"});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        assert_eq!(
            run(&state, req(json!({}))).await.unwrap_err().status(),
            StatusCode::NOT_FOUND,
            "off by default"
        );
        Arc::get_mut(&mut state).unwrap().config.template_fetch = Some(base);

        let (st, Json(p)) = run(&state, req(json!({}))).await.unwrap();
        assert_eq!(st, StatusCode::OK);
        assert_eq!(p["library"]["skills"].as_array().unwrap().len(), 2);
        let review = p["library"]["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "review")
            .unwrap();
        assert_eq!(review["executable"], json!(["run.sh"]));
        assert_eq!(review["status"], "new");
        assert!(
            state.store.skills.list().await.unwrap().is_empty(),
            "a preview stores nothing"
        );
        let digest = p["library"]["digest"].as_str().unwrap().to_string();

        assert_eq!(
            run(&state, req(json!({"confirm": "0".repeat(64)})))
                .await
                .unwrap_err()
                .status(),
            StatusCode::CONFLICT
        );
        assert!(state.store.skills.list().await.unwrap().is_empty());
        let (st, Json(done)) = run(&state, req(json!({"confirm": digest}))).await.unwrap();
        assert_eq!(st, StatusCode::CREATED);
        assert_eq!(done["record"]["skills"].as_array().unwrap().len(), 2);
        assert_eq!(state.store.skills.list().await.unwrap().len(), 2);
        let listed = list_libraries(State(state.clone())).await.unwrap();
        assert_eq!(listed.0["items"][0]["commit"], SHA);

        // Same import again: nothing is new, nothing conflicts.
        let (_, Json(again)) = run(&state, req(json!({}))).await.unwrap();
        assert!(again["library"]["skills"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["status"] == "unchanged"));

        // A different skill already holds the name `triage`: the whole import is refused, even with the right digest.
        state
            .store
            .skills
            .publish(skill("other-triage", "mine"))
            .await
            .unwrap();
        state
            .store
            .skills
            .publish(skill("x-triage", "in-house"))
            .await
            .unwrap();
        let (_, Json(pre)) = run(&state, req(json!({"prefix": "x-"}))).await.unwrap();
        assert_eq!(pre["library"]["conflicts"], 1);
        let d = pre["library"]["digest"].as_str().unwrap().to_string();
        assert_eq!(
            run(&state, req(json!({"prefix": "x-", "confirm": d})))
                .await
                .unwrap_err()
                .status(),
            StatusCode::CONFLICT
        );
        assert!(
            state.store.skills.get("x-review", None).await.is_err(),
            "nothing from a refused import was stored"
        );
        // Not a commit, not a library.
        assert_eq!(
            run(&state, req(json!({"commit": "main"})))
                .await
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            run(&state, req(json!({"path": "nothing"})))
                .await
                .unwrap_err()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn a_signed_library_imports_and_one_unsigned_skill_refuses_all_of_it() {
        use ed25519_dalek::{Signer, SigningKey};
        let key = SigningKey::from_bytes(&[7; 32]);
        let public = hex::encode(key.verifying_key().to_bytes());
        // What an author signs: the name, the files and the front-matter description, never SKILL.sig itself.
        let body = "---\ndescription: Review\n---\n";
        let (_d, scratch) = store().await;
        let mut signed = skill("review", body);
        signed.description = Some("Review".into());
        let (digest, version) = scratch.prepare(&signed).unwrap();
        let payload = crate::skills::signing_payload(&digest, Some("Review"));
        let sig =
            json!({"public_key": public, "signature": hex::encode(key.sign(&payload).to_bytes())})
                .to_string();

        let both = serve(zip_of(&[
            ("skills/review/SKILL.md", body, 0o644),
            ("skills/review/SKILL.sig", &sig, 0o644),
            ("skills/triage/SKILL.md", "Triage", 0o644),
        ]))
        .await;
        let one = serve(zip_of(&[
            ("skills/review/SKILL.md", body, 0o644),
            ("skills/review/SKILL.sig", &sig, 0o644),
        ]))
        .await;
        let mut state = crate::goals::tests::test_state().await;
        {
            let state = Arc::get_mut(&mut state).unwrap();
            state.config.template_fetch = Some(both);
            Arc::get_mut(&mut state.store)
                .unwrap()
                .skills
                .set_trust(crate::skills::SkillTrust::parse(&public).unwrap());
        }
        let req = |extra: Value| {
            let mut v = json!({"repo": "acme/lib", "commit": SHA, "path": "skills"});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            v
        };
        let (_, Json(p)) = run(&state, req(json!({}))).await.unwrap();
        let rows = p["library"]["skills"].as_array().unwrap();
        assert_eq!(rows[0]["signature"], "verified");
        assert_eq!(
            rows[0]["version"], version,
            "SKILL.sig is not part of the content"
        );
        assert_eq!(rows[1]["signature"], "refused");
        let digest = p["library"]["digest"].clone();
        let error = run(&state, req(json!({"confirm": digest})))
            .await
            .unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert!(error.message().contains("triage"), "{}", error.message());
        assert!(state.store.skills.list().await.unwrap().is_empty());

        Arc::get_mut(&mut state).unwrap().config.template_fetch = Some(one);
        // A prefix changes the name the author signed.
        let (_, Json(p)) = run(&state, req(json!({"prefix": "x-"}))).await.unwrap();
        assert_eq!(p["library"]["skills"][0]["signature"], "refused");
        let (_, Json(p)) = run(&state, req(json!({}))).await.unwrap();
        let digest = p["library"]["digest"].clone();
        let (status, _) = run(&state, req(json!({"confirm": digest}))).await.unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let stored = state
            .store
            .skills
            .load_trusted("review", None)
            .await
            .unwrap();
        assert_eq!(stored.files.len(), 1);
        assert!(discover(
            &files(&[("a/SKILL.md", "x"), ("a/SKILL.sig", "junk")]),
            &BTreeSet::new(),
            "r",
            "",
            None
        )
        .unwrap_err()
        .contains("is not a signature"));
    }

    #[tokio::test]
    async fn drift_names_the_agents_pinned_behind_a_set() {
        let state = crate::goals::tests::test_state().await;
        let skills = &state.store.skills;
        let v1 = skills.publish(skill("a", "one")).await.unwrap();
        skills.publish(skill("b", "two")).await.unwrap();
        skills
            .put_set("core", None, vec!["a".into(), "b".into()])
            .await
            .unwrap();
        for (name, extra) in [("fresh", json!({})), ("old", json!({}))] {
            let mut m = json!({"template": "t", "skill_sets": ["core"]});
            m.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let mut req = crate::model::DeployAgentRequest {
                name: name.into(),
                bundle_base64: base64::engine::general_purpose::STANDARD.encode("x"),
                manifest: serde_json::from_value(m).unwrap(),
            };
            crate::app::validate_deploy(&state, &mut req).await.unwrap();
            assert_eq!(
                req.manifest.skills.len(),
                2,
                "the set's skills are pinned at deploy"
            );
            assert!(req.manifest.skills.iter().all(|r| r.contains('@')));
            crate::app::commit_deploy(&state, req).await.unwrap();
        }
        let Json(none) = drift(State(state.clone()), Path("core".into()))
            .await
            .unwrap();
        assert_eq!(none["up_to_date"], 2);
        // A new version of a: both agents are now behind on it; b is unchanged.
        let v2 = skills.publish(skill("a", "one, better")).await.unwrap();
        let Json(d) = drift(State(state.clone()), Path("core".into()))
            .await
            .unwrap();
        assert_eq!(d["up_to_date"], 0);
        let first = &d["agents_behind"][0];
        assert_eq!(first["behind"][0]["skill"], "a");
        assert_eq!(first["behind"][0]["pinned"], v1.version);
        assert_eq!(first["behind"][0]["latest"], v2.version);
        assert_eq!(first["behind"].as_array().unwrap().len(), 1);
        assert_eq!(
            drift(State(state.clone()), Path("nope".into()))
                .await
                .unwrap_err()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
}
