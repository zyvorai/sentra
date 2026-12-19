// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent({
  async run(ctx) {
    const { messages, council } = ctx.input as { messages: { text: string }[]; council: { phase: string } };
    if (council.phase !== "vote" || messages.length !== 1) throw new Error("Expected one proposal");
    const { canary, spare } = JSON.parse(messages[0].text);
    if (![canary, spare].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid capacity");
    return {
      vote: canary > 0 && canary <= spare ? "support" : "challenge",
      reason: JSON.stringify({ maximum: spare, constraint: "spare replicas" }),
    };
  },
});
