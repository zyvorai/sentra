// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Sentra } from "@zyvor/sentra-agent";
import { createBriefEvidence } from "@zyvor/sentra-agent/evidence";
import { runBrief } from "@zyvor/sentra-agent/team";

import { briefStatus, briefUsage, inspectBriefWorkers, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

const args = process.argv.slice(2);
const bundle = args.at(-1) === "--bundle";
if (bundle) args.pop();
const [file, mode, checkpoint, ...extra] = args;
if (bundle && ["--usage", "--inspect", "--status"].includes(mode)) {
  throw new Error("--bundle requires a brief run or resume");
}
if (file === "--status" && mode && !checkpoint) {
  console.log(display(briefStatus(mode)));
  process.exit(0);
}
if (mode === "--usage") {
  if (!checkpoint || extra.length > 2) throw new Error("Expected <input.json> --usage <path> [price-file.json [budget]]");
} else if (!file || (mode !== undefined && (!["--checkpoint", "--resume", "--inspect", "--retry"].includes(mode) ||
    !checkpoint || (mode === "--retry" ? !extra.length : extra.length)))) {
  throw new Error("Expected <input.json> [--checkpoint|--resume|--inspect <path> | --retry <path> <worker-session-id> ...]");
}
const { objective, sources } = JSON.parse(await readFile(file, "utf8"));
const client = new Sentra({ baseUrl: process.env.SENTRA_AGENT_URL, token: process.env.SENTRA_AGENT_TOKEN });
const config = { objective, sources, user_id: process.env.SENTRA_USER_ID };
if (mode === "--usage") {
  const priceFile = extra.length ? JSON.parse(await readFile(extra[0], "utf8")) : {};
  const budget = extra.length === 2 ? Number(extra[1]) : undefined;
  if (extra.length === 2 && !extra[1].trim()) throw new Error("Budget must be a number");
  console.log(display(await briefUsage(client, config, { checkpoint, priceFile, budget })));
} else if (mode === "--inspect") {
  console.log(display(await inspectBriefWorkers(client, config, { checkpoint })));
} else {
  await run();
}

async function run() {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Run this workflow interactively");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });

  try {
    const options = {
      ...config,
      async approve(request) {
        console.error(display(request));
        const action = request.retries
          ? "authorize " + request.retries.length + " paid worker replacement(s) and resume the plan"
          : request.phase === "plan" ? "start workers" : "write the report to stdout";
        return await prompt.question("Type yes to " + action + ": ") === "yes";
      },
    };
    const result = checkpoint
      ? await runCheckpointedBrief(client, options, {
        checkpoint, resume: mode !== "--checkpoint", retryWorkers: mode === "--retry" ? extra : undefined,
      })
      : await runBrief(client, options);
    console.error(display({ status: result.status, sessions: result.sessions }));
    if (result.status === "completed" && bundle) {
      const evidence = createBriefEvidence(result, config);
      console.error("Brief SHA-256", evidence.digest);
      console.log(display(evidence));
    } else if (result.status === "completed") console.log(display(result.sections));
    else {
      if (result.status === "review_failed") console.error(display(result.reason));
      if (result.status === "worker_failed") console.error(display(result.failures));
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(display({ message: error.message, sessions: error.sessions }));
    process.exitCode = 1;
  } finally {
    prompt.close();
  }
}

// Escape terminal controls and bidirectional formatting in model-supplied text.
function display(value) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu,
    ch => ch.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}
