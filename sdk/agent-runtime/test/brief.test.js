// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { BriefError, runBrief } from "@zyvor/sentra-agent/team";
import { buildBundle } from "../src/bundle.js";
import { loadPack } from "../src/pack.js";

const packs = new Map();
for (const role of ["planner", "worker", "reviewer", "verifier", "supervisor"]) {
  const dir = fileURLToPath(new URL("../../../examples/merion-agents/brief-" + role, import.meta.url));
  const { name, pack } = await loadPack(dir);
  assert.equal(name, "brief-" + role);
  assert.equal(pack.manifest.egress_mode, "deny");
  assert.equal(!!pack.manifest.model_socket, role !== "verifier");
  const { bundle } = await buildBundle(dir + "/agent.ts");
  const loaded = await import("data:text/javascript;base64," + Buffer.from(bundle).toString("base64"));
  packs.set(name, loaded.default);
}

const sources = ["a", "b", "c"].map((id, i) => ({
  id, title: "Report " + id, text: "📈 Margin was " + (10 + i) + "%.",
}));
const options = { objective: "Compare margins", sources, concurrency: 2, user_id: "sam",
  approve: () => true };

function fixture(overrides = {}) {
  const calls = [], requests = [];
  let active = 0, peak = 0;
  const client = { sessions: { async create({ agent, input, user_id }) {
    assert.equal(user_id, "sam");
    const role = agent.slice("brief-".length);
    calls.push(role);
    requests.push(input);
    return { id: "s" + calls.length, async result() {
      if (role === "worker") peak = Math.max(peak, ++active);
      try {
        await setImmediate();
        if (overrides[role]) return overrides[role](input);
        const model = {
          configured: role !== "verifier",
          async chat(messages) {
            assert.deepEqual(JSON.parse(messages[1].content), input);
            switch (role) {
              case "planner": return { text: JSON.stringify(input.sources.map(s => "Margin for " + s.id + "?")) };
              case "worker": return { text: JSON.stringify({
                claim: input.source.title + " margin", quote: input.source.text.slice(3),
              }) };
              case "reviewer": return { text: '{"passed":true}' };
              case "supervisor": return { text: '["c","a","b"]' };
              default: throw Error("unexpected model call");
            }
          },
        };
        return await packs.get(agent).run({ input, model });
      } finally {
        if (role === "worker") active--;
      }
    } };
  } } };
  return { client, calls, requests, peak: () => peak };
}

test("all five bundled agents run with bounded workers and immutable approval snapshots", async () => {
  const { client, calls, requests, peak } = fixture();
  const phases = [];
  const result = await runBrief(client, { ...options, approve: async event => {
    phases.push(event.phase);
    if (event.phase === "plan") {
      event.tasks[0].question = "substituted";
      event.agents.worker = "other";
    } else event.sections.length = 0;
    return true;
  } });
  assert.deepEqual(phases, ["plan", "delivery"]);
  assert.equal(peak(), 2);
  assert.deepEqual(calls, ["planner", "worker", "worker", "worker", "reviewer", "verifier", "supervisor"]);
  assert.equal(requests[0].sources[0].text, undefined);
  assert.equal(requests[1].question, "Margin for a?");
  assert.equal(requests[1].source.id, "a");
  assert.equal(requests[1].sources, undefined);
  assert.equal(result.status, "completed");
  assert.equal(result.sessions.length, 7);
  assert.deepEqual(result.sections.map(s => s.source), ["c", "a", "b"]);
  for (const section of result.sections) {
    assert.equal(section.start, 3);
    const doc = sources.find(s => s.id === section.source);
    assert.equal(doc.text.slice(section.start, section.end), section.quote);
  }
});

test("configuration errors start no sessions", async () => {
  const { client, calls } = fixture();
  for (const bad of [{ approve: null }, { sources: [] }, { sources: [sources[0], sources[0]] },
    { sources: Array(9).fill(sources[0]) }, { concurrency: 9 }, { objective: " " },
    { agents: { worker: "brief-planner" } }, { agents: { unknown: "other" } }]) {
    await assert.rejects(runBrief(client, { ...options, ...bad }));
  }
  assert.deepEqual(calls, []);
});

test("only literal approval advances and a declined delivery returns no report", async () => {
  for (const answer of [false, "yes", undefined, 1]) {
    const { client, calls } = fixture();
    const result = await runBrief(client, { ...options, approve: () => answer });
    assert.equal(result.phase, "plan");
    assert.deepEqual(calls, ["planner"]);
  }
  const result = await runBrief(fixture().client, { ...options, approve: e => e.phase === "plan" });
  assert.equal(result.phase, "delivery");
  assert.equal(result.status, "declined");
  assert.ok(!("sections" in result));
});

test("untrusted planning cannot omit, duplicate, redirect or introduce sources", async () => {
  for (const ids of [["a"], ["a", "a", "b"], ["a", "b", "d"]]) {
    const { client, calls } = fixture({ planner: () => ({
      tasks: ids.map(source => ({ source, question: "test", agent: "other" })),
    }) });
    await assert.rejects(runBrief(client, options), BriefError);
    assert.deepEqual(calls, ["planner"]);
  }
});

test("failed workers preserve session references and stop the pipeline", async () => {
  const { client, calls } = fixture({ worker: ({ source }) => {
    if (source.id === "b") throw Error("private document failure");
    return { source: source.id, claim: "ok", quote: source.text };
  } });
  const result = await runBrief(client, options);
  assert.equal(result.status, "worker_failed");
  assert.deepEqual(result.failures, ["b"]);
  assert.equal(result.sessions[2].sessionId, "s3");
  assert.doesNotMatch(JSON.stringify(result), /private document/);
  assert.equal(calls.length, 4);
});

test("review veto stops verification and malformed verdicts fail closed", async () => {
  const { client, calls } = fixture({ reviewer: () => ({ passed: false, reason: "unrelated" }) });
  const result = await runBrief(client, options);
  assert.equal(result.status, "review_failed");
  assert.equal(calls.at(-1), "reviewer");
  await assert.rejects(runBrief(fixture({ reviewer: () => ({ passed: "yes" }) }).client, options), BriefError);
});

test("fabricated quotes, wrong sources and forged offsets cannot reach supervision", async () => {
  for (const overrides of [
    { worker: ({ source }) => ({ source: source.id, quote: "made up", claim: "ok" }) },
    { worker: () => ({ source: "wrong", quote: "Margin", claim: "ok" }) },
    { verifier: () => ({ citations: [] }) },
    { verifier: () => ({ citations: sources.map(s => ({ source: s.id, start: 0, end: 15 })) }) },
  ]) {
    const { client, calls } = fixture(overrides);
    await assert.rejects(runBrief(client, options), e => e instanceof BriefError && e.sessions.length === calls.length);
    assert.ok(!calls.includes("supervisor"));
  }
});

test("supervisor cannot drop or duplicate findings or substitute a new source", async () => {
  for (const order of [["b"], ["a", "b", "b"], ["a", "b", "x"]]) {
    const { client } = fixture({ supervisor: () => ({ order }) });
    await assert.rejects(runBrief(client, options), BriefError);
  }
});
