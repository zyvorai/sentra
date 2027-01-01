// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent eval gate|trends|export|import|cases|history|restore`: golden sets as data, against the agent runtime (operator token).
import { readFile, writeFile } from "node:fs/promises";
import { Sentra } from "./index.js";
import { resolveEval } from "./eval-cli.js";
import { evalTrend } from "./eval-trend.js";
import { visible } from "./project-cli.js";

export const DATASET_FORMAT = "sentra-eval-dataset/1";

export const EVAL_DATA_USAGE = `sentra-agent eval <command>

  gate <eval id or name>                    show the gate
  gate <eval> [--max-drop <points>] [--max-cost-increase <percent>] [--max-cost-per-pass-increase <percent>]
              [--rollback | --no-rollback]
  gate <eval> --off                         stop treating the set as golden
  trends <eval>                             pass rate and cost per case, version by version
  export <eval> [file]                      the set's cases and gate as JSON (stdout without a file)
  import <file> [--name <name>] [--agent <agent>]   a new set from an exported file
  cases <eval> <file>                       replace the set's cases with the file's
  history <eval>                            the cases the set had before each change
  restore <eval> <revision>                 put the cases of an earlier revision back, as a new revision

Options:
  --json            print the server's answer as JSON
  --url <url>       Sentra Agent Runtime URL (or SENTRA_AGENT_URL)
  --token <token>   operator token (or SENTRA_AGENT_TOKEN)`;

const VALUES = { "--max-drop": "maxDrop", "--max-cost-increase": "maxCostIncrease", "--max-cost-per-pass-increase": "maxCostPerPass", "--name": "name", "--agent": "agent", "--url": "url", "--token": "token" };
const SWITCHES = { "--off": "off", "--rollback": "rollback", "--no-rollback": "noRollback", "--json": "json" };
/** Positional arguments each command takes: [fewest, most]. */
const SHAPES = { gate: [1, 1], trends: [1, 1], export: [1, 2], import: [1, 1], cases: [2, 2], history: [1, 1], restore: [2, 2] };
const NUMBERS = { maxDrop: "--max-drop", maxCostIncrease: "--max-cost-increase", maxCostPerPass: "--max-cost-per-pass-increase" };
export const EVAL_DATA_COMMANDS = Object.keys(SHAPES);

export function parseEvalDataArgs([command, ...args]) {
  if (!Object.hasOwn(SHAPES, command)) throw new Error("expected an eval command");
  const out = { command, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (Object.hasOwn(SWITCHES, arg)) { out[SWITCHES[arg]] = true; continue; }
    if (!arg.startsWith("--")) { out.rest.push(arg); continue; }
    if (!Object.hasOwn(VALUES, arg)) throw new Error(`unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    out[VALUES[arg]] = value;
  }
  const [low, high] = SHAPES[command];
  if (out.rest.length < low || out.rest.length > high) throw new Error(`wrong number of arguments for: eval ${command}`);
  for (const [key, flag] of Object.entries(NUMBERS)) {
    if (out[key] === undefined) continue;
    const n = out[key].trim() === "" ? NaN : Number(out[key]);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} is a number, zero or more`);
    out[key] = n;
  }
  const setting = Object.keys(NUMBERS).some((key) => out[key] !== undefined) || out.rollback || out.noRollback;
  if (command === "restore" && !/^[1-9]\d*$/.test(out.rest[1])) throw new Error("the revision is a whole number, from: eval history");
  if (command !== "gate" && (setting || out.off)) throw new Error("the gate options are for: eval gate");
  if ((out.off && setting) || (out.rollback && out.noRollback)) throw new Error("conflicting gate options");
  if (command !== "import" && (out.name !== undefined || out.agent !== undefined)) throw new Error("--name and --agent are for: eval import");
  return out;
}

export function dataset(set) {
  return { format: DATASET_FORMAT, name: set.name, agent: set.agent, cases: set.cases, ...(set.gate ? { gate: set.gate } : {}) };
}

async function readDataset(file) {
  const data = JSON.parse(await readFile(file, "utf8"));
  if (data?.format !== DATASET_FORMAT || !Array.isArray(data.cases)) throw new Error(`not a ${DATASET_FORMAT} file`);
  return data;
}

