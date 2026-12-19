// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const { messages, council } = ctx.input as { messages: { text: string }[]; council: { phase: string } };
    if (council.phase !== "vote" || messages.length !== 1) throw new Error("Expected one proposal");
    const { canary, replicas, limit } = JSON.parse(messages[0].text);
    if (![canary, replicas, limit].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000)
        || !replicas || limit > 100) throw new Error("Invalid exposure limit");
    const maximum = Math.floor(replicas * limit / 100);
    return {
      vote: canary > 0 && canary <= maximum ? "support" : "challenge",
      reason: JSON.stringify({ maximum, constraint: "exposure percentage" }),
    };
  },
});
