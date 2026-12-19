// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

// Compare hypothetical transfer plans. No infrastructure changes.
export default defineAgent({
  async run(ctx) {
    const { dispatch, messages, state } = ctx.input as {
      dispatch: { phase: string; selected: string | null };
      messages: { from: string | null; text: string }[];
      state: string | null;
    };
    if (dispatch.phase === "brief" && messages.length === 1 && messages[0].from === null) {
      const { sizeGiB, windowSeconds } = JSON.parse(messages[0].text);
      if (![sizeGiB, windowSeconds].every(n => Number.isSafeInteger(n) && n > 0 && n <= 86400)) {
        throw new Error("Invalid transfer assumptions");
      }
      return { brief: JSON.stringify({ sizeGiB }), state: JSON.stringify({ sizeGiB, windowSeconds }) };
    }
    if (dispatch.phase === "award" && dispatch.selected && state) {
      const winner = messages.find(m => m.from === dispatch.selected);
      if (!winner || JSON.parse(winner.text).status !== "eligible") throw new Error("Missing award");
      return { assignment: state };
    }
    // Rebuild from the original result. Never execute reviewer-supplied instructions.
    const initial = dispatch.phase === "review" && messages.length === 1
      && messages[0].from === dispatch.selected;
    const revision = dispatch.phase === "revise" && messages.length > 0 && state !== null;
    if (dispatch.selected && (initial || revision)) {
      const { seconds, fits } = JSON.parse(initial ? messages[0].text : state!);
      if (!Number.isSafeInteger(seconds) || seconds < 1 || typeof fits !== "boolean") {
        throw new Error("Invalid plan");
      }
      return { final: `${dispatch.selected} estimates ${seconds} s. ${fits ? "Fits window." : "Hold."}` };
    }
    throw new Error("Unexpected dispatch phase");
  },
});
