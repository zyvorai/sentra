// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent project ...`: a project's rules and memory, against the agent runtime. What a session wrote is shown
// escaped, so a note cannot move the cursor or hide text in the terminal of the person deciding about it.
import { readFile } from "node:fs/promises";
import { Sentra } from "./index.js";

const list = (text) => text.split(",").map((s) => s.trim()).filter(Boolean);

function describeMembers(p) {
  return [`${visible(p.owner)}  owner`, ...(p.members ?? []).filter((m) => m.user_id !== p.owner).map((m) => `${visible(m.user_id)}  ${m.role}`)].join("\n");
}

function describeSettings(p) {
  const tools = p.allowed_tools == null ? "any" : p.allowed_tools.map(visible).join(", ") || "none";
  return [`preferred models: ${(p.preferred_models ?? []).map(visible).join(", ") || "(none)"}`,
    `branch strategy: ${p.branch_strategy ? visible(p.branch_strategy) : "(none)"}`, `allowed tools: ${tools}`].join("\n");
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export const PROJECT_USAGE = `sentra-agent project <command>

  list                                      projects (operator)
  mine                                      your projects and role in each (user token)
  runs <project> [--offset <n>] [--limit <n>]   its sessions and what was said (a user token sees its own)
  import-runs <project> [--dry-run]         add ended runs that belong to no project (operator)
  member list <project>                     the owner and members (operator)
  member set <project> <user> [--role member|approver]   add or change a member (operator)
  member remove <project> <user>            (operator)
  settings <project>                        preferred models, branch strategy and tool limit (operator)
    [--models a,b] [--branch-strategy <text>] [--tools server,server/tool | --no-tools | --any-tool]
  context <project>                         rules, approved notes and waiting proposals, with their ids
  rules <project> <file> [--revision <n>]   replace the rules with the file's text (operator)
  note add <project> <text> [--key <k>] [--kind decision|fact|note]
  note delete <project> <note id>
  approve <project> <proposal id>
  reject <project> <proposal id>

<project> is an id, or a name (looking up a name needs the operator token).
Notes and proposals can be changed by the operator, the project's owner or an approver.

Options:
  --json                print the server's answer as JSON
  --url <url>           Sentra Agent Runtime URL (or SENTRA_AGENT_URL)
  --token <token>       bearer token (or SENTRA_AGENT_TOKEN)`;

const FLAGS = { "--url": "url", "--token": "token", "--revision": "revision", "--key": "key", "--kind": "kind", "--role": "role", "--models": "models", "--branch-strategy": "branchStrategy", "--tools": "tools", "--offset": "offset", "--limit": "limit" };
const SWITCHES = { "--json": "json", "--no-tools": "noTools", "--any-tool": "anyTool", "--dry-run": "dryRun" };
/** Positional arguments each command takes. */
const SHAPES = { list: 0, context: 1, rules: 2, "note add": 2, "note delete": 2, approve: 2, reject: 2,
  "member list": 1, "member set": 2, "member remove": 2, settings: 1, mine: 0, runs: 1, "import-runs": 1 };

/** Parses the arguments after `project`. A `--` ends the options, for text that starts with a dash. */
export function parseProjectArgs(args) {
  const out = { rest: [], json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { out.rest.push(...args.slice(i + 1)); break; }
    if (Object.hasOwn(SWITCHES, arg)) { out[SWITCHES[arg]] = true; continue; }
    if (!arg.startsWith("--")) { out.rest.push(arg); continue; }
    if (!Object.hasOwn(FLAGS, arg)) throw new Error(`unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    out[FLAGS[arg]] = value;
  }
  let command = out.rest.shift();
  if (command === "note" || command === "member") command = `${command} ${out.rest.shift()}`;
  if (!Object.hasOwn(SHAPES, command)) throw new Error("expected a command");
  if (out.rest.length !== SHAPES[command]) throw new Error(`wrong number of arguments for: project ${command}`);
  if (out.revision !== undefined && (command !== "rules" || !/^\d+$/.test(out.revision))) throw new Error("--revision is a whole number, for rules");
  if ((out.key !== undefined || out.kind !== undefined) && command !== "note add") throw new Error("--key and --kind are for note add");
  if (out.kind !== undefined && !["decision", "fact", "note"].includes(out.kind)) throw new Error("--kind is decision, fact or note");
  if (out.role !== undefined && (command !== "member set" || !["member", "approver"].includes(out.role))) throw new Error("--role is member or approver, for member set");
  const tools = [out.tools !== undefined, out.noTools, out.anyTool].filter(Boolean).length;
  if (command !== "settings" && (tools || out.models !== undefined || out.branchStrategy !== undefined)) throw new Error("--models, --branch-strategy and the tool options are for settings");
  if (tools > 1) throw new Error("give one of --tools, --no-tools and --any-tool");
  for (const name of ["offset", "limit"]) {
    if (out[name] !== undefined && (command !== "runs" || !/^\d+$/.test(out[name]))) throw new Error(`--${name} is a whole number, for runs`);
  }
  if (out.dryRun && command !== "import-runs") throw new Error("--dry-run is for import-runs");
  return { ...out, command };
}

/** JSON quoting, plus the invisible and direction-changing characters JSON leaves alone. */
export function visible(value) {
  return JSON.stringify(String(value ?? "")).replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function noteLine(n) {
  const from = n.agent ? `${visible(n.agent)}${n.user_id ? ` for ${visible(n.user_id)}` : ""}` : visible(n.user_id ?? "operator");
  return `  ${n.id}  ${visible(n.key)} (${n.kind}, from ${from}${n.tainted ? ", read untrusted content" : ""})\n    ${visible(n.text)}`;
}

export function describeRuns(page) {
  const lines = [`${page.items.length} of ${page.total} runs`];
  for (const r of page.items) {
    lines.push(`${r.session_id}  ${visible(r.agent)}  ${r.status}  ${r.created_at}  ${visible(r.user_id ?? "no user")}${r.tainted ? "  read untrusted content" : ""}`);
    if (r.omitted_turns) lines.push(`  (${r.omitted_turns} earlier turns not shown)`);
    if (r.unreadable) lines.push("  (its events could not be read)");
    for (const t of r.turns) lines.push(`  ${t.role}: ${visible(t.text)}${t.truncated ? " (cut short)" : ""}`);
  }
  return lines.join("\n");
}

export function describeContext(context) {
  const rules = context.rules ? context.rules.split("\n").map((l) => "  " + visible(l).slice(1, -1).replace(/\\(["\\])/g, "$1")) : ["  (none)"];
  const lines = [`revision ${context.revision}`, "rules:", ...rules, `approved notes (${context.notes.length}):`, ...context.notes.map(noteLine),
    `waiting for approval (${context.proposals.length}):`];
  for (const p of context.proposals) {
    lines.push(noteLine(p));
    if (p.replaces) lines.push(`    replaces: ${visible(p.replaces.text)}`);
  }
  return lines.join("\n");
}

async function projectId(client, target) {
  if (UUID.test(target)) return target;
  let projects;
  try {
    projects = await client.projects.list();
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw new Error("only the operator can look up a project by name: use its id");
    throw error;
  }
  const found = projects.find((p) => p.name.toLowerCase() === target.toLowerCase());
  if (!found) throw new Error(`no project named ${visible(target)}`);
  return found.id;
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, error, env }`. */
export async function projectCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  let opts;
  try {
    opts = parseProjectArgs(args);
  } catch (error) {
    (io.error ?? console.error)(error.message + "\n\n" + PROJECT_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL || "http://127.0.0.1:9096",
    token: opts.token || env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const print = (value, text) => log(opts.json ? JSON.stringify(value ?? null, null, 2) : text);
  const [target, second] = opts.rest;
  if (opts.command === "list") {
    const items = await client.projects.list();
    print(items, items.map((p) => `${p.id}  ${visible(p.name)}  owner ${visible(p.owner)}  agents ${p.agents.length}`).join("\n") || "no projects");
    return 0;
  }
  if (opts.command === "mine") {
    const items = await client.projects.mine();
    print(items, items.map((p) => `${p.id}  ${visible(p.name)}  ${p.role}`).join("\n") || "no projects");
    return 0;
  }
  const id = await projectId(client, target);
  if (opts.command === "runs") {
    const page = await client.projects.runs(id, {
      ...(opts.offset === undefined ? {} : { offset: Number(opts.offset) }),
      ...(opts.limit === undefined ? {} : { limit: Number(opts.limit) }),
    });
    print(page, describeRuns(page));
  } else if (opts.command === "import-runs") {
    const result = await client.projects.importRuns(id, { dryRun: !!opts.dryRun });
    const skipped = Object.entries(result.skipped).map(([why, n]) => `${why} ${n}`).join(", ");
    print(result, [`${result.dry_run ? "would import" : "imported"} ${result.imported.length} runs`,
      ...result.imported.map((s) => `  ${s}`), ...(skipped ? [`left out: ${skipped}`] : [])].join("\n"));
  } else if (opts.command === "member list") {
    const found = await client.projects.get(id);
    print({ owner: found.owner, members: found.members }, describeMembers(found));
  } else if (opts.command === "member set") {
    const changed = await client.projects.setMember(id, second, opts.role);
    print(changed, describeMembers(changed));
  } else if (opts.command === "member remove") {
    const changed = await client.projects.removeMember(id, second);
    print(changed, describeMembers(changed));
  } else if (opts.command === "settings") {
    const patch = {
      ...(opts.models === undefined ? {} : { preferred_models: list(opts.models) }),
      ...(opts.branchStrategy === undefined ? {} : { branch_strategy: opts.branchStrategy }),
      ...(opts.tools !== undefined ? { allowed_tools: list(opts.tools) } : opts.noTools ? { allowed_tools: [] } : opts.anyTool ? { allowed_tools: null } : {}),
    };
    const shown = Object.keys(patch).length ? await client.projects.update(id, patch) : await client.projects.get(id);
    print(shown, describeSettings(shown));
  } else if (opts.command === "context") {
    const context = await client.projects.context(id);
    print(context, describeContext(context));
  } else if (opts.command === "rules") {
    const rules = await readFile(second, "utf8");
    // Without --revision this replaces whatever is there now; with it, a change made since you read them is refused.
    const revision = opts.revision === undefined ? (await client.projects.context(id)).revision : Number(opts.revision);
    const saved = await client.projects.setRules(id, { revision, rules });
    print(saved, `rules saved, revision ${saved.revision}`);
  } else if (opts.command === "note add") {
    const note = await client.projects.addNote(id, { text: second, key: opts.key, kind: opts.kind });
    print(note, `added ${note.id}  ${visible(note.key)}`);
  } else if (opts.command === "note delete") {
    await client.projects.deleteNote(id, second);
    print(null, `deleted ${visible(second)}`);
  } else {
    const note = await client.projects[opts.command](id, second);
    print(note, `${opts.command === "approve" ? "approved" : "rejected"} ${note.id}  ${visible(note.key)}`);
  }
  return 0;
}
