// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { gitCommand } from "../src/git-cli.js";

const LIST = {
  blocked: null,
  remotes: [{ name: "app", base: "main", repo: "o/r" }],
  changesets: [{ changeset_id: "cs1", command: "make\u001b[2K", publications: [{ approval_id: "a1", remote: "app",
    branch: "sentra/x", status: "approved", published: false, apply_error: "boom", pull_request_url: null }] }],
};
const ASKED = { id: "a2", status: "pending", prompt: "Publish to app?",
  preview: { fields: [{ label: "Diff", value: "+one\n+two\u001b[2K\u202e" }] } };

async function exec(args, body, status = 200) {
  const out = [];
  const errors = [];
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body), init.headers.authorization]);
    return Response.json(body, { status });
  };
  const code = await gitCommand(args, { fetch, log: (l) => out.push(l), error: (l) => errors.push(l), env: { SENTRA_AGENT_TOKEN: "t" } });
  return { code, calls, out: out.join("\n"), errors: errors.join("\n") };
}

test("changesets lists remotes and publications, escaped", async () => {
  const r = await exec(["changesets", "s1"], LIST);
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [["GET", "/v1/sessions/s1/changesets", undefined, "Bearer t"]]);
  assert.match(r.out, /"app" {2}base "main", pull request on "o\/r"/);
  assert.match(r.out, /"sentra\/x": "failed" \(approval "a1"\)/);
  assert.match(r.out, /"boom"/);
  assert.doesNotMatch(r.out, /\u001b/);
});

test("publish opens an approval and shows the whole diff without control characters", async () => {
  const r = await exec(["publish", "s1", "cs1", "--remote", "app", "--title", "T", "--base-commit", "abc"], ASKED);
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [["POST", "/v1/sessions/s1/changesets/cs1/publish",
    { remote: "app", title: "T", base_commit: "abc" }, "Bearer t"]]);
  assert.match(r.out, /\+one\n\+two\\u001b\[2K\\u202e/);
  assert.match(r.out, /Nothing is pushed until/);
});

test("retry posts to retry-apply and prints the result", async () => {
  const done = { id: "a1", status: "approved", prompt: "p",
    planned_action: { result: { branch: "sentra/x", pull_request_url: "https://git.example/1" } } };
  const r = await exec(["retry", "a1"], done);
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [["POST", "/v1/approvals/a1/retry-apply", undefined, "Bearer t"]]);
  assert.match(r.out, /pull_request_url: "https:\/\/git\.example\/1"/);
});

test("bad arguments exit 1 without a request, and a refusal is an error", async () => {
  for (const args of [[], ["push"], ["publish", "s1"], ["publish", "s1", "cs1"], ["changesets"],
    ["changesets", "s1", "--remote", "app"], ["retry", "a1", "--nope"], ["publish", "s1", "cs1", "--remote"]]) {
    const r = await exec(args, LIST);
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.calls.length, 0);
  }
  await assert.rejects(exec(["publish", "s1", "cs1", "--remote", "app"], { error: "the session has ended" }, 409),
    /the session has ended/);
});
