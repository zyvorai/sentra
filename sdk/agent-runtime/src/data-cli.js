// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent data ...`: the data-sensitivity rules in force and the latest decisions about classified data. Rules and
// decisions carry names a sandbox or a repository chose, so they are printed escaped.
import { Sentra } from "./index.js";
import { visible } from "./project-cli.js";

export const DATA_USAGE = `sentra-agent data <command> [options]

  policy                    the data-sensitivity rules in force
  access [--session <id>]   the latest decisions about classified data, newest first
         [--limit <n>]      1 to 500 (default 100)

Exit 1 when the configured policy cannot be read or is invalid.

Options:
  --json                    print the server's answer as JSON
  --url <url>               Sentra Agent Runtime URL (or SENTRA_AGENT_URL)
  --token <token>           operator bearer token (or SENTRA_AGENT_TOKEN)`;

const FLAGS = { "--url": "url", "--token": "token", "--session": "session", "--limit": "limit" };

export function parseDataArgs(args) {
  const [command, ...rest] = args;
  if (command !== "policy" && command !== "access") throw new Error("expected: data policy|access");
  const out = { command, json: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--json") { out.json = true; continue; }
    if (!Object.hasOwn(FLAGS, flag)) throw new Error(`unknown option: ${flag}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    out[FLAGS[flag]] = value;
  }
  if (command !== "access" && (out.session !== undefined || out.limit !== undefined)) {
    throw new Error("--session and --limit are for data access");
  }
  if (out.limit !== undefined && !/^[1-9]\d*$/.test(out.limit)) throw new Error("--limit is a whole number");
  return out;
}

const names = list => (list ?? []).map(visible).join(", ");

export function describePolicy(view) {
  if (!view.configured) return "No data policy is configured.";
  if (view.error) return `The data policy is not in force: ${visible(view.error)}`;
  const line = (r, what) => `${visible(r.id)}  ${visible(r.label)}  denies ${names(r.deny) || "nothing (records only)"}` +
    `\n  ${what}${r.allow_agents?.length ? `\n  allowed agents: ${names(r.allow_agents)}` : ""}`;
  const lines = [
    ...view.rules.map(r => line(r, `paths: ${names(r.paths)}`)),
    ...view.content.map(r => line(r, [r.markers?.length ? `markers: ${names(r.markers)}` : "",
      r.detectors?.length ? `detectors: ${names(r.detectors)}` : ""].filter(Boolean).join("; "))),
  ];
  return lines.join("\n") || "The data policy has no rules.";
}

export function describeAccess(view) {
  if (!view.decisions.length) return "No decisions about classified data.";
  return view.decisions.map(e => {
    const d = e.detail ?? {};
    return [visible(e.at), e.phase === "denied" ? "denied " : "allowed", visible(d.access ?? ""), visible(d.stage ?? ""),
      visible(d.agent ?? ""), visible(e.session_id ?? ""), names(d.rules) || visible(d.reason ?? "")].join("  ");
  }).join("\n");
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, error, env }`. */
export async function dataCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  let opts;
  try {
    opts = parseDataArgs(args);
  } catch (error) {
    (io.error ?? console.error)(error.message + "\n\n" + DATA_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL || "http://127.0.0.1:9096",
    token: opts.token || env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const query = new URLSearchParams();
  if (opts.session) query.set("session_id", opts.session);
  if (opts.limit) query.set("limit", opts.limit);
  const view = await client.request("GET", `/v1/data-policy${query.size ? `?${query}` : ""}`);
  log(opts.json ? JSON.stringify(view, null, 2)
    : opts.command === "policy" ? describePolicy(view) : describeAccess(view));
  return view.error ? 1 : 0;
}
