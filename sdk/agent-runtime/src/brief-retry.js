// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { isDeepStrictEqual } from "node:util";
import { digest } from "./workflow-plan.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const replaceable = new Set(["failed", "expired"]);
const limit = 3;

export function validateHistory(job) {
  if (job.history === undefined) return;
  if (!Array.isArray(job.history) || job.history.length >= limit) throw new Error("invalid retry history");
  const ids = new Set([job.sessionId]);
  for (const attempt of job.history) {
    if (typeof attempt?.sessionId !== "string" || !uuid.test(attempt.sessionId) ||
        ids.has(attempt.sessionId) || !replaceable.has(attempt.status)) {
      throw new Error("invalid retry history entry");
    }
    ids.add(attempt.sessionId);
  }
}

export function historyFor(job) {
  return (job.history ?? []).map(({ sessionId, status }) => ({ sessionId, status }));
}

export function requestId(state, job) {
  const index = job.history?.length ?? 0;
  const base = "brief:" + state.runId + ":" + job.id;
  // Keep first-attempt IDs compatible with checkpoints written before retries.
  return index ? base + ":" + (index + 1) : base;
}

export function checkSession(state, job, session, request) {
  if (typeof session.id !== "string" || !uuid.test(session.id) ||
      (job.sessionId && job.sessionId !== session.id) || session.agent !== request.agent ||
      !isDeepStrictEqual(session.input, request.input) || session.parent_session_id != null ||
      session.request_id !== requestId(state, job) || (request.user_id && request.user_id !== session.user_id) ||
      job.history?.some(attempt => attempt.sessionId === session.id)) {
    throw new Error("brief session identity mismatch");
  }
}

function eligibility(job, status) {
  if (job.status === "completed") return "retained";
  if (!job.sessionId) return "unconfirmed";
  if (!replaceable.has(status)) return "resume_only";
  if ((job.history?.length ?? 0) + 1 >= limit) return "exhausted";
  return "eligible";
}

// Restore only the fields the original worker request would have contained.
// Compare its digest to the checkpoint before disclosing a source ID.
export async function inspectWorkers(client, state, config, signal, selected) {
  const { objective, names, docs, user_id } = config;
  const rows = [];
  const seen = new Set();
  for (const job of state.jobs) {
    if (job.agent !== names.worker || (selected && !selected.has(job.sessionId))) continue;
    signal?.throwIfAborted();
    let source, status;
    if (job.sessionId) {
      const session = await client.sessions.get(job.sessionId);
      signal?.throwIfAborted();
      const doc = docs.find(item => item.id === session.input?.source?.id);
      if (!doc || seen.has(doc.id)) throw new Error("unknown or duplicate worker source");
      const input = { objective, question: session.input.question, source: doc };
      const request = { agent: names.worker, ...(user_id === undefined ? {} : { user_id }), input };
      if (digest(request) !== job.id) throw new Error("worker request changed");
      checkSession(state, job, session, request);
      source = doc.id;
      seen.add(source);
      status = session.status;
    }
    rows.push({
      source, sessionId: job.sessionId, status: status ?? "unknown",
      eligibility: eligibility(job, status), attempt: 1 + (job.history?.length ?? 0),
      history: historyFor(job),
    });
  }
  return rows;
}

export function retrySelection(ids, resume) {
  if (ids === undefined) return new Set();
  if (!resume || !Array.isArray(ids) || !ids.length || ids.length > 8 ||
      new Set(ids).size !== ids.length ||
      Array.from(ids).some(id => typeof id !== "string" || !uuid.test(id))) {
    throw new TypeError("retryWorkers requires resume and one to eight distinct session UUIDs");
  }
  return new Set(ids);
}

export async function preflight(client, state, config, signal, selected) {
  if (!selected.size) return [];
  const rows = await inspectWorkers(client, state, config, signal, selected);
  if (rows.length !== selected.size || rows.some(row => row.eligibility !== "eligible")) {
    throw new Error("select only current failed or expired worker sessions below the attempt limit");
  }
  return rows;
}

// Called inside the worker pool after plan approval and a second identity check.
// Save the new attempt before POST so a lost response reuses exactly its ID.
export function replaceAttempt(job, session, persist) {
  if (eligibility(job, session.status) !== "eligible") throw new Error("worker no longer eligible");
  job.history = [...historyFor(job), { sessionId: session.id, status: session.status }];
  delete job.sessionId;
  job.status = "starting";
  persist();
}
