// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile, writeFile } from "node:fs/promises";
import { missionFleet, renderMissionFleet } from "@zyvor/sentra-agent/workflow";

async function main() {
  const [command, ...paths] = process.argv.slice(2);
  const target = command === "export" || command === "check" ? paths.shift() : undefined;
  if (!["inspect", "check", "export"].includes(command) || !paths.length) {
    throw Error("Expected inspect <checkpoints...>, check <policy.json> <checkpoints...> or export <new.html> <checkpoints...>");
  }
  if (command === "export") {
    await writeFile(target, renderMissionFleet(paths), { flag: "wx", mode: 0o600 });
    return;
  }
  const options = command === "check" ? JSON.parse(await readFile(target, "utf8")) : {};
  if (command === "check" && (!options?.thresholds || !Object.keys(options.thresholds).length ||
      Object.hasOwn(options, "now"))) throw Error("Expected thresholds and an optional staleAfterMs");
  const report = missionFleet(paths, options);
  console.log(JSON.stringify(report, null, 2));
  if (report.violations.length) process.exitCode = 3;
}

main().catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 2;
});
