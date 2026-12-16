// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A personal knowledge graph: notes that link to each other with `[[Title]]`.
//!
//! The graph is **derived from the notes**, never stored beside them, so it cannot disagree with them and deleting a note leaves nothing
//! of it behind (other notes' links to it become dangling targets, shown as stubs).
//!
//! - One file per user (`knowledge/<user>.json` in the state directory). A user token reaches only its own notes; the operator names a
//!   `user_id` and is journaled, as for memory.
//! - Titles are unique per user, ignoring case. `[[Title]]` and `[[Title|shown as]]` are links; a link to a title with no note is dangling.
//! - Nothing is extracted by a model and nothing is injected into an agent's prompt: the notes are what people wrote, with links and
//!   search on top. (An agent reaching them is a separate decision.)
//! - Bounded: 1000 notes per user, 20,000 characters per note, 10 tags, graph answers capped at 500 nodes.

use crate::{
    app::{ApiError, ApiResult},
    authz::Principal,
    memory::{subject, UserQuery},
    model::validate_user_id,
    store::atomic_write,
    AppState,
};
use anyhow::{Context, Result};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    Extension, Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::Arc,
};
use tokio::{fs, sync::Mutex};

pub const MAX_NOTES: usize = 1000;
pub const MAX_BODY: usize = 20_000;
pub const MAX_TITLE: usize = 120;
pub const MAX_TAGS: usize = 10;
pub const MAX_NODES: usize = 500;
pub const MAX_DEPTH: usize = 3;
const MAX_HITS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Note {
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    notes: Vec<Note>,
}

/// The lookup form of a title: trimmed, lower case.
pub fn key(title: &str) -> String {
    title.trim().to_lowercase()
}

pub fn validate_title(title: &str) -> Result<String, String> {
    let t = title.trim();
    if t.is_empty() || t.chars().count() > MAX_TITLE {
        return Err(format!("title must be 1 to {MAX_TITLE} characters"));
    }
    if t.chars()
        .any(|c| c.is_control() || matches!(c, '[' | ']' | '|'))
    {
        return Err("title may not contain control characters, '[', ']' or '|'".into());
    }
    Ok(t.to_string())
}

fn validate_tags(tags: &[String]) -> Result<Vec<String>, String> {
    if tags.len() > MAX_TAGS {
        return Err(format!("at most {MAX_TAGS} tags"));
    }
    let mut out: Vec<String> = Vec::new();
    for t in tags {
        let t = t.trim().to_lowercase();
        if t.is_empty()
            || t.len() > 40
            || !t
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err("a tag is 1 to 40 letters, digits, '-' or '_'".into());
        }
        if !out.contains(&t) {
            out.push(t);
        }
    }
    Ok(out)
}

/// The titles a body links to, in order, once each (by `key`), with any `|alias` dropped.
pub fn links_of(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(start) = rest.find("[[") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("]]") else { break };
        let inner = &after[..end];
        // A link does not span lines and does not contain another opening bracket pair.
        if !inner.contains('\n') && !inner.contains("[[") {
            let target = inner.split('|').next().unwrap_or("").trim();
            if !target.is_empty()
                && target.chars().count() <= MAX_TITLE
                && !out.iter().any(|t| key(t) == key(target))
            {
                out.push(target.to_string());
            }
            rest = &after[end + 2..];
        } else {
            rest = &rest[start + 2..];
        }
    }
    out
}

/// Directed edges `(from title, to key)` over all notes, to existing and dangling targets alike.
fn edges(notes: &[Note]) -> Vec<(String, String)> {
    let mut e = Vec::new();
    for n in notes {
        for t in links_of(&n.body) {
            if key(&t) != key(&n.title) {
                e.push((n.title.clone(), key(&t)));
            }
        }
    }
    e
}

