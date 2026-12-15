// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

const fields = new Set(["agent", "input", "request_id", "user_id", "start_policy", "ttl_seconds", "expected_digest_sha256"]);

function validateJson(value, ancestors = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))) return;
  if (typeof value !== "object" || ancestors.has(value) || typeof value.toJSON === "function") {
    throw new TypeError("expected JSON input");
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (const child of value) validateJson(child, ancestors);
  } else {
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      throw new TypeError("expected a plain object");
    }
    for (const child of Object.values(value)) validateJson(child, ancestors);
  }
  ancestors.delete(value);
}

const keyOf = row => JSON.stringify([row.agent, row.request_id]);

function prepare(requests, requireVerified) {
  if (typeof requireVerified !== "boolean") throw new TypeError("requireVerified must be a boolean");
  if (!Array.isArray(requests)) throw new TypeError("expected an array of requests");
  const seen = new Set();
  const rows = Array.from(requests, (row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        Object.keys(row).some(key => !fields.has(key))) {
      throw new TypeError(`invalid request fields at index ${index}`);
    }
    try {
      validateJson(row);
      row = JSON.parse(JSON.stringify(row));
    } catch {
      throw new TypeError(`invalid JSON input at index ${index}`);
    }
    if (typeof row.agent !== "string" || !row.agent || row.agent.trim() !== row.agent) {
      throw new TypeError(`invalid agent at index ${index}`);
    }
    if (typeof row.request_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.request_id)) {
      throw new TypeError(`invalid request_id at index ${index}`);
    }
    const key = keyOf(row);
    if (seen.has(key)) throw new TypeError(`duplicate agent and request_id at index ${index}`);
    seen.add(key);
    if ("user_id" in row && (typeof row.user_id !== "string" ||
        !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(row.user_id) || row.user_id.includes(".."))) {
      throw new TypeError(`invalid user_id at index ${index}`);
    }
    if ("start_policy" in row && !["prefer-warm", "require-warm", "cold-only"].includes(row.start_policy)) {
      throw new TypeError(`invalid start_policy at index ${index}`);
    }
    if ("ttl_seconds" in row && (!Number.isSafeInteger(row.ttl_seconds) || row.ttl_seconds < 0)) {
      throw new TypeError(`invalid ttl_seconds at index ${index}`);
    }
    return row;
  });
  if (requireVerified || rows.some(row => Object.hasOwn(row, "expected_digest_sha256"))) {
    const pins = new Map();
    for (const [index, row] of rows.entries()) {
      const digest = row.expected_digest_sha256;
      if (!Object.hasOwn(row, "expected_digest_sha256") ||
          typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
        throw new TypeError(`invalid expected_digest_sha256 at index ${index}`);
      }
      if (pins.has(row.agent) && pins.get(row.agent) !== digest) {
        throw new TypeError(`inconsistent deployment at index ${index}`);
      }
      pins.set(row.agent, digest);
    }
  }
  return rows;
}

function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(k => Object.hasOwn(b, k) && same(a[k], b[k]));
}

function matches(row, session) {
  return typeof session?.id === "string" && session.id && keyOf(row) === keyOf(session) &&
    (!Object.hasOwn(row, "expected_digest_sha256") ||
      (session.agent_version === row.expected_digest_sha256.slice(0, 12) && !session.shadow)) &&
    same(row.input ?? null, session.input) &&
    (row.user_id === undefined || row.user_id === session.user_id) &&
    (session.start_policy ?? "prefer-warm") === (row.start_policy ?? "prefer-warm") &&
    session.parent_session_id == null &&
    (row.ttl_seconds === undefined ||
      Date.parse(session.expires_at) - Date.parse(session.created_at) === row.ttl_seconds * 1000);
}

function outcome(index, row, state, session_id = null, http_status = null) {
  return { index, agent: row.agent, request_id: row.request_id, state, session_id, http_status };
}

async function plan(client, rows) {
  if (!rows.length) return [];
  const { items } = await client.request("GET", "/v1/sessions");
  if (!Array.isArray(items)) throw new Error("invalid session inventory");
  const byKey = new Map();
  for (const session of items) {
    if (!session?.id || !session.agent) throw new Error("invalid session inventory");
    if (!session.request_id) continue;
    const key = keyOf(session);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(session);
  }
  return rows.map((row, i) => {
    const found = byKey.get(keyOf(row));
    if (!found) return outcome(i, row, "missing");
    if (found.length !== 1 || !matches(row, found[0])) return outcome(i, row, "conflict");
    return outcome(i, row, "existing", found[0].id);
  });
}

export function planBatch(client, requests, { requireVerified = false } = {}) {
  return plan(client, prepare(requests, requireVerified));
}

export async function submitBatch(client, requests, { concurrency = 4, stopOnError = true, requireVerified = false, signal } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new TypeError("concurrency must be an integer from 1 to 32");
  }
  if (typeof stopOnError !== "boolean") throw new TypeError("stopOnError must be a boolean");
  const rows = prepare(requests, requireVerified);
  const results = await plan(client, rows);
  let halted = results.some(r => r.state === "conflict");
  let next = 0;
  async function worker() {
    while (!halted && !signal?.aborted && next < rows.length) {
      const i = next++;
      if (results[i].state !== "missing") continue;
      const row = rows[i];
      try {
        // Let in-flight writes settle, even when the caller stops queued work.
        const { expected_digest_sha256, ...request } = row;
        const reply = Object.hasOwn(row, "expected_digest_sha256")
          ? await client.sessions.createVerified(request, expected_digest_sha256)
          : await client.request("POST", "/v1/sessions", row, {}, undefined, "error");
        results[i] = matches(row, reply) ? outcome(i, row, "accepted", reply.id) : outcome(i, row, "unknown");
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : null;
        results[i] = outcome(i, row, status >= 400 && status < 500 && status !== 408 ? "rejected" : "unknown", null, status);
      }
      if (stopOnError && results[i].state !== "accepted") halted = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
  return results.map(r => r.state === "missing" ? { ...r, state: "skipped" } : r);
}

// Keep reports safe to aggregate without copying agent, user or task identifiers.
export function reviewBatch(outcomes) {
  if (!Array.isArray(outcomes)) throw new TypeError("expected batch outcomes");
  const report = { total: outcomes.length, confirmed: [], replan: [], changed: [], blocked: [] };
  for (const [index, item] of outcomes.entries()) {
    if (item?.index !== index) throw new TypeError("expected outcomes in original order");
    const { state, http_status: status } = item;
    if (state === "accepted" || state === "existing") {
      if (typeof item.session_id !== "string" || !item.session_id) throw new TypeError("missing session ID");
      report.confirmed.push(index);
    } else if (state === "rejected" && status === 412) {
      report.changed.push(index);
    } else if (["missing", "skipped", "unknown"].includes(state) ||
               (state === "rejected" && status === 429)) {
      report.replan.push(index);
    } else if (state === "conflict" || state === "rejected") {
      report.blocked.push(index);
    } else {
      throw new TypeError("invalid batch state");
    }
  }
  return { ...report, complete: report.confirmed.length === report.total };
}
