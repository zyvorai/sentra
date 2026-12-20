#!/usr/bin/env python3
"""Tests for the agent documentation generators. Run: python3 -m unittest scripts/docs/test_agent_docs.py"""
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import agent_env  # noqa: E402
import agent_routes  # noqa: E402

ROUTER = '''
pub fn public_router(state: Arc<AppState>) -> Router {
    let protected = Router::new()
        .route("/v1/agents", get(list_agents).post(deploy_agent))
        .route(
            "/v1/agents/{name}/shadow",
            post(crate::shadow::start_shadow),
        )
        // .route("/v1/commented", get(nope))
        .route("/v1/things/{id}", get(get_thing).axum::routing::put(put_thing)
            .delete(del_thing))
        .route("/v1/del", axum::routing::delete(crate::m::remove))
        .route_layer(middleware::from_fn_with_state(state.clone(), api_auth));

    Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok": true})) }))
        .route(
            "/v1/triggers/{id}/hook",
            post(crate::triggers::trigger_hook).layer(DefaultBodyLimit::max(1)),
        )
        .merge(protected)
        .with_state(state)
}

async fn api_auth() {}
'''


class RouteParsing(unittest.TestCase):
    def test_method_chains_and_multiline_registrations(self):
        protected, open_ = agent_routes.parse_app(ROUTER)
        got = [(r["method"], r["path"], r["handler"]) for r in protected]
        self.assertEqual(got, [
            ("GET", "/v1/agents", "list_agents"),
            ("POST", "/v1/agents", "deploy_agent"),
            ("POST", "/v1/agents/{name}/shadow", "shadow::start_shadow"),
            ("GET", "/v1/things/{id}", "get_thing"),
            ("PUT", "/v1/things/{id}", "put_thing"),
            ("DELETE", "/v1/things/{id}", "del_thing"),
            ("DELETE", "/v1/del", "m::remove"),
        ])
        self.assertEqual(agent_routes.count_registrations(protected), 4)

    def test_unauthenticated_routes_and_closures_and_layers(self):
        _, open_ = agent_routes.parse_app(ROUTER)
        got = [(r["method"], r["path"], r["handler"]) for r in open_]
        self.assertEqual(got, [
            ("GET", "/healthz", "(inline closure)"),
            ("POST", "/v1/triggers/{id}/hook", "triggers::trigger_hook"),
        ])

    def test_user_route_evaluation(self):
        authz = '''
pub fn user_route(method: &Method, path: &str) -> UserRoute {
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
    let read = *method == Method::GET;
    let write = matches!(*method, Method::POST | Method::DELETE);
    let id = |s: &str| Uuid::parse_str(s).ok();
    match parts.as_slice() {
        ["v1", "sessions"] if read => UserRoute::Open(Scope::Read),
        ["v1", "sessions", _, "purge"] => UserRoute::Denied,
        ["v1", "sessions", sid, ..] => match id(sid) {
            Some(sid) if read => UserRoute::Session(sid, Scope::Read),
            Some(sid) if write => UserRoute::Session(sid, Scope::Run),
            _ => UserRoute::Denied,
        },
        ["v1", "memory", mid, "accept" | "reject"]
            if *method == Method::POST && id(mid).is_some() =>
        {
            UserRoute::Open(Scope::Run)
        }
        _ => UserRoute::Denied,
    }
}
'''
        arms = agent_routes.parse_user_route(authz)
        ev = lambda m, p: agent_routes.user_access(arms, m, p)
        self.assertEqual(ev("GET", "/v1/sessions"), ("Open", "Read"))
        self.assertEqual(ev("POST", "/v1/sessions"), ("Denied", None))
        self.assertEqual(ev("GET", "/v1/sessions/{id}/events"), ("Session", "Read"))
        self.assertEqual(ev("DELETE", "/v1/sessions/{id}"), ("Session", "Run"))
        self.assertEqual(ev("POST", "/v1/sessions/{id}/purge"), ("Denied", None))
        self.assertEqual(ev("POST", "/v1/memory/{id}/reject"), ("Open", "Run"))
        self.assertEqual(ev("GET", "/v1/memory/{id}/reject"), ("Denied", None))

    def test_gateway_arms_expand_alternatives(self):
        src = '''
pub(crate) fn classify(method: &Method, rest: &str) -> Option<Rule> {
    let segs: Vec<&str> = rest.split('/').collect();
    let m = method.as_str();
    match (segs.as_slice(), m) {
        (["goals"], "GET") => Some(Rule {
            per_user: true,
            ..rule("/v1/goals".into(), Access::Read)
        }),
        (["goals", id, "plan", verb @ ("accept" | "reject")], "POST") if is_uuid(id) => {
            Some(Rule {
                owned: Owned::Goal,
                ..rule(format!("/v1/goals/{id}/plan/{verb}"), Access::Write)
            })
        }
        (["alert-rules"], "GET" | "PUT") => Some(rule("/v1/alert-rules".into(), Access::Admin)),
        _ => None,
    }
}
'''
        rows = agent_routes.parse_gateway(src)
        got = [(r["method"], r["path"], r["upstream"], r["access"]) for r in rows]
        self.assertEqual(got, [
            ("GET", "goals", "/v1/goals", "Read"),
            ("POST", "goals/{id}/plan/accept", "/v1/goals/{id}/plan/accept", "Write"),
            ("POST", "goals/{id}/plan/reject", "/v1/goals/{id}/plan/reject", "Write"),
            ("GET", "alert-rules", "/v1/alert-rules", "Admin"),
            ("PUT", "alert-rules", "/v1/alert-rules", "Admin"),
        ])
        self.assertIn("per user", rows[0]["notes"])
        self.assertIn("goal ownership checked", rows[1]["notes"])


