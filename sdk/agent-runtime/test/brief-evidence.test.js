// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createBriefEvidence, verifyBriefEvidence, compareBriefEvidence, renderBriefEvidence,
} from "@zyvor/sentra-agent/evidence";

function fixture() {
  const objective = "Compare delivery times";
  const sources = [
    { id: "east", title: "East", text: "📚 Five days\nPrivate appendix" },
    { id: "west", title: "West", text: "Two days" },
  ];
  const sections = sources.map(({ id, title, text }, i) => ({
    source: id, title, claim: "Finding " + i, quote: i ? text : "Five days",
    start: i ? 0 : 3, end: i ? text.length : 12, notes: "private notes",
  }));
  const config = { objective, sources, user_id: "private-user" };
  const result = { status: "completed", objective, sections, sessions: [{ sessionId: "session-secret" }] };
  const bundle = createBriefEvidence(result, config);
  return { config, result, bundle };
}

test("a bundle contains only the report, exact source hashes and its digest", () => {
  const { config, bundle } = fixture();
  assert.equal(bundle.sections[0].sourceHash,
    createHash("sha256").update(config.sources[0].text).digest("hex"));
  assert.doesNotMatch(JSON.stringify(bundle), /private|session-secret/i);
  const copy = JSON.parse(JSON.stringify(bundle));
  copy.sections[1] = Object.fromEntries(Object.entries(copy.sections[1]).reverse());
  config.sources.reverse();
  assert.deepEqual(verifyBriefEvidence(copy, config, { expectedDigest: bundle.digest }),
    { ok: true, pinned: true, digest: bundle.digest, issues: [] });
});

test("failed and declined outcomes cannot be exported", () => {
  const { config, result } = fixture();
  for (const status of ["declined", "worker_failed", "review_failed"]) {
    assert.throws(() => createBriefEvidence({ ...result, status }, config), /completed/);
  }
  assert.throws(() => createBriefEvidence({ ...result, objective: "other" }, config));
});

test("creation rejects missing sources, duplicate sections and invalid UTF-16 offsets", () => {
  const { config, result } = fixture();
  const [first, second] = result.sections;
  for (const sections of [[first], [first, first], [{ ...first, start: 2 }, second],
    [{ ...first, start: -1 }, second], [{ ...first, title: "changed" }, second],
    [{ ...first, claim: "\ud800" }, second], [{ ...first, quote: "" }, second]]) {
    assert.throws(() => createBriefEvidence({ ...result, sections }, config));
  }
});

test("source drift, moved quotations and missing documents are reported separately", () => {
  const { config, bundle } = fixture();
  config.objective = "New goal";
  config.sources[0].text = "New prefix. Five days";
  config.sources[0].title = "New title";
  config.sources[1].id = "another";
  const report = verifyBriefEvidence(bundle, config);
  assert.equal(report.ok, false);
  assert.deepEqual(report.issues.map(i => i.kind), [
    "objective_changed", "title_changed", "content_changed", "quote_moved", "missing_source", "extra_source",
  ]);
  assert.throws(() => renderBriefEvidence(bundle, config), /source verification/);
  config.sources[0].text = "Nothing here";
  assert.ok(verifyBriefEvidence(bundle, config).issues.some(i => i.kind === "quote_missing"));
});

test("a change outside the quoted range still invalidates the original source", () => {
  const { config, bundle } = fixture();
  config.sources[0].text += " Later correction";
  assert.deepEqual(verifyBriefEvidence(bundle, config).issues, [{ source: "east", kind: "content_changed" }]);
});

test("checking an independent digest detects an entirely regenerated brief", () => {
  const { config, result, bundle } = fixture();
  result.sections[0].claim = "Different interpretation";
  const next = createBriefEvidence(result, config);
  assert.equal(verifyBriefEvidence(next, config).ok, true);
  assert.throws(() => verifyBriefEvidence(next, config, { expectedDigest: bundle.digest }), /unexpected/);
  next.sections[0].quote = "fake";
  assert.throws(() => verifyBriefEvidence(next, config));
});

test("unexpected metadata and modified claims are rejected before comparison or rendering", () => {
  const { config, bundle } = fixture();
  assert.throws(() => verifyBriefEvidence({ ...bundle, token: "hidden" }, config), /unexpected/);
  const changed = structuredClone(bundle);
  changed.sections[1].claim = "rewritten";
  assert.throws(() => compareBriefEvidence(bundle, changed), /checksum/);
  assert.throws(() => renderBriefEvidence(changed, config), /checksum/);
  bundle.sections[0].extra = true;
  assert.throws(() => verifyBriefEvidence(bundle, config), /unexpected/);
});

test("comparison aligns by source ID and distinguishes order from membership", () => {
  const { config, result, bundle } = fixture();
  result.sections.reverse();
  result.sections[0].claim = "updated";
  config.sources[0].text += " other";
  const next = createBriefEvidence(result, config);
  assert.deepEqual(compareBriefEvidence(bundle, next), {
    objectiveChanged: false, reordered: true, added: [], removed: [],
    changed: [{ source: "west", fields: ["claim"] }, { source: "east", fields: ["sourceHash"] }],
  });
  config.sources[1].id = result.sections[0].source = "north";
  const last = createBriefEvidence(result, config);
  const diff = compareBriefEvidence(bundle, last);
  assert.deepEqual(diff.added, ["north"]);
  assert.deepEqual(diff.removed, ["west"]);
  assert.equal(diff.reordered, false);
});

test("standalone HTML escapes model and document markup and contains no source appendix", () => {
  const { config, result } = fixture();
  result.sections[0].claim = "<script>alert(1)</script>\u202e";
  config.sources[1].text = result.sections[1].quote = "<img>&'X";
  const bundle = createBriefEvidence(result, config);
  const html = renderBriefEvidence(bundle, config);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img&gt;&amp;&#39;/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<script|<img|\u202e|private|session-secret/i);
  assert.ok(html.includes(bundle.digest));
});

test("CLI compares offline, reports drift and refuses to overwrite existing reports", t => {
  const { config, bundle } = fixture();
  const cwd = mkdtempSync(join(tmpdir(), "brief-export-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(cwd, name), JSON.stringify(data));
  save("input", config);
  save("bundle", bundle);
  const script = fileURLToPath(new URL("../examples/brief-evidence.mjs", import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  assert.equal(cli("verify", "bundle", "input", bundle.digest).status, 0);
  assert.equal(cli("verify", "bundle", "input", "invalid").status, 2);
  assert.deepEqual(JSON.parse(cli("compare", "bundle", "bundle").stdout).changed, []);
  assert.equal(cli("render", "bundle", "input", "report.html").status, 0);
  const path = join(cwd, "report.html");
  assert.ok(readFileSync(path, "utf8").includes("Five days"));
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
  assert.equal(cli("render", "bundle", "input", "report.html").status, 2);
  config.sources[0].text += " more";
  save("input", config);
  assert.equal(cli("verify", "bundle", "input").status, 1);
  assert.equal(cli("render", "bundle", "input", "other.html").status, 2);
});
