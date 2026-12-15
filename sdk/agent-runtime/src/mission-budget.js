// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { rates } from "./audit-usage.js";
import { collectMissionUsage } from "./mission-usage.js";

export function validateSpend(spend) {
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!spend || Object.keys(spend).some(k => !["limitMicros", "reserveMicros", "priceFile"].includes(k)) ||
      !positive(spend.limitMicros) || !positive(spend.reserveMicros) ||
      spend.reserveMicros > spend.limitMicros ||
      typeof spend.priceFile?.currency !== "string" || !/^[A-Z]{3}$/.test(spend.priceFile.currency) ||
      !rates(spend.priceFile).size) throw new TypeError("invalid mission spending policy");
}

export class MissionBudgetError extends Error {
  constructor(reason) {
    super("mission spending paused: " + reason);
    this.name = "MissionBudgetError";
    this.reason = reason;
  }
}

export function sessionCharge(row) {
  if (row.issues.length || row.usage.failed || !(row.usage.calls || row.usage.cacheHits)) {
    throw new MissionBudgetError("incomplete_audit");
  }
  const amount = Math.ceil(row.usage.knownCost * 1_000_000);
  if (!Number.isSafeInteger(amount)) throw new MissionBudgetError("cost_overflow");
  return amount;
}

// Only one writer owns the checkpoint. Reserve synchronously before yielding
// to another task. Never trust dashboard totals as authorization on restart.
export async function missionBudget(client, config, state, signal, monitor) {
  const { limitMicros, reserveMicros, priceFile } = config.spend;
  const held = new Set(), billed = new Set(), active = new Map();
  let spentMicros = 0, stopped;
  function publish() {
    monitor.spend({ currency: priceFile.currency, limitMicros, reserveMicros,
      spentMicros, reservedMicros: held.size * reserveMicros, reason: stopped ?? null });
  }
  function pause(reason) {
    stopped ??= reason;
    publish();
    throw new MissionBudgetError(stopped);
  }
  async function settle(job) {
    if (billed.has(job.id)) return;
    const report = await collectMissionUsage(client, { ...state, jobs: [job] }, config, { priceFile, signal });
    signal.throwIfAborted();
    let amount;
    try {
      amount = sessionCharge(report.sessions[0]);
    } catch (error) {
      if (error instanceof MissionBudgetError) pause(error.reason);
      throw error;
    }
    if (!Number.isSafeInteger(spentMicros + amount)) pause("cost_overflow");
    spentMicros += amount;
    billed.add(job.id);
    held.delete(job.id);
    publish();
  }

  const sessionIds = new Set();
  for (const job of state.jobs) {
    if (job.sessionId && sessionIds.has(job.sessionId)) throw new Error("duplicate mission session");
    if (job.sessionId) sessionIds.add(job.sessionId);
    if (["starting", "running"].includes(job.status)) held.add(job.id);
  }
  if (!Number.isSafeInteger(held.size * reserveMicros)) pause("cost_overflow");
  for (const job of state.jobs) {
    if (!held.has(job.id)) await settle(job);
  }
  publish();

  return async function admit(id, execute) {
    // Existing reservations include ambiguous POSTs. Reuse the original
    // request ID, even when the prior response was lost.
    while (!held.has(id) && !billed.has(id)) {
      signal.throwIfAborted();
      if (stopped) throw new MissionBudgetError(stopped);
      if (limitMicros - spentMicros - held.size * reserveMicros >= reserveMicros) {
        held.add(id);
        publish();
        break;
      }
      if (!active.size) pause(spentMicros >= limitMicros ? "limit_reached" : "insufficient_reserve");
      await Promise.race(active.values());
    }
    signal.throwIfAborted();
    if (stopped) throw new MissionBudgetError(stopped);
    const previous = state.jobs.find(item => item.id === id);
    if (previous?.status === "starting" && spentMicros >= limitMicros) pause("limit_reached");
    let notify;
    active.set(id, new Promise(resolve => { notify = resolve; }));
    try {
      try {
        return await execute();
      } finally {
        const job = state.jobs.find(item => item.id === id);
        if (!signal.aborted && job && !["starting", "running"].includes(job.status)) await settle(job);
      }
    } catch (error) {
      // An unresolved session or audit cannot release funds to a waiter.
      if (!billed.has(id)) stopped ??= "incomplete_audit";
      throw error;
    } finally {
      active.delete(id);
      notify();
    }
  };
}
