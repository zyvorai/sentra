// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Fabric } from "@zyvor/sentra-agent";
import { runBrief } from "@zyvor/sentra-agent/team";

if (!process.stdin.isTTY || !process.stderr.isTTY || !process.argv[2]) {
  throw new Error("Run interactively with node examples/brief.mjs <input.json>");
}
const { objective, sources } = JSON.parse(await readFile(process.argv[2], "utf8"));
const client = new Fabric({ baseUrl: process.env.FABRIC_AGENT_URL, token: process.env.FABRIC_AGENT_TOKEN });
const prompt = createInterface({ input: process.stdin, output: process.stderr });

// Escape terminal controls and bidirectional formatting in model-supplied text.
function display(value) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\u007f-\u009f]/gu,
    ch => "\\u{" + ch.codePointAt(0).toString(16) + "}");
}

try {
  const result = await runBrief(client, {
    objective, sources,
    user_id: process.env.FABRIC_USER_ID,
    async approve(request) {
      console.error(display(request));
      const action = request.phase === "plan" ? "start workers" : "write the report to stdout";
      return await prompt.question("Type yes to " + action + ": ") === "yes";
    },
  });
  console.error(display({ status: result.status, sessions: result.sessions }));
  if (result.status === "completed") console.log(display(result.sections));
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
