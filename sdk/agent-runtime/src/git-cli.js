// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent git`: ask to publish an applied changeset to Git, and see where a session's publications stand.
// It never decides an approval: `publish` only opens one.
import { Sentra } from "./index.js";
import { visible } from "./project-cli.js";

export const GIT_USAGE = `sentra-agent git changesets <session> [--json]
sentra-agent git publish <session> <changeset> --remote <name> [--title <text>] [--description <text>] [--base-commit <id>] [--json]
sentra-agent git retry <approval> [--json]

changesets   applied changesets of a session, their publications and the remotes its agent may use
publish      commit the changeset on the host and open a git-publish approval. Nothing is pushed until that is approved
retry        try again for an approved publication or review that failed

Options:
  --url <url>      Sentra Agent Runtime URL (or SENTRA_AGENT_URL)
  --token <token>  operator token (or SENTRA_AGENT_TOKEN)`;

const FLAGS = { "--remote": "remote", "--title": "title", "--description": "description", "--base-commit": "baseCommit",
  "--url": "url", "--token": "token" };
const PUBLISH_ONLY = ["remote", "title", "description", "baseCommit"];

export function parseGitArgs(args) {
  const [action, ...rest] = args;
  const wanted = { changesets: ["session"], publish: ["session", "changeset"], retry: ["approval"] };
  if (!Object.hasOwn(wanted, action)) throw new Error("expected: git changesets|publish|retry");
  const out = { action, json: false };
  const names = [];
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--json") { out.json = true; continue; }
    if (!flag.startsWith("--")) { names.push(flag); continue; }
    if (!Object.hasOwn(FLAGS, flag)) throw new Error(`unknown option: ${flag}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    out[FLAGS[flag]] = value;
  }
  if (names.length !== wanted[action].length) throw new Error(`expected: git ${action} <${wanted[action].join("> <")}>`);
  wanted[action].forEach((key, i) => { out[key] = names[i]; });
  if (action === "publish" && !out.remote) throw new Error("publish needs --remote <name>");
  if (action !== "publish" && PUBLISH_ONLY.some(k => out[k] !== undefined)) {
    throw new Error("--remote, --title, --description and --base-commit are for publish");
  }
  return out;
}

/** A diff line by line, so that nothing in it can move the cursor or hide text. */
const printable = text => String(text ?? "").split("\n")
  .map(line => line.replace(/\t/g, "    ").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`))
  .join("\n");

/** Names, commands and errors can carry text from a run, so they are printed escaped. */
export function describeChangesets(data) {
  const lines = [];
  if (data.blocked) lines.push(`nothing new can be published: ${visible(data.blocked)}`);
  lines.push(data.remotes.length ? "remotes:" : "remotes: none this agent may publish to");
  for (const r of data.remotes) {
    lines.push(`  ${visible(r.name)}  base ${visible(r.base)}${r.repo ? `, pull request on ${visible(r.repo)}` : ", push only"}`);
  }
  lines.push(data.changesets.length ? "changesets:" : "changesets: none approved and applied");
  for (const c of data.changesets) {
    lines.push(`  ${visible(c.changeset_id)}  ${visible(c.command)}`);
    for (const p of c.publications) {
      const state = p.published ? "published" : p.apply_error ? "failed" : p.status;
      lines.push(`    ${visible(p.remote)} ${visible(p.branch)}: ${visible(state)} (approval ${visible(p.approval_id)})`);
      if (p.pull_request_url) lines.push(`      ${visible(p.pull_request_url)}`);
      if (p.apply_error && !p.published) lines.push(`      ${visible(p.apply_error)}`);
    }
  }
  return lines.join("\n");
}

export function describeApproval(record) {
  const lines = [`approval ${visible(record.id)}: ${visible(record.status)}`, printable(record.prompt)];
  for (const f of record.preview?.fields ?? []) lines.push("", `${printable(f.label)}:`, printable(f.value));
  if (record.status === "pending") {
    lines.push("", "Nothing is pushed until this approval is approved, in the console or with POST /v1/approvals/{id}.");
  }
  const result = record.planned_action?.result;
  for (const key of ["branch", "commit", "pull_request_url", "review_url", "status_context", "status_error"]) {
    if (result?.[key]) lines.push(`${key}: ${visible(result[key])}`);
  }
  return lines.join("\n");
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, error, env }`. */
export async function gitCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  let opts;
  try {
    opts = parseGitArgs(args);
  } catch (error) {
    (io.error ?? console.error)(error.message + "\n\n" + GIT_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL || "http://127.0.0.1:9096",
    token: opts.token || env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  if (opts.action === "changesets") {
    const data = await client.git.changesets(opts.session);
    log(opts.json ? JSON.stringify(data, null, 2) : describeChangesets(data));
    return 0;
  }
  const record = opts.action === "publish"
    ? await client.git.publish(opts.session, opts.changeset, opts)
    : await client.git.retry(opts.approval);
  log(opts.json ? JSON.stringify(record, null, 2) : describeApproval(record));
  return 0;
}
