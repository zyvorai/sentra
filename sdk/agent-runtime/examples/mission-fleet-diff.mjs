// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile, writeFile } from "node:fs/promises";
import { captureMissionFleet, compareMissionFleet } from "@zyvor/sentra-agent/workflow";

const json = async file => JSON.parse(await readFile(file, "utf8"));

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "capture") {
    const options = {};
    if (args[0] === "--stale-ms") {
      args.shift();
      options.staleAfterMs = Number(args.shift());
    }
    const [output, ...paths] = args;
    if (!paths.length) throw Error("Expected capture [--stale-ms N] <new.json> <checkpoints...>");
    const snapshot = captureMissionFleet(paths, options);
    await writeFile(output, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return { hash: snapshot.hash, generatedAt: snapshot.generatedAt, missions: snapshot.runs.length };
  }
  if (!["diff", "gate"].includes(command) || args.length !== (command === "gate" ? 3 : 2)) {
    throw Error("Expected diff <before.json> <after.json> or gate <policy.json> <before.json> <after.json>");
  }
  const policy = command === "gate" ? await json(args.shift()) : {};
  if (command === "gate" && !Object.keys(policy?.thresholds ?? {}).length) throw Error("Expected change thresholds");
  const report = compareMissionFleet(await json(args[0]), await json(args[1]), policy);
  if (report.violations.length) process.exitCode = 3;
  return report;
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 2;
});