/// Nodes and edges around `center` (or all of it), as `{nodes:[{title, exists}], edges:[{from, to}], truncated}`.
pub fn graph(notes: &[Note], center: Option<&str>, depth: usize) -> Value {
    let by_key: HashMap<String, &Note> = notes.iter().map(|n| (key(&n.title), n)).collect();
    let all = edges(notes);
    // Display title for a key: the note's own title, else the spelling a link used.
    let mut shown: HashMap<String, String> = by_key
        .iter()
        .map(|(k, n)| (k.clone(), n.title.clone()))
        .collect();
    for n in notes {
        for t in links_of(&n.body) {
            shown.entry(key(&t)).or_insert(t);
        }
    }
    let mut keep: Vec<String> = Vec::new();
    let mut truncated = false;
    match center.map(key) {
        Some(c) => {
            let mut seen: HashSet<String> = HashSet::from([c.clone()]);
            let mut queue = VecDeque::from([(c.clone(), 0usize)]);
            keep.push(c);
            while let Some((k, d)) = queue.pop_front() {
                if d >= depth.min(MAX_DEPTH) {
                    continue;
                }
                for (from, to) in &all {
                    let fk = key(from);
                    let next = if fk == k {
                        Some(to.clone())
                    } else if *to == k {
                        Some(fk)
                    } else {
                        None
                    };
                    if let Some(n) = next {
                        if seen.insert(n.clone()) {
                            if keep.len() >= MAX_NODES {
                                truncated = true;
                                continue;
                            }
                            keep.push(n.clone());
                            queue.push_back((n, d + 1));
                        }
                    }
                }
            }
        }
        None => {
            let mut titles: Vec<&str> = notes.iter().map(|n| n.title.as_str()).collect();
            titles.sort_by_key(|t| key(t));
            for t in titles {
                keep.push(key(t));
            }
            for (_, to) in &all {
                if !keep.contains(to) {
                    keep.push(to.clone());
                }
            }
            if keep.len() > MAX_NODES {
                keep.truncate(MAX_NODES);
                truncated = true;
            }
        }
    }
    let set: HashSet<&String> = keep.iter().collect();
    let nodes: Vec<Value> = keep
        .iter()
        .map(|k| json!({"title": shown.get(k).cloned().unwrap_or_else(|| k.clone()), "exists": by_key.contains_key(k)}))
        .collect();
    let mut seen_edges = HashSet::new();
    let edge_list: Vec<Value> = all
        .iter()
        .filter(|(f, t)| set.contains(&key(f)) && set.contains(t))
        .filter(|(f, t)| seen_edges.insert((key(f), t.clone())))
        .map(|(f, t)| json!({"from": f, "to": shown.get(t).cloned().unwrap_or_else(|| t.clone())}))
        .collect();
    let mut out = json!({"nodes": nodes, "edges": edge_list, "truncated": truncated});
    if center.is_none() {
        let linked: HashSet<String> = all.iter().flat_map(|(f, t)| [key(f), t.clone()]).collect();
        let mut orphans: Vec<&str> = notes
            .iter()
            .filter(|n| !linked.contains(&key(&n.title)))
            .map(|n| n.title.as_str())
            .collect();
        orphans.sort_by_key(|t| key(t));
        out["orphans"] = json!(orphans);
    }
    out
}

/// Notes whose title, body or tags contain `q` (case-insensitive), title matches first.
pub fn search(notes: &[Note], q: &str) -> Vec<Value> {
    let needle = q.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut hits: Vec<(u8, &Note)> = Vec::new();
    for n in notes {
        let rank = if n.title.to_lowercase().contains(&needle) {
            0
        } else if n.tags.iter().any(|t| t.contains(&needle)) {
            1
        } else if n.body.to_lowercase().contains(&needle) {
            2
        } else {
            continue;
        };
        hits.push((rank, n));
    }
    hits.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| key(&a.1.title).cmp(&key(&b.1.title)))
    });
    hits.into_iter()
        .take(MAX_HITS)
        .map(|(_, n)| {
            let at = n.body.to_lowercase().find(&needle).unwrap_or(0);
            let from = n
                .body
                .char_indices()
                .map(|(i, _)| i)
                .rev()
                .find(|i| *i <= at.saturating_sub(40))
                .unwrap_or(0);
            let snippet: String = n.body[from..].chars().take(120).collect();
            json!({"title": n.title, "tags": n.tags, "snippet": snippet})
        })
        .collect()
}

pub struct KnowledgeStore {
    root: PathBuf,
    write: Mutex<()>,
}

