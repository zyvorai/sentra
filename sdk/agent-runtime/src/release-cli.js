// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// `sentra-agent release <agent>`: did the agent's golden sets let the last deploy go live, and how did it score?
// Exit 0 when released, 2 when it was not (held, still scoring or superseded), 1 on an error or with nothing to show.
import { Sentra } from "./index.js";
import { visible } from "./project-cli.js";
import { pause } from "./eval-review.js";
import { costPerPass } from "./eval-trend.js";

export const RELEASE_USAGE = `sentra-agent release <agent> [options]

Shows the latest deploy of the agent that its golden sets looked at: state, reason and scores.
Exit 0 when that version was released, 2 when it was not (held, evaluating or superseded), 1 on an error.
With --wait, a pipeline can stop on a held version: it waits while the version is being scored.
To make a held version live anyway, see "override_gate" in the promote API.

Options:
  --version <version>      the version this is about (what the deploy printed). If no gated release is for it,
                           exit 0 when it is the live version and 2 when it is not
  --wait                   wait while the version is being scored
  --timeout <seconds>      how long to wait (default 1800); still scoring then is exit 2
  --json                   print the release as JSON
  --url <url>              Sentra Agent Runtime URL (or SENTRA_AGENT_URL)
  --token <token>          operator bearer token (or SENTRA_AGENT_TOKEN)`;

export function parseReleaseArgs(args) {
  const [agent, ...rest] = args;
  if (!agent || agent.startsWith("--")) throw new Error("expected: release <agent>");
  const out = { agent, json: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--json") { out.json = true; continue; }
    if (flag === "--wait") { out.wait = true; continue; }
    if (!["--url", "--token", "--version", "--timeout"].includes(flag)) throw new Error(`unknown option: ${flag}`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    out[flag.slice(2)] = value;
  }
  if (out.timeout !== undefined) {
    const seconds = Number(out.timeout);
    if (!out.wait || out.timeout.trim() === "" || !(seconds >= 1 && seconds <= 86400)) {
      throw new Error("--timeout is 1 to 86400 seconds, with --wait");
    }
    out.timeout = seconds;
  }
  return out;
}

/** The agent's latest gated release, read again while it is being scored and there is time left. */
export async function awaitRelease(client, agent, { version, timeout = 1800, intervalMs = 5000 } = {}) {
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const release = await client.agents.release(agent);
    const ours = version === undefined || release.version === version;
    if (!ours || release.state !== "evaluating" || Date.now() >= deadline) return release;
    await pause(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}

const perPass = s => {
  const value = costPerPass(s.cost * s.total, s.passed);
  return value === null ? "" : `, $${value.toFixed(4)} a passed case`;
};
const score = s => `${Math.round(s.quality)}% (${s.passed}/${s.total}), $${s.cost.toFixed(4)} a case` + perPass(s) +
  (s.errors ? `, ${s.errors} could not run` : "");

/** Text for the terminal. Names and reasons can carry text from a run, so they are printed escaped. */
export function describeRelease(r) {
  const lines = [`${visible(r.agent)} version ${r.version}: ${r.state}`,
    `compared with ${r.baseline_version}; live now: ${r.live_version ?? "none"}`];
  if (r.reason) lines.push(`reason: ${visible(r.reason)}`);
  for (const v of r.evals) {
    lines.push(`${visible(v.eval)}: ${v.reason ? "failed" : "passed"}`,
      `  new       ${score(v.candidate)}`, `  baseline  ${score(v.baseline)}`);
  }
  return lines.join("\n");
}

/** Runs the command; returns the exit code. `io` is for tests: `{ fetch, log, error, env }`. */
export async function releaseCommand(args, io = {}) {
  const log = io.log ?? console.log;
  const env = io.env ?? process.env;
  let opts;
  try {
    opts = parseReleaseArgs(args);
  } catch (error) {
    (io.error ?? console.error)(error.message + "\n\n" + RELEASE_USAGE);
    return 1;
  }
  const client = new Sentra({
    baseUrl: opts.url || env.SENTRA_AGENT_URL || env.FABRIC_AGENT_URL || "http://127.0.0.1:9096",
    token: opts.token || env.SENTRA_AGENT_TOKEN || env.FABRIC_AGENT_TOKEN,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const release = opts.wait
    ? await awaitRelease(client, opts.agent, { version: opts.version, timeout: opts.timeout, intervalMs: io.intervalMs })
    : await client.agents.release(opts.agent);
  if (opts.version !== undefined && release.version !== opts.version) {
    // No gated record of this version is the latest one: it went live ungated or as it already was, or a newer deploy came.
    const live = release.live_version === opts.version;
    log(opts.json ? JSON.stringify(release, null, 2)
      : `${visible(opts.agent)} version ${opts.version}: ${live ? "live" : `not live; the latest gated release is of ${release.version}`}`);
    return live ? 0 : 2;
  }
  log(opts.json ? JSON.stringify(release, null, 2) : describeRelease(release));
  return release.state === "released" ? 0 : 2;
}
