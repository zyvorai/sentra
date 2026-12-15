// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Fabric } from "@zyvor/sentra-agent";
import { MissionReadinessError, preflightMission, MissionBudgetError, analyzeMission, previewMission, runMission, workflowStatus } from "@zyvor/sentra-agent/workflow";

const [command, file, checkpoint, ...extra] = process.argv.slice(2);
const display = value => JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu,
  ch => ch.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));

async function main() {
  if (!file || extra.length) throw Error("Expected status <checkpoint>, preflight <config>, preview|analyze <fixed-plan> or run|resume <config> <checkpoint>");
  if (command === "status" && !checkpoint) return console.log(display(workflowStatus(file)));
  const config = JSON.parse(await readFile(file, "utf8"));
  if (command === "analyze" && !checkpoint) return console.log(display(analyzeMission(config)));
  if (command === "preview" && !checkpoint) return console.log(display(previewMission(config)));
  const api = new Fabric({ baseUrl: process.env.FABRIC_AGENT_URL, token: process.env.FABRIC_AGENT_TOKEN });
  if (command === "preflight" && !checkpoint) {
    const report = await preflightMission(api, config);
    console.log(display(report));
    if (!report.ready) process.exitCode = 4;
    return;
  }
  if (!["run", "resume"].includes(command) || !checkpoint || !process.stdin.isTTY || !process.stderr.isTTY) {
    throw Error("Expected an interactive run or resume with a checkpoint");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const result = await runMission(api, config, {
      checkpoint, resume: command === "resume",
      onProgress: event => console.error(display(event)),
      async approveHandoff(request) {
        console.error(display(request));
        return await prompt.question("Type yes to share these inputs with the worker and reviewer: ") === "yes";
      },
      async approve(decision) {
        console.error(display(decision));
        const action = decision.phase === "plan" ? "dispatch reviewed tasks" : "print these results";
        return await prompt.question("Type yes to " + action + ": ") === "yes";
      },
    });
    console.log(display(result));
    if (result.status !== "completed") process.exitCode = 1;
  } finally {
    prompt.close();
  }
}

main().catch(error => {
  if (error instanceof MissionReadinessError) {
    console.error(display(error.report));
    process.exitCode = 4;
    return;
  }
  console.error(display({ error: error.message }));
  process.exitCode = error instanceof MissionBudgetError ? 3 : 2;
});