impl KnowledgeStore {
    pub async fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root).await?;
        Ok(Self {
            root,
            write: Mutex::new(()),
        })
    }

    fn path(&self, user: &str) -> Result<PathBuf> {
        validate_user_id(user).map_err(anyhow::Error::msg)?;
        Ok(self.root.join(format!("{user}.json")))
    }

    async fn load(&self, user: &str) -> Result<File> {
        match fs::read(self.path(user)?).await {
            Ok(raw) => serde_json::from_slice(&raw).context("knowledge file is not valid"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(File::default()),
            Err(e) => Err(e.into()),
        }
    }

    async fn save(&self, user: &str, f: &File) -> Result<()> {
        atomic_write(self.path(user)?, &serde_json::to_vec(f)?).await
    }

    pub async fn notes(&self, user: &str) -> Result<Vec<Note>> {
        let mut n = self.load(user).await?.notes;
        n.sort_by_key(|n| key(&n.title));
        Ok(n)
    }

    pub async fn get(&self, user: &str, title: &str) -> Result<Option<Note>> {
        Ok(self
            .load(user)
            .await?
            .notes
            .into_iter()
            .find(|n| key(&n.title) == key(title)))
    }

    /// Create or replace a note. The title's spelling is kept from the first time, so a link written with another case still resolves.
    pub async fn upsert(
        &self,
        user: &str,
        title: &str,
        body: &str,
        tags: &[String],
    ) -> Result<(Note, bool), String> {
        let title = validate_title(title)?;
        if body.chars().count() > MAX_BODY {
            return Err(format!("a note is at most {MAX_BODY} characters"));
        }
        if body
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
        {
            return Err("a note may not contain control characters".into());
        }
        let tags = validate_tags(tags)?;
        let _g = self.write.lock().await;
        let mut f = self.load(user).await.map_err(|e| e.to_string())?;
        let now = Utc::now();
        let (note, created) = match f.notes.iter_mut().find(|n| key(&n.title) == key(&title)) {
            Some(n) => {
                n.body = body.to_string();
                n.tags = tags;
                n.updated_at = now;
                (n.clone(), false)
            }
            None => {
                if f.notes.len() >= MAX_NOTES {
                    return Err(format!("at most {MAX_NOTES} notes"));
                }
                let n = Note {
                    title,
                    body: body.to_string(),
                    tags,
                    created_at: now,
                    updated_at: now,
                };
                f.notes.push(n.clone());
                (n, true)
            }
        };
        self.save(user, &f).await.map_err(|e| e.to_string())?;
        Ok((note, created))
    }

    pub async fn delete(&self, user: &str, title: &str) -> Result<bool> {
        let _g = self.write.lock().await;
        let mut f = self.load(user).await?;
        let before = f.notes.len();
        f.notes.retain(|n| key(&n.title) != key(title));
        let removed = f.notes.len() != before;
        if removed {
            self.save(user, &f).await?;
        }
        Ok(removed)
    }
}

#[derive(Debug, Deserialize)]
pub struct KnowledgeQuery {
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub depth: Option<usize>,
}

