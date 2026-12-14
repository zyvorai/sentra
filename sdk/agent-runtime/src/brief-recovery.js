// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { validateBrief } from "./brief.js";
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
    keys.add(job.id);
  }
  return state;
}

export function briefStatus(checkpoint) {
  const { runId, jobs } = readBrief(checkpoint);
  return { runId, sessions: jobs.map(({ agent, status, sessionId }) => ({ agent, status, sessionId })) };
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
function reconnect(client, state, persist, signal) {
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
      const request_id = "brief:" + state.runId + ":" + id;
      const session = job.sessionId
        ? await client.sessions.get(job.sessionId)
        : await client.sessions.create({ ...request, request_id });
      if (typeof session.id !== "string" || !uuid.test(session.id) ||
          (job.sessionId && job.sessionId !== session.id) || session.agent !== request.agent ||
          !isDeepStrictEqual(session.input, request.input) || session.parent_session_id != null ||
          session.request_id !== request_id || (request.user_id && request.user_id !== session.user_id)) {
        throw new Error("brief session identity mismatch");
      }
      if (!job.sessionId) {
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

export async function runCheckpointedBrief(client, options, { checkpoint, resume = false, signal }) {
  if (typeof checkpoint !== "string" || !checkpoint.trim() || typeof resume !== "boolean" ||
      typeof client.baseUrl !== "string" || !client.baseUrl) throw new TypeError("invalid checkpoint options");
  signal?.throwIfAborted();
  const { objective, docs, names, user_id, concurrency, approve } = validateBrief(options);
  const fingerprint = digest([client.baseUrl, objective, docs, names, user_id]);
  const path = resolve(checkpoint);
  const release = lock(path);
  try {
    const state = openBrief(path, fingerprint, resume);
    const sessions = reconnect(client, state, () => save(path, state), signal);
    const result = await runBrief({ sessions }, {
      objective, sources: docs, agents: names, user_id, concurrency,
      async approve(request) {
        signal?.throwIfAborted();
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
