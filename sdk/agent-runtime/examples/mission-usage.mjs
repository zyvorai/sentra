// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { Fabric } from "@zyvor/sentra-agent";
import { missionUsage } from "@zyvor/sentra-agent/workflow";

const [file, checkpoint, prices, amount, ...extra] = process.argv.slice(2);
const json = async path => JSON.parse(await readFile(path, "utf8"));

async function main() {
  if (!file || !checkpoint || extra.length ||
      (amount !== undefined && !/^\d+(?:\.\d+)?$/.test(amount))) {
    throw Error("Expected <config> <checkpoint> [prices.json [budget]]");
  }
  const api = new Fabric({ baseUrl: process.env.FABRIC_AGENT_URL, token: process.env.FABRIC_AGENT_TOKEN });
  const report = await missionUsage(api, await json(file), {
    checkpoint, priceFile: prices ? await json(prices) : undefined,
    budget: amount === undefined ? undefined : Number(amount),
  });
  console.log(JSON.stringify(report, null, 2));
  if (report.budget?.state === "reached") process.exitCode = 3;
  else if (report.partial) process.exitCode = 4;
}

main().catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 2;
});
