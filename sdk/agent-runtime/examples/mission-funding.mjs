// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Fabric } from "@zyvor/sentra-agent";
import { reviewMissionFunding } from "@zyvor/sentra-agent/workflow";

const [command, current, proposed, checkpoint, ...extra] = process.argv.slice(2);
const json = async path => JSON.parse(await readFile(path, "utf8"));

async function main() {
  if (!["preview", "apply"].includes(command) || !checkpoint || extra.length) {
    throw Error("Expected preview|apply <current.json> <proposed.json> <checkpoint>");
  }
  const api = new Fabric({ baseUrl: process.env.FABRIC_AGENT_URL, token: process.env.FABRIC_AGENT_TOKEN });
  const options = { checkpoint };
  if (command === "apply") {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error("Interactive approval required");
    options.approve = async proposal => {
      console.error(JSON.stringify(proposal, null, 2));
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await prompt.question("Enter the proposed total limit in micro-units to approve: ") === String(proposal.toMicros);
      } finally {
        prompt.close();
      }
    };
  }
  const result = await reviewMissionFunding(api, await json(current), await json(proposed), options);
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "declined") process.exitCode = 1;
  if (result.shortfallMicros) process.exitCode = 3;
}

main().catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 2;
});
