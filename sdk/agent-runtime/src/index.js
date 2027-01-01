// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { goalClient } from "./goals.js";
export { goalProgress } from "./goals.js";
import { feedbackClient } from "./feedback.js";
export { previewRegression, reviewFeedback } from "./feedback.js";
import { scheduleBody } from "./schedules.js";
export { previewCron, reviewSchedules } from "./schedules.js";
import { waitEval } from "./eval-review.js";
export { evaluateRun } from "./eval-review.js";
export { reviewBatch } from "./session-batch.js";
import { planBatch, submitBatch } from "./session-batch.js";

export function defineAgent(definition) {
  if (typeof definition === "function") return definition;
  if (!definition || typeof definition.run !== "function") {
    throw new TypeError("defineAgent() requires a function or { run(ctx) }");
  }
  return definition;
}

export class Sentra {
  constructor({ baseUrl = "http://127.0.0.1:9096", token, fetch: fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.fetch = fetchImpl;
    this.sessions = {
      planBatch: async (requests, options) => planBatch(this, requests, options),
      submitBatch: (requests, options) => submitBatch(this, requests, options),
      create: async (request) => new Session(this, await this.request("POST", "/v1/sessions", request)),
      createVerified: async (request, expectedDigest) => {
        if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest)) {
          throw new TypeError("expected a lowercase SHA-256 deployment digest");
        }
        const agent = request.agent;
        const value = await this.request("POST", "/v1/sessions/verified",
          { expected_digest_sha256: expectedDigest, request }, {}, undefined, "error");
        if (value?.agent !== agent || value.agent_version !== expectedDigest.slice(0, 12)) {
          throw new Error("unexpected verified session deployment");
        }
        return new Session(this, value);
      },
      createMany: async (requests, { concurrency = 4 } = {}) => {
        if (!Array.isArray(requests)) throw new TypeError("requests must be an array");
        if (!Number.isInteger(concurrency) || concurrency < 1) {
          throw new TypeError("concurrency must be a positive integer");
        }
        return mapConcurrent(requests, concurrency, (request) => this.sessions.create(request));
      },
      get: async (id) => new Session(this, await this.request("GET", `/v1/sessions/${id}`)),
      list: async () => (await this.request("GET", "/v1/sessions")).items.map((v) => new Session(this, v)),
    };
    this.agents = {
      list: async () => (await this.request("GET", "/v1/agents")).items,
      get: async (name) => this.request("GET", `/v1/agents/${encodeURIComponent(name)}`),
      release: async (name) => this.request("GET", `/v1/agents/${encodeURIComponent(name)}/release`),
      warmPool: async (name) => this.request("GET", `/v1/agents/${encodeURIComponent(name)}/warm-pool`),
      reconcileWarmPool: async (name) => this.request("POST", `/v1/agents/${encodeURIComponent(name)}/warm-pool`, {}),
    };
    // A project's rules and memory. The operator may do all of it; a user token reaches its own projects' context,
    // and only the owner or an approver may change notes. Rules are the operator's.
    const project = (id, rest) => `/v1/projects/${encodeURIComponent(id)}${rest}`;
    this.projects = {
      list: async () => (await this.request("GET", "/v1/projects")).items,
      get: async (id) => this.request("GET", project(id, "")),
      // Operator only. A setting left out stays as it is; allowed_tools: null lifts the limit.
      update: async (id, settings) => this.request("PATCH", project(id, ""), settings),
      setMember: async (id, user, role = "member") => this.request("PUT", project(id, `/members/${encodeURIComponent(user)}`), { role }),
      removeMember: async (id, user) => this.request("DELETE", project(id, `/members/${encodeURIComponent(user)}`)),
      context: async (id) => this.request("GET", project(id, "/context")),
      setRules: async (id, { revision, rules }) => this.request("PUT", project(id, "/context"), { revision, rules }),
      addNote: async (id, { text, key, kind }) => this.request("POST", project(id, "/notes"),
        { text, ...(key === undefined ? {} : { key }), ...(kind === undefined ? {} : { kind }) }),
      deleteNote: async (id, noteId) => this.request("DELETE", project(id, `/notes/${encodeURIComponent(noteId)}`)),
      approve: async (id, proposalId) => this.request("POST", project(id, `/proposals/${encodeURIComponent(proposalId)}/approve`), {}),
      reject: async (id, proposalId) => this.request("POST", project(id, `/proposals/${encodeURIComponent(proposalId)}/reject`), {}),
      // A user token sees its own sessions; the operator sees all of the project's.
      runs: async (id, { offset, limit } = {}) => {
        const query = new URLSearchParams(Object.entries({ offset, limit }).filter(([, v]) => v !== undefined)).toString();
        return this.request("GET", project(id, `/runs${query ? `?${query}` : ""}`));
      },
      // Operator only: pin ended runs that belong to no project to this one.
      importRuns: async (id, { dryRun = false } = {}) => this.request("POST", project(id, "/runs/import"), { dry_run: dryRun }),
      // With a user token: the projects that user belongs to.
      mine: async () => (await this.request("GET", "/v1/project-memberships")).items,
    };
    this.goals = goalClient(this);
    this.feedback = feedbackClient(this);
    this.schedules = {
      list: async () => (await this.request("GET", "/v1/schedules")).items,
      create: async definition => this.request("POST", "/v1/schedules", scheduleBody(definition)),
      delete: async id => {
        if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
          throw new TypeError("expected a schedule UUID");
        }
        await this.request("DELETE", "/v1/schedules/" + id);
      },
    };
    // Operator only. Publishing opens a `git-publish` approval; nothing is pushed until that is approved.
    const changesets = session => `/v1/sessions/${encodeURIComponent(session)}/changesets`;
    this.git = {
      changesets: async (session) => this.request("GET", changesets(session)),
      publish: async (session, changeset, { remote, title, description, baseCommit } = {}) => {
        if (typeof remote !== "string" || !remote) throw new TypeError("remote is required");
        return this.request("POST", `${changesets(session)}/${encodeURIComponent(changeset)}/publish`,
          { remote, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }),
            ...(baseCommit === undefined ? {} : { base_commit: baseCommit }) });
      },
      // For an approved publication or review that failed.
      retry: async (approval) => this.request("POST", `/v1/approvals/${encodeURIComponent(approval)}/retry-apply`),
    };
    this.evals = {
      list: async () => (await this.request("GET", "/v1/evals")).items,
      create: (definition) => this.request("POST", "/v1/evals", definition),
      run: (id) => this.request("POST", `/v1/evals/${encodeURIComponent(id)}/run`),
      runs: async ({ evalId, signal } = {}) =>
        (await this.request("GET", `/v1/eval-runs${query({ eval_id: evalId })}`, undefined, {}, signal)).items,
      wait: (run, options) => waitEval(this, run, options),
      setNightly: async (id, enabled) => {
        if (typeof enabled !== "boolean") throw new TypeError("enabled must be a boolean");
        return this.request("PATCH", `/v1/evals/${encodeURIComponent(id)}`, { nightly: enabled });
      },
      // `null` removes the gate. `revision` for new cases is the one they were made from.
      setGate: (id, gate) => this.request("PATCH", `/v1/evals/${encodeURIComponent(id)}`, { gate }),
      setCases: (id, { cases, revision }) => this.request("PATCH", `/v1/evals/${encodeURIComponent(id)}`, { cases, revision }),
      // The cases the set had before each change, newest first.
      revisions: async (id) => (await this.request("GET", `/v1/evals/${encodeURIComponent(id)}/revisions`)).items,
      delete: (id) => this.request("DELETE", `/v1/evals/${encodeURIComponent(id)}`),
    };
    this.approvals = {
      list: async () => (await this.request("GET", "/v1/approvals")).items,
      decide: async (id, decision, { comment, scope } = {}) => {
        if (decision !== "approved" && decision !== "denied") {
          throw new TypeError("decision must be approved or denied");
        }
        if (scope !== undefined && (decision !== "approved" || !["once", "session"].includes(scope))) {
          throw new TypeError("scope must be once or session on an approved decision");
        }
        return this.request("POST", `/v1/approvals/${encodeURIComponent(id)}`, {
          decision, ...(comment === undefined ? {} : { comment }), ...(scope === undefined ? {} : { scope }),
        });
      },
    };
    this.evidence = {
      verifyRecording: (signed) => this.request("POST", "/v1/recordings/verify", signed),
      cockpit: (sessionId) => this.request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/cockpit`),
      audit: ({ sessionId, limit } = {}) => this.request("GET", `/v1/audit${query({ session_id: sessionId, limit })}`),
      receipts: async ({ userId, limit } = {}) =>
        (await this.request("GET", `/v1/receipts${query({ user_id: userId, limit })}`)).items,
      // Full export is a distinct, scoped capability. Never place the export token in a URL.
      exportAudit: ({ exportToken, sessionId, limit } = {}) => {
        if (!exportToken) throw new TypeError("exportToken is required");
        return this.request("GET", `/v1/export/audit${query({ session_id: sessionId, limit })}`, undefined,
          { "x-merion-export-token": exportToken });
      },
    };
    this.usage = ({ userId, since } = {}) =>
      this.request("GET", `/v1/usage${query({ user_id: userId, since })}`);
    this.identity = {
      whoami: () => this.request("GET", "/v1/whoami"),
      // Operator only. The caller must keep the returned token out of logs and URLs.
      mintUserToken: (userId, { scopes, ttlSeconds } = {}) => {
        if (!userId) throw new TypeError("userId is required");
        if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length === 0 ||
          scopes.some((s) => !["read", "run", "approve"].includes(s)))) {
          throw new TypeError("scopes must be a nonempty list of read, run or approve");
        }
        return this.request("POST", "/v1/user-tokens", {
          user_id: userId,
          ...(scopes === undefined ? {} : { scopes }),
          ...(ttlSeconds === undefined ? {} : { ttl_seconds: ttlSeconds }),
        });
      },
      revokeUserTokens: (userId) => {
        if (!userId) throw new TypeError("userId is required");
        return this.request("POST", `/v1/users/${encodeURIComponent(userId)}/revoke-tokens`, {});
      },
    };
  }

  agent(name) {
    return {
      run: (input = {}, options = {}) => this.sessions.create({ agent: name, input, ...options }),
    };
  }

  async request(method, path, body, extraHeaders = {}, signal, redirect) {
    const headers = { accept: "application/json", ...extraHeaders };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      signal,
      redirect,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      const error = new Error(payload?.error || `Sentra Agent Runtime returned HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return undefined;
    return response.json();
  }
}

