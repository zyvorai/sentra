// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

function checkNumber(value, label, upper = Infinity) {
  if (!Number.isFinite(value) || value < 0 || value > upper) throw new TypeError("invalid " + label);
}

function identity(run) {
  const keys = ["id", "eval_id", "agent", "agent_version"];
  if (keys.some(k => typeof run?.[k] !== "string" || !run[k])) {
    throw new TypeError("incomplete evaluation identity");
  }
  if (!Number.isSafeInteger(run.total) || run.total <= 0) throw new TypeError("invalid evaluation case count");
  return JSON.stringify([...keys.map(k => run[k]), run.total]);
}

export function pause(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function waitEval(client, run, { maxPolls = 300, intervalMs = 2000, signal } = {}) {
  const expected = identity(run);
  const { id, eval_id } = run;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) throw new TypeError("invalid poll limit");
  checkNumber(intervalMs, "poll interval", 2147483647);
  if (run.status === "done") return run;
  if (run.status !== "running") throw new TypeError("unknown evaluation status");
  for (let poll = 0; poll < maxPolls; poll++) {
    if (poll) await pause(intervalMs, signal);
    signal?.throwIfAborted();
    const items = await client.evals.runs({ evalId: eval_id, signal });
    signal?.throwIfAborted();
    const found = items.filter(item => item.id === id);
    if (found.length !== 1 || identity(found[0]) !== expected) {
      throw new Error("evaluation run missing, ambiguous or changed");
    }
    if (found[0].status === "done") return found[0];
    if (found[0].status !== "running") throw new Error("unknown evaluation status");
  }
  throw new Error("evaluation poll limit reached");
}

function snapshot(run) {
  identity(run);
  if (run.status !== "done" || !Array.isArray(run.results) || run.results.length !== run.total) {
    throw new TypeError("expected a finished evaluation with all case results");
  }
  const cases = new Map();
  let passed = 0;
  let errors = 0;
  let reported_cost = 0;
  let cost_samples = 0;
  for (const row of run.results) {
    if (typeof row?.name !== "string" || !row.name.trim()) throw new TypeError("missing case name");
    if (cases.has(row.name) || typeof row.passed !== "boolean") {
      throw new TypeError("duplicate case name or missing verdict");
    }
    if (row.error != null) errors++;
    const ok = row.passed && row.error == null;
    if (ok) passed++;
    cases.set(row.name, ok);
    if (row.cost != null) {
      checkNumber(row.cost, "reported cost");
      reported_cost += row.cost;
      cost_samples++;
    }
  }
  checkNumber(reported_cost, "total cost");
  const summary = { total: run.total, passed, errors, pass_rate: passed / run.total, reported_cost, cost_samples };
  return { cases, summary };
}

// Identical result keys in both SDKs so CI consumers can share their policy report.
export function evaluateRun(run, {
  baseline = null, minPassRate = 1, maxCost = null, maxRegressions = 0,
} = {}) {
  checkNumber(minPassRate, "minimum pass rate", 1);
  if (maxCost !== null) checkNumber(maxCost, "cost limit");
  if (!Number.isSafeInteger(maxRegressions) || maxRegressions < 0) throw new TypeError("invalid regression limit");
  const { cases, summary: current } = snapshot(run);
  const reasons = [];
  if (current.errors) reasons.push("case_errors");
  if (current.pass_rate < minPassRate) reasons.push("pass_rate");
  if (maxCost !== null) {
    if (current.cost_samples !== current.total) reasons.push("incomplete_cost");
    else if (current.reported_cost > maxCost) reasons.push("cost");
  }
  const regressions = [], recovered = [], added = [], removed = [];
  let previous = null;
  if (baseline !== null) {
    const before = snapshot(baseline);
    if (baseline.eval_id !== run.eval_id || baseline.agent !== run.agent || baseline.id === run.id) {
      throw new TypeError("expected a distinct baseline from the same agent and evaluation");
    }
    previous = before.summary;
    for (const [name, passed] of cases) {
      if (!before.cases.has(name)) added.push(name);
      else if (before.cases.get(name) && !passed) regressions.push(name);
      else if (!before.cases.get(name) && passed) recovered.push(name);
    }
    for (const name of before.cases.keys()) if (!cases.has(name)) removed.push(name);
    if (added.length || removed.length) reasons.push("case_set_changed");
    if (regressions.length > maxRegressions) reasons.push("regressions");
  }
  return { ok: !reasons.length, reasons, current, baseline: previous, regressions, recovered, added, removed };
}
