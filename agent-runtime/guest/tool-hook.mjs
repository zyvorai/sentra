// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Claude Code hook that reports each tool call to the host and asks before it runs (`tool_hooks` in the agent manifest).
// It runs inside the guest, so it is a cooperative control, not a security boundary.
//
//   node tool-hook.mjs <start|pre|post> <config.json>
//
// The host writes the config: broker URL, session id, capability and the marker path. They are read from that file and
// not from the environment. For `pre`, exit code 2 blocks the tool: every failure here ends that way, because Claude Code
// lets a tool run when its hook fails in any other way.

import { readFileSync, writeFileSync } from "node:fs";

const [phase, configPath] = process.argv.slice(2);
const MAX_INPUT = 12 * 1024 * 1024;
// Above the longest approval wait the host allows (240 s), below the hook timeout Claude Code is given (360 s).
const DEADLINE_MS = 300_000;

function block(why) {
  process.stderr.write(`Sentra tool hook: ${why}; the tool call is refused\n`);
  process.exit(2);
}
process.on("uncaughtException", () => block("unexpected error"));
process.on("unhandledRejection", () => block("unexpected error"));
setTimeout(() => block("no decision in time"), DEADLINE_MS);

async function readInput() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_INPUT) throw new Error("input too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function ask(config, body) {
  const response = await fetch(`${config.broker}/v1/tool-gate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-zyvor-session-id": config.session_id,
      "x-zyvor-egress-capability": config.capability,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DEADLINE_MS),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error || `the host answered HTTP ${response.status}`);
  return answer;
}

try {
  if (!["start", "pre", "post"].includes(phase)) block("unknown phase");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const input = await readInput();
  if (phase === "start") {
    await ask(config, { event: "started" });
    writeFileSync(config.marker, "active\n");
    process.exit(0);
  }
  const call = { tool: input.tool_name, tool_use_id: input.tool_use_id };
  if (phase === "post") {
    // The tool has run; nothing can be refused now.
    await ask(config, { event: "post", ...call }).catch(() => {});
    process.exit(0);
  }
  const answer = await ask(config, { event: "pre", ...call, input: input.tool_input ?? {} });
  // On "allow" say nothing: the hook only ever refuses, it never widens what the CLI would do.
  if (answer.decision === "allow") process.exit(0);
  if (answer.decision !== "deny") block("the host gave no decision");
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: String(answer.reason || "refused by Sentra policy"),
    },
  }), () => process.exit(0));
} catch (error) {
  block(error?.message || "failed");
}