const describeGate = (gate) => gate
  ? `golden set: pass rate may drop ${gate.max_drop} points; cost per case ${gate.max_cost_increase === undefined ? "is not limited" : `may rise ${gate.max_cost_increase}%`}${gate.max_cost_per_pass_increase === undefined ? "" : `; cost per passed case may rise ${gate.max_cost_per_pass_increase}%`}; on a live regression: ${gate.rollback ? "roll back" : "alert only"}`
  : "no gate";

export function describeTrend(rows) {
  if (rows.length === 0) return "no complete run of the current cases yet";
  const usd = (value) => (value === null ? "not priced" : `$${value.toFixed(4)}`);
  return ["version   runs  pass rate  cost per case  cost per pass",
    ...rows.map((r) => `${r.agent_version.slice(0, 8).padEnd(9)} ${String(r.runs).padStart(4)}  ${`${Math.round(r.pass_rate * 100)}%`.padStart(9)}  ${usd(r.cost_per_case).padStart(13)}  ${usd(r.cost_per_pass).padStart(13)}`)].join("\n");
}

export function describeHistory(set, revisions) {
  if (revisions.length === 0) return `no earlier cases: the set is at revision ${set.revision ?? 1}`;
  return [`current revision ${set.revision ?? 1}, ${set.cases.length} cases`,
    ...revisions.map((r) => `revision ${r.revision}: ${r.cases.length} cases, replaced ${r.replaced_at}: ${r.cases.map((c) => visible(c.name)).join(", ")}`)].join("\n");
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, error, env }`. */
export async function evalDataCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  let opts;
  try {
    opts = parseEvalDataArgs(args);
  } catch (error) {
    (io.error ?? console.error)(error.message + "\n\n" + EVAL_DATA_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL || "http://127.0.0.1:9096",
    token: opts.token || env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const print = (value, text) => log(opts.json ? JSON.stringify(value, null, 2) : text);
  const [target, file] = opts.rest;
  if (opts.command === "import") {
    const data = await readDataset(target);
    const made = await client.evals.create({ name: opts.name ?? data.name, agent: opts.agent ?? data.agent, cases: data.cases, ...(data.gate ? { gate: data.gate } : {}) });
    print(made, `imported ${made.id}  ${made.name} (${made.cases.length} cases)`);
    return 0;
  }
  const set = await resolveEval(client, target);
  if (opts.command === "gate") {
    let changed = set;
    if (opts.off) changed = await client.evals.setGate(set.id, null);
    else if (Object.keys(NUMBERS).some((key) => opts[key] !== undefined) || opts.rollback || opts.noRollback) {
      // What is not named stays as it is.
      changed = await client.evals.setGate(set.id, {
        ...set.gate,
        ...(opts.maxDrop === undefined ? {} : { max_drop: opts.maxDrop }),
        ...(opts.maxCostIncrease === undefined ? {} : { max_cost_increase: opts.maxCostIncrease }),
        ...(opts.maxCostPerPass === undefined ? {} : { max_cost_per_pass_increase: opts.maxCostPerPass }),
        ...(opts.rollback ? { rollback: true } : opts.noRollback ? { rollback: false } : {}),
      });
    }
    // A new gate without --max-drop gets the server's default.
    print(changed.gate ?? null, describeGate(changed.gate));
  } else if (opts.command === "trends") {
    const rows = evalTrend(set, await client.evals.runs({ evalId: set.id }));
    print(rows, describeTrend(rows));
  } else if (opts.command === "export") {
    const text = JSON.stringify(dataset(set), null, 2) + "\n";
    if (file) {
      await writeFile(file, text);
      log(`wrote ${set.cases.length} cases to ${file}`);
    } else log(text.trimEnd());
  } else if (opts.command === "history") {
    const revisions = await client.evals.revisions(set.id);
    print(revisions, describeHistory(set, revisions));
  } else if (opts.command === "restore") {
    const earlier = (await client.evals.revisions(set.id)).find((r) => r.revision === Number(file));
    if (!earlier) throw new Error(`no kept revision ${file} (see: eval history)`);
    const changed = await client.evals.setCases(set.id, { cases: earlier.cases, revision: set.revision });
    print(changed, `${changed.name}: restored the ${changed.cases.length} cases of revision ${file} as revision ${changed.revision}`);
  } else {
    const data = await readDataset(file);
    const changed = await client.evals.setCases(set.id, { cases: data.cases, revision: set.revision });
    print(changed, `${changed.name}: ${changed.cases.length} cases, revision ${changed.revision}`);
  }
  return 0;
}
