// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Sentra } from "@zyvor/sentra-agent";
import { readMissionDecisions, runReviewedMission, summarizeMissionDecisions } from "@zyvor/sentra-agent/review";

const [command, ...args] = process.argv.slice(2);
const display = data => JSON.stringify(data, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu,
  ch => ch.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

async function main() {
  if (command === "summary") return summarizeMissionDecisions(args);
  if (command === "history" && args.length >= 1 && args.length <= 2) {
    return readMissionDecisions(args[0], { expectedHead: args[1] });
  }
  const [file, checkpoint, operator, expectedHead, ...extra] = args;
  if (!["run", "resume"].includes(command) || !operator || extra.length ||
      !process.stdin.isTTY || !process.stderr.isTTY) {
    throw Error("Expected history <checkpoint> [hash], summary <checkpoints...> or interactive run|resume <config> <checkpoint> <operator> [hash]");
  }
  const config = JSON.parse(await readFile(file, "utf8"));
  const client = new Sentra({ baseUrl: process.env.SENTRA_AGENT_URL, token: process.env.SENTRA_AGENT_TOKEN });
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  async function ask(request, action) {
    console.error(display(request));
    return await prompt.question("Type yes to " + action + ": ") === "yes";
  }
  try {
    const result = await runReviewedMission(client, config, {
      checkpoint, operator, expectedHead, resume: command === "resume",
      approve: request => ask(request, request.phase === "plan" ? "dispatch tasks" : "print results"),
      approveHandoff: request => ask(request, "share these inputs with the worker and reviewer"),
    });
    console.error(display({ head: readMissionDecisions(checkpoint).head }));
    if (result.status !== "completed") process.exitCode = 1;
    return result;
  } finally {
    prompt.close();
  }
}

main().then(result => console.log(display(result))).catch(error => {
  console.error(display({ error: error.message }));
  process.exitCode = 2;
});
