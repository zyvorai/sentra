// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const { messages, state } = ctx.input as { state: string; messages: { from: string; text: string }[] };
    const [message] = messages;
    if (messages.length !== 1) throw new Error("Expected one question");
    if (message.from === "swarm-lead") {
      const { budgetSeconds, overheadSeconds } = JSON.parse(message.text);
      return { state: message.text, messages: [{ to: "swarm-copy", text: JSON.stringify({ budgetSeconds, overheadSeconds }) }] };
    }
    if (message.from !== "swarm-copy") throw new Error("Unexpected peer");
    const { transfer } = JSON.parse(message.text);
    const { budgetSeconds, overheadSeconds } = JSON.parse(state);
    const downtime = transfer + overheadSeconds;
    return { messages: [{ to: "swarm-lead", text: JSON.stringify({ downtime, withinBudget: downtime <= budgetSeconds }) }] };
  },
});
