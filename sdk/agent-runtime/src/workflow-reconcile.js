// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";

function compatible(session, request, pin) {
  if (typeof session.id !== "string" || !session.id || session.parent_session_id != null ||
      session.shadow || !isDeepStrictEqual(session.input, request.input ?? null) ||
      (session.start_policy ?? "prefer-warm") !== (request.start_policy ?? "prefer-warm") ||
      (request.user_id !== undefined && request.user_id !== session.user_id) ||
      (pin && session.agent_version !== pin.slice(0, 12))) return false;
  if (request.ttl_seconds !== undefined) {
    return Date.parse(session.expires_at) - Date.parse(session.created_at) === request.ttl_seconds * 1000;
  }
  return true;
}

// Only unresolved jobs need a remote match. Completed results remain local
// even when the runtime has already pruned the original session.
export function inspectInventory(plan, state, inventory, requestFor) {
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const byRequest = new Map();
  const counts = new Map();
  for (const session of inventory) {
    if (!session || typeof session.id !== "string" || !session.id || typeof session.agent !== "string") {
      throw new Error("invalid session inventory");
    }
    counts.set(session.id, (counts.get(session.id) ?? 0) + 1);
    if (!session.request_id) continue;
    const key = JSON.stringify([session.agent, session.request_id]);
    if (!byRequest.has(key)) byRequest.set(key, []);
    byRequest.get(key).push(session);
  }
  const reserved = new Set(state.jobs.map(job => job.sessionId).filter(Boolean));
  const rows = plan.steps.map(step => {
    const job = jobs.get(step.id);
    const row = { id: step.id, agent: step.agent, status: job.status };
    if (!["queued", "starting", "running"].includes(job.status)) return { ...row, action: "local" };
    const request = requestFor(step, jobs, state.runId);
    const matches = byRequest.get(JSON.stringify([step.agent, request.request_id])) ?? [];
    if (job.status === "queued") {
      return { ...row, action: matches.length || job.sessionId ? "conflict" : "queued" };
    }
    if (!step.needs.every(id => jobs.get(id).status === "completed")) return { ...row, action: "conflict" };
    if (!matches.length) return { ...row, action: "missing" };
    const [session] = matches;
    if (matches.length !== 1 || counts.get(session.id) !== 1 ||
        (job.sessionId ? job.sessionId !== session.id : reserved.has(session.id)) ||
        !compatible(session, request, plan.digests?.[step.agent])) {
      return { ...row, action: "conflict" };
    }
    return { ...row, action: job.sessionId ? "confirmed" : "attach", sessionId: session.id };
  });
  const ready = rows.every(row => row.action !== "missing" && row.action !== "conflict");
  return { runId: state.runId, ready, applied: false, rows };
}
