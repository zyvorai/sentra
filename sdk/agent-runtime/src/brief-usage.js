// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";
import { requestId } from "./brief-retry.js";
import { collectAuditUsage } from "./audit-usage.js";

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

export function collectUsage(client, state, config, settings) {
  return collectAuditUsage(client, state.runId, attempts(state, config.names),
    (session, entry) => assertIdentity(session, entry, config), settings);
}