/** @deprecated Use `Sentra`. Kept so existing `import { Fabric }` code keeps working. */
export { Sentra as Fabric };

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  return search.size ? `?${search}` : "";
}

export class Session {
  constructor(client, value) {
    this.client = client;
    Object.assign(this, value);
  }

  async refresh({ signal } = {}) {
    Object.assign(this, await this.client.request("GET", `/v1/sessions/${encodeURIComponent(this.id)}`, undefined, {}, signal));
    return this;
  }

  async steer(message) {
    return this.client.request("POST", `/v1/sessions/${this.id}/steer`, { message });
  }

  async hibernate() {
    Object.assign(this, await this.client.request("POST", `/v1/sessions/${this.id}/hibernate`, {}));
    return this;
  }

  async resume() {
    Object.assign(this, await this.client.request("POST", `/v1/sessions/${this.id}/resume`, {}));
    return this;
  }

  async cancel() {
    Object.assign(this, await this.client.request("POST", `/v1/sessions/${this.id}/cancel`, {}));
    return this;
  }

  async delete() {
    await this.client.request("DELETE", `/v1/sessions/${this.id}`);
  }

  async *events({ after = 0, signal, maxEventBytes = 16 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0) throw new TypeError("invalid event cursor");
    if (!Number.isInteger(maxEventBytes) || maxEventBytes <= 0 || maxEventBytes >= 2 ** 31) {
      throw new TypeError("maxEventBytes must be a positive integer below 2 GiB");
    }
    signal?.throwIfAborted();
    const headers = { accept: "text/event-stream" };
    if (this.client.token) headers.authorization = `Bearer ${this.client.token}`;
    const path = `/v1/sessions/${encodeURIComponent(this.id)}/events?after=${after}`;
    const response = await this.client.fetch(this.client.baseUrl + path, {
      headers, signal, redirect: "error",
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`event stream returned HTTP ${response.status}`);
    }

    const reader = response.body.getReader();
    try {
      for await (const event of readEvents(reader, maxEventBytes)) {
        signal?.throwIfAborted();
        // Older adapters omit session_id. Reject an explicit mismatch.
        if (!Number.isSafeInteger(event?.seq) || event.seq < 1 ||
            typeof event.kind !== "string" || !event.kind ||
            (event.session_id !== undefined && event.session_id !== this.id)) {
          throw new Error("invalid or mismatched session event");
        }
        if (event.seq <= after) continue;
        after = event.seq;
        yield event;
      }
    } finally {
      // Releasing the reader alone leaves a live response on early return.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async result({ after = 0, signal, maxEventBytes } = {}) {
    let cursor = after;
    for (let attempt = 0; attempt < 2; attempt++) {
      for await (const event of this.events({ after: cursor, signal, maxEventBytes })) {
        cursor = event.seq;
        if (event.kind === "session.result") return event.data;
        if (event.kind === "session.failed") throw new Error(event.data?.error || "agent session failed");
        if (event.kind === "session.cancelled") throw new Error("agent session cancelled");
        if (event.kind === "session.expired") throw new Error("agent session expired");
      }
      signal?.throwIfAborted();
      const latest = await this.refresh({ signal });
      signal?.throwIfAborted();
      // The runtime reads events before checking terminal state. A final event
      // can land between those reads. Catch up once, without replaying writes.
      if (!attempt && latest.last_event_seq > cursor) continue;
      if (latest.status === "completed" && !(latest.last_event_seq > cursor)) return undefined;
      if (latest.status === "failed") throw new Error(latest.error || "agent session failed");
      throw new Error(`session stream ended with status ${latest.status} at sequence ${cursor}`);
    }
  }

  report() {
    return this.client.request("GET", `/v1/sessions/${encodeURIComponent(this.id)}/report`);
  }

  recording() {
    return this.client.request("GET", `/v1/sessions/${encodeURIComponent(this.id)}/recording`);
  }
}

// Split on LF bytes so CRLF and UTF-8 sequences can cross network chunks.
// Limit each frame independently, even when one read contains many events.
async function* readEvents(reader, maximum) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let frame = "";
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    let start = 0;
    while (start < value.length) {
      const lf = value.indexOf(10, start);
      const end = lf < 0 ? value.length : lf + 1;
      bytes += end - start;
      if (bytes > maximum) throw new Error("event exceeds maxEventBytes");
      frame += decoder.decode(value.subarray(start, end), { stream: true });
      start = end;
      if (lf < 0 || !(frame === "\n" || frame === "\r\n" ||
          frame.endsWith("\n\n") || frame.endsWith("\n\r\n"))) continue;
      const data = [];
      let type;
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line.startsWith("event:")) type = line.slice(6).replace(/^ /, "");
      }
      frame = "";
      bytes = 0;
      if (!data.length) continue;
      if (type === "error") throw new Error("runtime reported an event stream error");
      let event;
      try {
        event = JSON.parse(data.join("\n"));
      } catch {
        throw new Error("invalid event JSON");
      }
      yield event;
    }
  }
  frame += decoder.decode();
  if (/^data:/m.test(frame)) throw new Error("incomplete event at end of stream");
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export { routeModel, simulateRoutes, routedChat } from "./routing.js";
