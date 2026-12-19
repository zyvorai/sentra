// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

// Recompute the example transfer independently from the original task.
export default defineAgent({
  async run(ctx) {
    const { dispatch, messages, leader } = ctx.input as {
      dispatch: { phase: string; selected: string; policy: { verification: { revisions?: number } } };
      messages: { from: string; text: string }[];
      leader: string;
    };
    const reject = (reason: string) => ({ verdict: "reject", reason });
    if (dispatch.phase !== "verify" || messages.length !== 4 || messages.some(m => m.from !== leader)) {
      return reject("Unexpected evidence envelope");
    }
    const rate = dispatch.selected === "dispatch-express" ? 512
      : dispatch.selected === "dispatch-economy" ? 128 : 0;
    if (!rate) return { verdict: "abstain", reason: "Unknown transfer model" };
    try {
      const [task, assignment, result] = messages.slice(0, 3).map(m => JSON.parse(m.text));
      const { sizeGiB, windowSeconds } = task;
      if (![sizeGiB, windowSeconds].every(n => Number.isSafeInteger(n) && n > 0 && n <= 86400)) {
        return reject("Invalid transfer assumptions");
      }
      if (assignment.sizeGiB !== sizeGiB || assignment.windowSeconds !== windowSeconds) {
        return reject("Assignment changed the transfer assumptions");
      }
      const seconds = Math.ceil(sizeGiB * 1024 / rate);
      const fits = seconds <= windowSeconds;
      if (result.seconds !== seconds || result.fits !== fits) return reject("Incorrect worker calculation");
      const expected = `${dispatch.selected} estimates ${seconds} s. ${fits ? "Fits window." : "Hold."}`;
      if (messages[3].text !== expected) {
        const reason = "Leader summary differs from calculation";
        return dispatch.policy.verification.revisions ? { verdict: "revise", reason } : reject(reason);
      }
      return { verdict: "approve", reason: "Transfer duration and window match" };
    } catch {
      return reject("Unreadable evidence");
    }
  },
});