impl KnowledgeQuery {
    fn who(&self) -> UserQuery {
        UserQuery {
            user_id: self.user_id.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct NoteIn {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn summary(n: &Note, notes: &[Note]) -> Value {
    let out = links_of(&n.body).len();
    let me = key(&n.title);
    let inn = edges(notes)
        .iter()
        .filter(|(f, t)| *t == me && key(f) != me)
        .count();
    json!({"title": n.title, "tags": n.tags, "updated_at": n.updated_at, "links_out": out, "links_in": inn})
}

/// `GET /v1/knowledge/notes`.
pub(crate) async fn list_notes(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
) -> ApiResult<Json<Value>> {
    let user = subject(&state, &p, &q.who(), "knowledge:list").await?;
    let notes = state
        .store
        .knowledge
        .notes(&user)
        .await
        .map_err(ApiError::internal)?;
    let items: Vec<Value> = notes.iter().map(|n| summary(n, &notes)).collect();
    Ok(Json(json!({ "items": items })))
}

/// `GET /v1/knowledge/note?title=`: the note, what it links to (and whether each target exists) and what links to it.
pub(crate) async fn get_note(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
) -> ApiResult<Json<Value>> {
    let title = q
        .title
        .clone()
        .ok_or_else(|| ApiError::bad_request("title is required"))?;
    let user = subject(&state, &p, &q.who(), "knowledge:read").await?;
    let notes = state
        .store
        .knowledge
        .notes(&user)
        .await
        .map_err(ApiError::internal)?;
    let me = key(&title);
    let note = notes
        .iter()
        .find(|n| key(&n.title) == me)
        .ok_or_else(|| ApiError::not_found("note not found"))?;
    let exists: BTreeMap<String, &str> = notes
        .iter()
        .map(|n| (key(&n.title), n.title.as_str()))
        .collect();
    let links: Vec<Value> = links_of(&note.body)
        .into_iter()
        .map(|t| json!({"title": exists.get(&key(&t)).map(|s| s.to_string()).unwrap_or(t.clone()), "exists": exists.contains_key(&key(&t))}))
        .collect();
    let backlinks: Vec<&str> = notes
        .iter()
        .filter(|n| key(&n.title) != me && links_of(&n.body).iter().any(|t| key(t) == me))
        .map(|n| n.title.as_str())
        .collect();
    Ok(Json(
        json!({"note": note, "links": links, "backlinks": backlinks}),
    ))
}

/// `PUT /v1/knowledge/note`: create or replace a note.
pub(crate) async fn put_note(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
    Json(body): Json<NoteIn>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let user = subject(&state, &p, &q.who(), "knowledge:write").await?;
    let (note, created) = state
        .store
        .knowledge
        .upsert(&user, &body.title, &body.body, &body.tags)
        .await
        .map_err(ApiError::bad_request)?;
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(json!(note)),
    ))
}

/// `DELETE /v1/knowledge/note?title=`.
pub(crate) async fn delete_note(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
) -> ApiResult<StatusCode> {
    let title = q
        .title
        .clone()
        .ok_or_else(|| ApiError::bad_request("title is required"))?;
    let user = subject(&state, &p, &q.who(), "knowledge:delete").await?;
    if state
        .store
        .knowledge
        .delete(&user, &title)
        .await
        .map_err(ApiError::internal)?
    {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("note not found"))
    }
}

/// `GET /v1/knowledge/graph[?title=&depth=]`.
pub(crate) async fn get_graph(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
) -> ApiResult<Json<Value>> {
    let user = subject(&state, &p, &q.who(), "knowledge:graph").await?;
    let notes = state
        .store
        .knowledge
        .notes(&user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(graph(
        &notes,
        q.title.as_deref(),
        q.depth.unwrap_or(1),
    )))
}

/// `GET /v1/knowledge/search?q=`.
pub(crate) async fn search_notes(
    State(state): State<Arc<AppState>>,
    Extension(p): Extension<Principal>,
    Query(q): Query<KnowledgeQuery>,
) -> ApiResult<Json<Value>> {
    let needle =
        q.q.clone()
            .ok_or_else(|| ApiError::bad_request("q is required"))?;
    let user = subject(&state, &p, &q.who(), "knowledge:search").await?;
    let notes = state
        .store
        .knowledge
        .notes(&user)
        .await
        .map_err(ApiError::internal)?;
    Ok(Json(json!({ "items": search(&notes, &needle) })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(title: &str, body: &str) -> Note {
        let now = Utc::now();
        Note {
            title: title.into(),
            body: body.into(),
            tags: vec![],
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn links_are_read_once_case_insensitively_without_aliases_or_runaway_brackets() {
        assert_eq!(
            links_of("see [[Alpha]] and [[alpha|the first]], also [[ Beta ]]"),
            ["Alpha", "Beta"]
        );
        assert!(links_of("no links, [single] and [[unclosed").is_empty());
        assert!(links_of("[[]] [[ | alias]]").is_empty());
        assert_eq!(
            links_of("[[a\nb]] [[ok]]"),
            ["ok"],
            "a link does not span lines"
        );
        assert_eq!(links_of("[[x [[y]]"), ["y"]);
        assert!(links_of(&format!("[[{}]]", "t".repeat(MAX_TITLE + 1))).is_empty());
    }

    #[test]
    fn titles_and_tags_are_validated() {
        assert_eq!(validate_title("  Project X ").unwrap(), "Project X");
        for bad in [
            "",
            "   ",
            "a[b",
            "a]b",
            "a|b",
            "a\nb",
            &"x".repeat(MAX_TITLE + 1),
        ] {
            assert!(validate_title(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            validate_tags(&["Rust".into(), "rust".into(), "a_b-1".into()]).unwrap(),
            ["rust", "a_b-1"]
        );
        assert!(validate_tags(&["has space".into()]).is_err());
        assert!(validate_tags(&["".into()]).is_err());
        assert!(validate_tags(&(0..11).map(|i| format!("t{i}")).collect::<Vec<_>>()).is_err());
    }

    fn sample() -> Vec<Note> {
        vec![
            note("Alpha", "points to [[Beta]] and [[Ghost]]"),
            note("Beta", "points back to [[alpha]] and onward to [[Gamma]]"),
            note("Gamma", "end of the line"),
            note("Lonely", "links to nothing, nothing links here"),
            note("Self", "mentions [[self]] only"),
        ]
    }

    #[test]
    fn the_whole_graph_has_dangling_targets_and_orphans() {
        let g = graph(&sample(), None, 1);
        let nodes: Vec<(String, bool)> = g["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| {
                (
                    n["title"].as_str().unwrap().into(),
                    n["exists"].as_bool().unwrap(),
                )
            })
            .collect();
        assert!(nodes.contains(&("Ghost".into(), false)), "{nodes:?}");
        assert!(nodes.contains(&("Alpha".into(), true)));
        let edges: Vec<(String, String)> = g["edges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    e["from"].as_str().unwrap().into(),
                    e["to"].as_str().unwrap().into(),
                )
            })
            .collect();
        assert!(
            edges.contains(&("Beta".into(), "Alpha".into())),
            "case-insensitive link resolves: {edges:?}"
        );
        assert!(edges.contains(&("Alpha".into(), "Ghost".into())));
        assert!(!edges.iter().any(|(f, t)| f == t), "no self edges");
        let orphans: Vec<&str> = g["orphans"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o.as_str().unwrap())
            .collect();
        assert_eq!(orphans, ["Lonely", "Self"]);
    }

    #[test]
    fn a_neighbourhood_grows_with_depth_and_follows_links_both_ways() {
        let titles = |g: &Value| -> Vec<String> {
            g["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| n["title"].as_str().unwrap().to_string())
                .collect()
        };
        let d0 = graph(&sample(), Some("beta"), 0);
        assert_eq!(titles(&d0), ["Beta"]);
        let d1 = titles(&graph(&sample(), Some("Beta"), 1));
        assert!(
            d1.contains(&"Alpha".to_string()) && d1.contains(&"Gamma".to_string()),
            "{d1:?}"
        );
        assert!(!d1.contains(&"Ghost".to_string()), "two hops away");
        let d2 = titles(&graph(&sample(), Some("Beta"), 2));
        assert!(d2.contains(&"Ghost".to_string()));
        assert!(!d2.contains(&"Lonely".to_string()));
        assert!(
            graph(&sample(), Some("Beta"), 99)["nodes"]
                .as_array()
                .unwrap()
                .len()
                <= 4,
            "depth is capped, and this graph is small"
        );
        assert!(graph(&sample(), Some("Beta"), 1).get("orphans").is_none());
    }

    #[test]
    fn a_huge_graph_is_truncated_not_returned_whole() {
        let notes: Vec<Note> = (0..MAX_NODES + 50)
            .map(|i| note(&format!("n{i:04}"), ""))
            .collect();
        let g = graph(&notes, None, 1);
        assert_eq!(g["nodes"].as_array().unwrap().len(), MAX_NODES);
        assert_eq!(g["truncated"], true);
        let hub = note(
            "hub",
            &(0..MAX_NODES + 50)
                .map(|i| format!("[[leaf{i}]]"))
                .collect::<String>(),
        );
        let g = graph(&[hub], Some("hub"), 1);
        assert_eq!(g["nodes"].as_array().unwrap().len(), MAX_NODES);
        assert_eq!(g["truncated"], true);
    }

    #[test]
    fn search_ranks_titles_then_tags_then_text() {
        let mut a = note("Meeting notes", "nothing here");
        let mut b = note("Planning", "we discussed the meeting at length");
        b.tags = vec!["meeting".into()];
        let c = note("Zebra", "a long long long long long long long long long long long long text mentioning the meeting at the end of it all");
        a.tags = vec![];
        let hits = search(&[c, b, a], "MEETING");
        let order: Vec<&str> = hits.iter().map(|h| h["title"].as_str().unwrap()).collect();
        assert_eq!(order, ["Meeting notes", "Planning", "Zebra"]);
        assert!(hits[2]["snippet"].as_str().unwrap().contains("meeting"));
        assert!(search(&sample(), "   ").is_empty());
        assert!(search(&sample(), "absent-word").is_empty());
    }

    async fn store() -> (KnowledgeStore, tempfile::TempDir) {
        let d = tempfile::tempdir().unwrap();
        (KnowledgeStore::open(d.path()).await.unwrap(), d)
    }

    #[tokio::test]
    async fn notes_are_created_replaced_and_really_deleted() {
        let (s, d) = store().await;
        let (n, created) = s
            .upsert(
                "ana",
                "Plan",
                "first draft with SECRET-TEXT",
                &["work".into()],
            )
            .await
            .unwrap();
        assert!(created && n.tags == ["work"]);
        let (n2, created) = s.upsert("ana", "PLAN", "second draft", &[]).await.unwrap();
        assert!(!created);
        assert_eq!(n2.title, "Plan", "the first spelling is kept");
        assert_eq!(s.notes("ana").await.unwrap().len(), 1);
        assert!(s.get("ana", "plan").await.unwrap().unwrap().body == "second draft");
        s.upsert("ana", "Other", "[[Plan]]", &[]).await.unwrap();
        s.upsert("ana", "Keep", "SECRET-TEXT stays in other notes", &[])
            .await
            .unwrap();
        assert!(s.delete("ana", "plan").await.unwrap());
        assert!(!s.delete("ana", "plan").await.unwrap());
        let raw = std::fs::read_to_string(d.path().join("ana.json")).unwrap();
        assert!(
            !raw.contains("second draft") && !raw.contains("first draft"),
            "a deleted note's text is gone from disk: {raw}"
        );
        let g = graph(&s.notes("ana").await.unwrap(), None, 1);
        assert!(
            g["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["title"] == "Plan" && n["exists"] == false),
            "the link remains, dangling"
        );
    }

    #[tokio::test]
    async fn limits_and_user_isolation() {
        let (s, _d) = store().await;
        assert!(s
            .upsert("ana", "Big", &"x".repeat(MAX_BODY + 1), &[])
            .await
            .unwrap_err()
            .contains("at most"));
        assert!(s
            .upsert("ana", "Ctl", "bad \u{7} char", &[])
            .await
            .unwrap_err()
            .contains("control"));
        assert!(s
            .upsert("ana", "Ok", "tabs\tand\nnewlines are fine", &[])
            .await
            .is_ok());
        assert!(
            s.upsert("../evil", "T", "b", &[]).await.is_err(),
            "the user id is validated before it becomes a path"
        );
        s.upsert("ana", "Mine", "private", &[]).await.unwrap();
        assert!(s.get("bo", "Mine").await.unwrap().is_none());
        assert!(s.notes("bo").await.unwrap().is_empty());
        for i in 0..MAX_NOTES {
            if s.upsert("cy", &format!("n{i}"), "", &[]).await.is_err() {
                panic!("note {i} should fit");
            }
        }
        assert!(s
            .upsert("cy", "one too many", "", &[])
            .await
            .unwrap_err()
            .contains("at most"));
        assert!(s
            .upsert("cy", "n0", "replacing is still allowed at the limit", &[])
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn the_routes_scope_to_the_caller_and_the_operator_must_name_a_user() {
        let state = crate::goals::tests::test_state().await;
        let ana = || {
            Extension(Principal::User {
                id: "ana".into(),
                scopes: vec![],
            })
        };
        let q = |title: Option<&str>| {
            Query(KnowledgeQuery {
                user_id: Some("ignored".into()),
                title: title.map(String::from),
                q: None,
                depth: None,
            })
        };
        let (code, _) = put_note(
            State(state.clone()),
            ana(),
            q(None),
            Json(NoteIn {
                title: "A".into(),
                body: "[[B]]".into(),
                tags: vec![],
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let _ = put_note(
            State(state.clone()),
            ana(),
            q(None),
            Json(NoteIn {
                title: "B".into(),
                body: "".into(),
                tags: vec![],
            }),
        )
        .await
        .unwrap();
        let got = get_note(State(state.clone()), ana(), q(Some("b")))
            .await
            .unwrap()
            .0;
        assert_eq!(got["backlinks"], json!(["A"]));
        let a = get_note(State(state.clone()), ana(), q(Some("A")))
            .await
            .unwrap()
            .0;
        assert_eq!(a["links"], json!([{"title": "B", "exists": true}]));
        // The operator is told to name a user; a user token's own `user_id` is ignored.
        let none = Query(KnowledgeQuery {
            user_id: None,
            title: Some("A".into()),
            q: None,
            depth: None,
        });
        assert!(
            get_note(State(state.clone()), Extension(Principal::Operator), none)
                .await
                .is_err()
        );
        let bo = Extension(Principal::User {
            id: "bo".into(),
            scopes: vec![],
        });
        assert!(
            get_note(State(state.clone()), bo, q(Some("A")))
                .await
                .is_err(),
            "another user cannot see ana's note"
        );
        assert!(delete_note(State(state.clone()), ana(), q(Some("A")))
            .await
            .is_ok());
        assert!(delete_note(State(state.clone()), ana(), q(Some("A")))
            .await
            .is_err());
        assert!(
            get_note(State(state.clone()), ana(), q(None))
                .await
                .is_err(),
            "title is required"
        );
    }
}
