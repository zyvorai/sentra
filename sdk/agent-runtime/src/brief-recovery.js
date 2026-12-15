// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { checkSession, historyFor, inspectWorkers, preflight, replaceAttempt,
  requestId, retrySelection, validateHistory } from "./brief-retry.js";
import { resolve } from "node:path";
import { validateBrief } from "./brief.js";
import { collectUsage } from "./brief-usage.js";
import { runBrief } from "./team.js";
import { digest } from "./workflow-plan.js";
import { lock, readState, save } from "./workflow-store.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;

function readBrief(path) {
  const state = readState(path);
  const keys = new Set();
  if (state.kind !== "brief" || !uuid.test(state.runId) || !hash.test(state.fingerprint) ||
      state.jobs.length > 12) throw new Error("invalid brief checkpoint");
  for (const job of state.jobs) {
    if (typeof job?.id !== "string" || !hash.test(job.id) || keys.has(job.id) ||
        typeof job.agent !== "string" || !["starting", "running", "completed"].includes(job.status) ||
        (job.status === "starting" ? job.sessionId !== undefined : !uuid.test(job.sessionId)) ||
        (job.status === "completed" ? !hash.test(job.resultHash) : job.resultHash !== undefined)) {
      throw new Error("invalid brief checkpoint job");
    }
    validateHistory(job);
    keys.add(job.id);
  }
  return state;
}

export function briefStatus(checkpoint) {
  const { runId, jobs } = readBrief(checkpoint);
  return { runId, sessions: jobs.map(job => ({
    agent: job.agent, status: job.status, sessionId: job.sessionId, history: historyFor(job),
  })) };
}

function fingerprintOf(client, { objective, docs, names, user_id }) {
  return digest([client.baseUrl, objective, docs, names, user_id]);
}

export async function inspectBriefWorkers(client, options, { checkpoint, signal }) {
  const config = validateBrief({ ...options, approve: () => false });
  const path = resolve(checkpoint);
  signal?.throwIfAborted();
  const state = openBrief(path, fingerprintOf(client, config), true);
  return inspectWorkers(client, state, config, signal);
}

function openBrief(path, fingerprint, resume) {
  if (resume) {
    const state = readBrief(path);
    if (state.fingerprint !== fingerprint) throw new Error("brief inputs or runtime changed");
    return state;
  }
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("checkpoint exists, use resume");
  const state = { version: 1, kind: "brief", runId: randomUUID(), fingerprint, jobs: [] };
  save(path, state);
  return state;
}

// A brief uses a distinct deployment for each role and distinct source IDs
// for workers. Request content, not concurrent launch order, identifies a job.
function reconnect(client, state, persist, signal, selected, worker) {
  return {
    async create(request) {
      signal?.throwIfAborted();
      const id = digest(request);
      let job = state.jobs.find(item => item.id === id);
      if (!job) {
        if (state.jobs.length >= 12) throw new Error("too many brief sessions");
        job = { id, agent: request.agent, status: "starting" };
        state.jobs.push(job);
        persist();
      }
      if (job.agent !== request.agent) throw new Error("checkpoint agent mismatch");
      let session;
      if (job.sessionId) {
        session = await client.sessions.get(job.sessionId);
        checkSession(state, job, session, request);
        signal?.throwIfAborted();
        if (request.agent === worker && selected.has(job.sessionId)) {
          replaceAttempt(job, session, persist);
        }
      }
      if (!job.sessionId) {
        session = await client.sessions.create({ ...request, request_id: requestId(state, job) });
        checkSession(state, job, session, request);
        job.sessionId = session.id;
        job.status = "running";
        persist();
      }
      return {
        id: session.id,
        async result() {
          signal?.throwIfAborted();
          const result = await session.result({ signal });
          signal?.throwIfAborted();
          if (result == null) throw new Error("brief session has no retained result");
          const resultHash = digest(result);
          if (job.resultHash && job.resultHash !== resultHash) throw new Error("brief result changed");
          job.resultHash = resultHash;
          job.status = "completed";
          persist();
          return result;
        },
      };
    },
  };
}

export async function runCheckpointedBrief(client, options, { checkpoint, resume = false, signal, retryWorkers }) {
  if (typeof checkpoint !== "string" || !checkpoint.trim() || typeof resume !== "boolean" ||
      typeof client.baseUrl !== "string" || !client.baseUrl) throw new TypeError("invalid checkpoint options");
  signal?.throwIfAborted();
  const selected = retrySelection(retryWorkers, resume);
  const config = validateBrief(options);
  const { objective, docs, names, user_id, concurrency, approve } = config;
  const fingerprint = fingerprintOf(client, config);
  const path = resolve(checkpoint);
  const release = lock(path);
  try {
    const state = openBrief(path, fingerprint, resume);
    const retries = await preflight(client, state, config, signal, selected);
    const sessions = reconnect(client, state, () => save(path, state), signal, selected, names.worker);
    const result = await runBrief({ sessions }, {
      objective, sources: docs, agents: names, user_id, concurrency,
      async approve(request) {
        signal?.throwIfAborted();
        if (request.phase === "plan" && retries.length) request.retries = retries;
        const answer = await approve(request);
        signal?.throwIfAborted();
        return answer;
      },
    });
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    release();
  }
}

/** Read one checkpoint snapshot without locking or modifying the running brief. */
export async function briefUsage(client, options, settings) {
  const config = validateBrief({ ...options, approve: () => false });
  settings.signal?.throwIfAborted();
  const state = openBrief(resolve(settings.checkpoint), fingerprintOf(client, config), true);
  return collectUsage(client, state, config, settings);
}
