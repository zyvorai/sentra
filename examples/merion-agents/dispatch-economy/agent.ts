// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

// Fixed simulation rates in MiB/s and cost units per GiB.
const rate = 128;
const price = 1;

export default defineAgent({
  async run(ctx) {
    const { agent, dispatch, leader, messages } = ctx.input as {
      agent: string;
      dispatch: { phase: string; selected: string | null };
      leader: string;
      messages: { from: string; text: string }[];
    };
    if (messages.length !== 1 || messages[0].from !== leader) throw new Error("Expected leader");
    const { sizeGiB, windowSeconds } = JSON.parse(messages[0].text);
    if (!Number.isSafeInteger(sizeGiB) || sizeGiB < 1 || sizeGiB > 86400) throw new Error("Invalid size");
    const seconds = Math.ceil(sizeGiB * 1024 / rate);
    if (dispatch.phase === "quote") {
      if (seconds > 86400) return { decline: true };
      return { quote: { cost: sizeGiB * price, seconds } };
    }
    if (dispatch.phase !== "work" || dispatch.selected !== agent
      || !Number.isSafeInteger(windowSeconds) || windowSeconds < 1) throw new Error("Invalid assignment");
    return { result: JSON.stringify({ seconds, fits: seconds <= windowSeconds }) };
  },
});
