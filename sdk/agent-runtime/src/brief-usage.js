// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";
import { requestId } from "./brief-retry.js";

const limit = 500;
const terminal = new Set(["completed", "failed", "expired", "cancelled"]);

function amount(value) {
  if (!Number.isFinite(value) || value < 0) throw new TypeError("invalid price or budget");
  return value;
}

function rates(card) {
  if (!card || typeof card !== "object" || Array.isArray(card) ||
      (card.currency !== undefined && typeof card.currency !== "string")) {
    throw new TypeError("invalid price file");
  }
  const { prices = {} } = card;
  if (!prices || typeof prices !== "object" || Array.isArray(prices)) throw new TypeError("invalid prices");
  const table = new Map();
  for (const [model, rate] of Object.entries(prices)) {
    if (!model.trim()) throw new TypeError("missing model ID");
    table.set(model, {
      input: amount(rate.input_per_mtok),
      output: amount(rate.output_per_mtok),
    });
  }
  return table;
}

function counters() {
  return {
    calls: 0, failed: 0, cacheHits: 0, failovers: 0, refusals: 0,
    promptTokens: 0, completionTokens: 0, missingUsage: 0, missingPrice: 0, knownCost: 0,
  };
}

function add(target, delta) {
  for (const key of Object.keys(delta)) {
    target[key] += delta[key];
    if (key === "knownCost") amount(target[key]);
    else if (!Number.isSafeInteger(target[key])) throw new RangeError("usage counter overflow");
  }
}

function usageEvent(row, table) {
  if (row.action === "model.cache_hit" && row.phase === "performed") return { cacheHits: 1 };
  if (row.action === "model.failover") return { failovers: 1 };
  if (row.action === "model.budget_refused" && row.phase === "denied") return { refusals: 1 };
  if (row.action !== "model.call") return;
  if (row.phase === "failed") return { failed: 1 };
  if (row.phase !== "performed") return;

  const { prompt_tokens: input, completion_tokens: output, model } = row.detail ?? {};
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const rate = table.get(model);
  const delta = { calls: 1 };
  if (valid(input)) delta.promptTokens = input;
  if (valid(output)) delta.completionTokens = output;
  if (!valid(input) || !valid(output)) delta.missingUsage = 1;
  if (!rate) delta.missingPrice = 1;
  if (rate && !delta.missingUsage) {
    delta.knownCost = (input * rate.input + output * rate.output) / 1_000_000;
  }
  return delta;
}

// Expand history in attempt order. Derive prior request IDs using the same
// convention as the retry writer, including the unsuffixed first attempt.
function attempts(state, names) {
  const roleByName = new Map(Object.entries(names).map(([role, name]) => [name, role]));
  const ids = new Set();
  const rows = [];
  for (const job of state.jobs) {
    const role = roleByName.get(job.agent);
    const history = job.history ?? [];
    if (!role || (history.length && role !== "worker")) throw new Error("invalid checkpoint role");
    for (const [i, attempt] of [...history, job].entries()) {
      const { sessionId } = attempt;
      if (sessionId && ids.has(sessionId)) throw new Error("duplicate checkpoint session");
      if (sessionId) ids.add(sessionId);
      const key = requestId(state, { ...job, history: history.slice(0, i) });
      rows.push({ role, agent: job.agent, sessionId, requestId: key, attempt: i + 1,
        previous: i < history.length, priorStatus: i < history.length ? attempt.status : undefined });
    }
  }
  return rows;
}

function assertIdentity(session, entry, config) {
  if (session.id !== entry.sessionId || session.agent !== entry.agent ||
      session.request_id !== entry.requestId || session.parent_session_id != null ||
      (config.user_id !== undefined && session.user_id !== config.user_id) ||
      (entry.previous && entry.priorStatus !== session.status)) {
    throw new Error("usage session identity mismatch");
  }
  if (entry.role === "worker") {
    const doc = config.docs.find(item => item.id === session.input?.source?.id);
    if (!doc || !isDeepStrictEqual(doc, session.input.source)) throw new Error("worker source mismatch");
  }
}

function accumulate(view, row, models, table) {
  if (view?.chain?.chain_ok !== true || !Array.isArray(view.items) || view.items.length > limit) {
    throw new Error("unverified session audit");
  }
  if (view.items.length === limit) row.issues.push("window_limit");
  if (!view.items.length) row.issues.push("empty_audit");
  const seen = new Set();
  for (const event of view.items) {
    if (event.session_id !== row.sessionId || !Number.isSafeInteger(event.seq) ||
        event.seq < 0 || seen.has(event.seq)) throw new Error("ambiguous session audit");
    seen.add(event.seq);
    const delta = usageEvent(event, table);
    if (!delta) continue;
    add(row.usage, delta);
    const model = typeof event.detail?.model === "string" ? event.detail.model : null;
    if (!models.has(model)) models.set(model, counters());
    add(models.get(model), delta);
  }
  if (row.usage.missingUsage) row.issues.push("missing_tokens");
  if (row.usage.missingPrice) row.issues.push("missing_price");
}

export async function collectUsage(client, state, config, { priceFile = {}, budget, signal }) {
  const table = rates(priceFile);
  const currency = priceFile.currency ?? "";
  if (budget !== undefined) amount(budget);
  const sessions = [], roles = new Map(), models = new Map();
  const totals = counters(), replacements = counters();
  // Sequential snapshots keep journal verification load bounded. Never request
  // the full audit export or fetch the session's result stream.
  for (const entry of attempts(state, config.names)) {
    signal?.throwIfAborted();
    const { role, sessionId, attempt, previous } = entry;
    const row = { role, sessionId, attempt, previous, usage: counters(), issues: [] };
    sessions.push(row);
    if (!roles.has(role)) roles.set(role, counters());
    if (!sessionId) {
      row.issues.push("unconfirmed");
      continue;
    }
    let session, view;
    try {
      session = await client.sessions.get(sessionId);
      signal?.throwIfAborted();
      assertIdentity(session, entry, config);
      row.status = session.status;
      if (!terminal.has(session.status)) row.issues.push("active");
      view = await client.evidence.audit({ sessionId, limit });
    } catch (error) {
      signal?.throwIfAborted();
      if (error.status !== 404) throw error;
      row.issues.push("unavailable");
      continue;
    }
    signal?.throwIfAborted();
    accumulate(view, row, models, table);
    add(totals, row.usage);
    add(roles.get(role), row.usage);
    if (attempt > 1) add(replacements, row.usage);
  }
  const partial = sessions.length === 0 || sessions.some(row => row.issues.length);
  const report = {
    runId: state.runId, currency, partial, totals, replacements, sessions,
    roles: Array.from(roles, ([role, usage]) => ({ role, usage })),
    models: Array.from(models, ([model, usage]) => ({ model, usage })),
  };
  if (budget !== undefined) {
    report.budget = {
      limit: budget,
      state: totals.knownCost >= budget ? "reached" : partial ? "unknown" : "below",
      remaining: partial ? null : Math.max(0, budget - totals.knownCost),
    };
  }
  return report;
}
