// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent eval run <eval id|name>`: run a saved evaluation against the agent's live version and exit non-zero
// when the result is below the gate, so a pipeline can stop a release. Exit codes: 0 gate passed, 2 gate failed,
// 1 usage or runtime error (the same convention as `route`).
import { appendFile } from "node:fs/promises";
import { Sentra, evaluateRun } from "./index.js";

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export const EVAL_USAGE = `sentra-agent eval run <eval id or name> [options]

Starts the saved evaluation, waits for it and checks the result against a gate.
Exit 0 when the gate passes, 2 when it fails, 1 on an error.

Options:
  --min-pass-rate <0..1>   lowest accepted share of passing cases (default 1: every case)
  --max-cost <usd>         highest accepted total cost of the run (needs every case to report a cost)
  --baseline latest        also compare with the most recent earlier finished run of this evaluation
  --max-regressions <n>    cases that passed in the baseline and fail now (default 0; with --baseline)
  --timeout <seconds>      how long to wait for the run (default 600)
  --json                   print the full report as JSON
  --url <url>              Sentra Agent Runtime URL (or FABRIC_AGENT_URL)
  --token <token>          bearer token (or FABRIC_AGENT_TOKEN)

Golden sets: eval gate|trends|export|import|cases (run "sentra-agent eval gate" for help).`;

const VALUE_FLAGS = new Set([
  "--min-pass-rate", "--max-cost", "--baseline", "--max-regressions", "--timeout", "--url", "--token",
]);

function number(value, label, { min = 0, max = Infinity, integer = false } = {}) {
  const n = Number(value);
  if (value === "" || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`invalid ${label}`);
  }
  return n;
}

/** Parses `eval run ...` arguments (without the leading `eval`). */
export function parseEvalArgs(args) {
  const [verb, target, ...rest] = args;
  if (verb !== "run" || !target || target.startsWith("--")) throw new Error("expected: eval run <eval id or name>");
  const out = { target, minPassRate: 1, maxCost: null, baseline: false, maxRegressions: 0, timeout: 600, json: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--json") { out.json = true; continue; }
    if (!VALUE_FLAGS.has(flag)) throw new Error(`unknown option: ${flag}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    switch (flag) {
      case "--min-pass-rate": out.minPassRate = number(value, "pass rate", { max: 1 }); break;
      case "--max-cost": out.maxCost = number(value, "cost limit"); break;
      case "--baseline":
        if (value !== "latest") throw new Error("--baseline only accepts: latest");
        out.baseline = true; break;
      case "--max-regressions": out.maxRegressions = number(value, "regression limit", { integer: true }); break;
      case "--timeout": out.timeout = number(value, "timeout", { min: 1, max: 86400 }); break;
      case "--url": out.url = value; break;
      case "--token": out.token = value; break;
    }
  }
  return out;
}

/** The saved evaluation a target names: a UUID, or an exact name that only one evaluation has. */
export async function resolveEval(client, target) {
  const sets = await client.evals.list();
  if (UUID.test(target)) {
    const found = sets.find(s => s.id === target);
    if (!found) throw new Error("no evaluation with that id");
    return found;
  }
  const named = sets.filter(s => s.name === target);
  if (named.length === 0) throw new Error(`no evaluation named "${target}"`);
  if (named.length > 1) throw new Error(`${named.length} evaluations are named "${target}": use the id`);
  return named[0];
}

const pct = rate => `${Math.round(rate * 1000) / 10}%`;

/** Text for the terminal and for the GitHub step summary. */
export function describe(set, run, report) {
  const c = report.current;
  const lines = [
    `${set.name} on ${run.agent}@${run.agent_version}: ${c.passed}/${c.total} cases passed (${pct(c.pass_rate)})` +
      (c.cost_samples === c.total ? `, cost $${c.reported_cost.toFixed(4)}` : ""),
  ];
  const failed = run.results.filter(r => !r.passed || r.error != null);
  for (const r of failed) lines.push(`  failed: ${r.name}${r.error != null ? " (the case could not run)" : ""}`);
  if (report.baseline) {
    lines.push(`baseline: ${pct(report.baseline.pass_rate)}; ${report.regressions.length} regression(s), ${report.recovered.length} recovered`);
    for (const name of report.regressions) lines.push(`  regressed: ${name}`);
  }
  lines.push(report.ok ? "gate: passed" : `gate: FAILED (${report.reasons.join(", ")})`);
  return lines.join("\n");
}

function markdown(set, run, report) {
  const mark = report.ok ? "passed" : "FAILED";
  return `### Agent eval ${mark}\n\n\`\`\`\n${describe(set, run, report)}\n\`\`\`\n`;
}

/** The latest finished run of the same evaluation that started before `run`, for `--baseline latest`. */
export function pickBaseline(runs, run) {
  return runs
    .filter(r => r.id !== run.id && r.status === "done" && r.agent === run.agent && Date.parse(r.started_at) < Date.parse(run.started_at))
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0] ?? null;
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, env, summaryFile }`. */
export async function evalCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  // Golden sets as data; `run` is below.
  if (args[0] !== "run") {
    const data = await import("./eval-data-cli.js");
    if (data.EVAL_DATA_COMMANDS.includes(args[0])) return data.evalDataCommand(args, io);
  }
  let opts;
  try {
    opts = parseEvalArgs(args);
  } catch (error) {
    console.error(error.message + "\n\n" + EVAL_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || (env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL) || "http://127.0.0.1:9096",
    token: opts.token || (env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const set = await resolveEval(client, opts.target);
  const started = await client.evals.run(set.id);
  const intervalMs = io.intervalMs ?? 2000;
  const run = await client.evals.wait(started, { maxPolls: Math.ceil((opts.timeout * 1000) / intervalMs), intervalMs });
  let baseline = null;
  if (opts.baseline) baseline = pickBaseline(await client.evals.runs({ evalId: set.id }), run);
  const report = evaluateRun(run, {
    baseline, minPassRate: opts.minPassRate, maxCost: opts.maxCost, maxRegressions: opts.maxRegressions,
  });
  if (opts.json) log(JSON.stringify({ eval: { id: set.id, name: set.name }, run_id: run.id, agent: run.agent, agent_version: run.agent_version, ...report }, null, 2));
  else log(describe(set, run, report));
  const summary = io.summaryFile ?? env.GITHUB_STEP_SUMMARY;
  if (summary) await appendFile(summary, markdown(set, run, report));
  return report.ok ? 0 : 2;
}
