// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const { messages, state } = ctx.input as { state: string; messages: { from: string; text: string }[] };
    const [message] = messages;
    if (messages.length !== 1) throw new Error("Expected one question");
    if (message.from === "swarm-lead") {
      const { remainingMiB, rateMiBs } = JSON.parse(message.text);
      const transfer = Math.ceil(remainingMiB / rateMiBs);
      // Ask the other specialist directly. Keep the estimate for our next turn.
      return { state: String(transfer), messages: [{ to: "swarm-gate", text: JSON.stringify({ transfer }) }] };
    }
    if (message.from !== "swarm-gate") throw new Error("Unexpected peer");
    const transfer = Number(state);
    const { budgetSeconds, overheadSeconds } = JSON.parse(message.text);
    const available = budgetSeconds - overheadSeconds;
    return { messages: [{ to: "swarm-lead", text: JSON.stringify({ transfer, fits: transfer <= available }) }] };
  },
});
