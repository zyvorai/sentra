// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const { round, messages } = ctx.input as {
      round: number; messages: { from: string | null; text: string }[]
    };
    if (round === 1 && messages.length === 1 && messages[0].from === null) {
      const { remainingMiB, rateMiBs, budgetSeconds, overheadSeconds } = JSON.parse(messages[0].text);
      if (![remainingMiB, rateMiBs, budgetSeconds, overheadSeconds].every(
        n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000
      ) || !rateMiBs || !budgetSeconds) throw new Error("Invalid cutover inputs");
      return { messages: [
        { to: "swarm-copy", text: JSON.stringify({ remainingMiB, rateMiBs }) },
        { to: "swarm-gate", text: JSON.stringify({ budgetSeconds, overheadSeconds }) },
      ] };
    }
    const copy = messages.find(m => m.from === "swarm-copy");
    const gate = messages.find(m => m.from === "swarm-gate");
    if (!copy || !gate || messages.length !== 2) throw new Error("Missing specialist");
    const { transfer, fits } = JSON.parse(copy.text);
    const { downtime, withinBudget } = JSON.parse(gate.text);
    if (![transfer, downtime].every(n => Number.isSafeInteger(n) && n >= 0) ||
        downtime < transfer || typeof fits !== "boolean" || fits !== withinBudget) {
      return { final: "Hold for review. The specialists disagree." };
    }
    return { final: (fits ? "Fits the time budget" : "Hold") +
      ". Transfer " + transfer + " s, total downtime " + downtime + " s." };
  },
});