class EnvParsing(unittest.TestCase):
    SRC = '''
fn from_env() {
    a: env_parse("ZYVOR_AGENT_LISTEN", "127.0.0.1:9096")?,
    b: env_or("ZYVOR_AGENT_STATE_DIR", "/var/lib/x"),
    c: env_opt("ZYVOR_AGENT_TOKEN"),
    d: std::env::var("ZYVOR_DEMO_TEMPLATE").unwrap_or_else(|_| "node22-agent".into()),
    e: get("OTEL_SERVICE_NAME").unwrap_or_else(|| "svc".into()),
    f: env_url("ZYVOR_AGENT_API")
        .unwrap_or_else(|| "https://example.test".into()),
    g: env_compat("ZYVOR_AGENT_NEW", "ZYVOR_AGENT_OLD"),
    h: Command::new("x").env("ZYVOR_AGENT_CHILD", "1"),
    // env_opt("ZYVOR_AGENT_COMMENTED")
}
#[cfg(test)]
mod tests { fn t() { env_opt("ZYVOR_AGENT_ONLY_IN_TESTS"); } }
'''

    def sources(self):
        return {"agent-runtime/src/main.rs": agent_env.non_test_code(self.SRC) + "\nfn l() { from_default_env(); }"}

    def test_names(self):
        found = agent_env.runtime_names(self.sources())
        self.assertEqual(sorted(found), sorted([
            "ZYVOR_AGENT_LISTEN", "ZYVOR_AGENT_STATE_DIR", "ZYVOR_AGENT_TOKEN", "ZYVOR_DEMO_TEMPLATE",
            "OTEL_SERVICE_NAME", "ZYVOR_AGENT_API", "ZYVOR_AGENT_NEW", "ZYVOR_AGENT_OLD", "RUST_LOG",
        ]))

    def test_defaults_come_from_the_call(self):
        s = self.sources()
        d = lambda n: agent_env.code_default(n, s)
        self.assertEqual(d("ZYVOR_AGENT_LISTEN"), "127.0.0.1:9096")
        self.assertEqual(d("ZYVOR_AGENT_STATE_DIR"), "/var/lib/x")
        self.assertEqual(d("ZYVOR_DEMO_TEMPLATE"), "node22-agent")
        self.assertEqual(d("OTEL_SERVICE_NAME"), "svc")
        self.assertEqual(d("ZYVOR_AGENT_API"), "https://example.test")
        self.assertIsNone(d("ZYVOR_AGENT_TOKEN"))

    def test_aliases(self):
        self.assertEqual(agent_env.compat_aliases(self.sources()), {"ZYVOR_AGENT_OLD": "ZYVOR_AGENT_NEW"})

    def test_missing_and_stale_entries_fail(self):
        with self.assertRaises(agent_env.GenError) as cm:
            agent_env.compare("runtime", {"A": set(), "B": set()}, {"B": {}, "C": {}})
        self.assertIn("A", str(cm.exception))
        self.assertIn("C", str(cm.exception))


class CommittedOutput(unittest.TestCase):
    def run_check(self, script):
        return subprocess.run([sys.executable, str(HERE / script), "--check"], capture_output=True, text=True)

    def test_routes_document_is_current(self):
        r = self.run_check("agent_routes.py")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_environment_document_is_current(self):
        r = self.run_check("agent_env.py")
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_entry_doc_mirrors_are_current(self):
        r = self.run_check("sync_entry_docs.py")
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
