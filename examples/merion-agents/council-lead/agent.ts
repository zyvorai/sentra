// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

// A deterministic canary planner. No deployment operations.
export default defineAgent({
  async run(ctx) {
    const { council, messages, state } = ctx.input as {
      council: { phase: string; revision: number };
      messages: { from: string | null; text: string }[];
      state: string | null;
    };
    if (council.phase !== "propose") throw new Error("Expected proposal phase");
    if (council.revision === 0) {
      if (messages.length !== 1 || messages[0].from !== null) throw new Error("Expected operator task");
      const { replicas, spare, canary, limit } = JSON.parse(messages[0].text);
      if (![replicas, spare, canary, limit].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100000)
        || !replicas || !canary || canary > replicas || limit > 100) throw new Error("Invalid rollout assumptions");
      return { proposal: JSON.stringify({ replicas, spare, canary, limit }) };
    }
    if (!state) throw new Error("Missing previous proposal");
    const prior = JSON.parse(state);
    let canary = prior.canary;
    for (const message of messages) {
      const ballot = JSON.parse(message.text);
      if (ballot.vote !== "challenge") continue;
      const { maximum } = JSON.parse(ballot.reason);
      if (!Number.isSafeInteger(maximum) || maximum < 0) throw new Error("Invalid reviewer bound");
      canary = Math.min(canary, maximum);
    }
    // Zero is an explicit hold proposal. Reviewers must not support it.
    return { proposal: JSON.stringify({ ...prior, canary }) };
  },
});
