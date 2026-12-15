// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";
import { sessionCharge } from "./mission-budget.js";
import { collectMissionUsage } from "./mission-usage.js";
import { readState, save } from "./workflow-store.js";

function requireFunding(condition, message) {
  if (!condition) throw new Error(message);
}

// Checkpoint history is display-only. Rebuild the balance from session
// audits for every decision and never expose arbitrary checkpoint fields.
export function fundingHistory(state, currentLimit) {
  const history = state.funding === undefined ? [] : state.funding;
  const invalid = "invalid mission funding history";
  requireFunding(Array.isArray(history) && history.length <= 257, invalid);
  return history.map((entry, index) => {
    const { fromMicros, toMicros, spentMicros, sessions, approvedAt } = entry;
    requireFunding([fromMicros, toMicros, spentMicros, sessions].every(Number.isSafeInteger) &&
      fromMicros > 0 && toMicros > fromMicros && spentMicros >= 0 && spentMicros < toMicros &&
      sessions > 0 && sessions <= state.jobs.length &&
      (index === 0 || history[index - 1].toMicros === fromMicros) &&
      (index !== history.length - 1 || toMicros === currentLimit) &&
      typeof approvedAt === "string" && Number.isFinite(Date.parse(approvedAt)), invalid);
    return { fromMicros, toMicros, spentMicros, sessions, approvedAt: new Date(approvedAt).toISOString() };
  });
}

async function balance(client, state, config, signal) {
  const { sessions } = await collectMissionUsage(client, state, config, {
    priceFile: config.spend.priceFile, signal,
  });
  let sum = 0;
  for (const row of sessions) {
    sum += sessionCharge(row);
    requireFunding(Number.isSafeInteger(sum), "mission charge overflow");
  }
  return sum;
}

export async function reviewFunding(client, state, path, config, toMicros, fingerprint, approve, signal) {
  const { limitMicros: fromMicros, reserveMicros, priceFile } = config.spend;
  const monitor = state.monitor;
  requireFunding(monitor?.phase === "budget_paused" &&
    ["limit_reached", "insufficient_reserve"].includes(monitor.spend?.reason) &&
    monitor.spend.limitMicros === fromMicros && state.jobs.length > 0,
  "expected a mission paused for insufficient funds");
  const history = fundingHistory(state, fromMicros);
  requireFunding(history.length < 257, "mission funding history full");
  const spentMicros = await balance(client, state, config, signal);
  const minimumMicros = spentMicros + reserveMicros;
  requireFunding(Number.isSafeInteger(minimumMicros), "mission charge overflow");
  requireFunding(minimumMicros > fromMicros, "current limit already covers another session");
  const proposal = {
    runId: state.runId, currency: priceFile.currency, fromMicros, toMicros,
    increaseMicros: toMicros - fromMicros, spentMicros, reserveMicros, minimumMicros,
    sessions: state.jobs.length, availableReservations: Math.max(0, Math.floor((toMicros - spentMicros) / reserveMicros)),
    shortfallMicros: Math.max(0, minimumMicros - toMicros),
  };
  signal?.throwIfAborted();
  if (!approve) return { ...proposal, status: "preview" };
  requireFunding(!proposal.shortfallMicros, "proposed limit cannot cover another reservation");
  const accepted = await approve(structuredClone(proposal));
  signal?.throwIfAborted();
  if (accepted !== true) return { ...proposal, status: "declined" };

  // Approval may have taken minutes. Recheck the quoted amount and the
  // original checkpoint under the same writer lock before rebinding it.
  requireFunding(await balance(client, state, config, signal) === spentMicros, "mission charges changed during review");
  signal?.throwIfAborted();
  requireFunding(isDeepStrictEqual(readState(path), state), "mission checkpoint changed during review");
  const approvedAt = new Date().toISOString();
  state.funding = [...history, { fromMicros, toMicros, spentMicros, sessions: state.jobs.length, approvedAt }];
  state.fingerprint = fingerprint;
  monitor.phase = "funded";
  monitor.updatedAt = approvedAt;
  monitor.spend = { currency: priceFile.currency, limitMicros: toMicros, reserveMicros,
    spentMicros, reservedMicros: 0, reason: null };
  save(path, state);
  return { ...proposal, status: "approved" };
}
