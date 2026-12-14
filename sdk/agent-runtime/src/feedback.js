// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

function uuid(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) {
    throw new TypeError("expected a UUID");
  }
  return value;
}

function text(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(field + " must be a nonempty string");
  return value.trim();
}

function rating(value) {
  if (value !== "up" && value !== "down") throw new TypeError("rating must be up or down");
  return value;
}

function optionsOnly(options, keys) {
  for (const key of Object.keys(options)) {
    if (!keys.includes(key)) throw new TypeError("unknown feedback option " + key);
  }
}

function bytes(value) {
  return new TextEncoder().encode(value).length;
}

export function feedbackClient(client) {
  return {
    async list(options = {}) {
      optionsOnly(options, ["agent", "rating"]);
      const query = new URLSearchParams();
      if (options.agent !== undefined) {
        text(options.agent, "agent");
        query.set("agent", options.agent);
      }
      if (options.rating !== undefined) query.set("rating", rating(options.rating));
      return (await client.request("GET", "/v1/feedback" + (query.size ? "?" + query : ""))).items;
    },

    async forSession(id) {
      return (await client.request("GET", "/v1/sessions/" + uuid(id) + "/feedback")).items;
    },

    async rate(id, value, options = {}) {
      optionsOnly(options, ["note", "correction", "user_id"]);
      const body = { rating: rating(value) };
      for (const [key, max] of [["note", 1000], ["correction", 2000]]) {
        if (options[key] === undefined) continue;
        body[key] = text(options[key], key);
        if ([...body[key]].length > max) throw new RangeError(key + " exceeds " + max + " characters");
      }
      if (options.user_id !== undefined) {
        text(options.user_id, "user_id");
        body.user_id = options.user_id;
      }
      return client.request("POST", "/v1/sessions/" + uuid(id) + "/feedback", body);
    },

    async saveAsEval(id, options = {}) {
      optionsOnly(options, ["eval_id", "name", "case_name"]);
      const body = {};
      if (options.eval_id !== undefined) {
        if (options.name !== undefined) throw new TypeError("choose an eval_id or a new name");
        body.eval_id = uuid(options.eval_id);
      }
      if (options.name !== undefined) {
        body.name = text(options.name, "name");
        if (bytes(body.name) > 120) throw new RangeError("eval name exceeds 120 UTF-8 bytes");
      }
      if (options.case_name !== undefined) body.case_name = text(options.case_name, "case_name");
      return client.request("POST", "/v1/sessions/" + uuid(id) + "/save-as-eval", body);
    },
  };
}

export function reviewFeedback(records) {
  const versions = new Map();
  const sessions = new Map();
  for (const record of records) {
    const { agent, agent_version, session_id } = record;
    const key = JSON.stringify([agent, agent_version]);
    if (!versions.has(key)) {
      versions.set(key, { agent, agent_version, sessions: 0, up: 0, down: 0, disputed: 0 });
    }
    const group = versions.get(key);
    if (!sessions.has(session_id)) {
      const row = { session_id, agent, agent_version, up: 0, down: 0, corrections: 0, disputed: false };
      sessions.set(session_id, { row, group, reviewers: new Set() });
      group.sessions++;
    }
    const entry = sessions.get(session_id);
    if (group !== entry.group) throw new TypeError("conflicting session versions");
    const reviewer = record.user_id ?? null;
    if (entry.reviewers.has(reviewer)) throw new TypeError("duplicate reviewer for session");
    entry.reviewers.add(reviewer);
    const vote = rating(record.rating);
    group[vote]++;
    entry.row[vote]++;
    if (record.correction?.trim()) entry.row.corrections++;
    if (!entry.row.disputed && entry.row.up && entry.row.down) {
      entry.row.disputed = true;
      group.disputed++;
    }
  }
  return { versions: [...versions.values()], sessions: Array.from(sessions.values(), entry => entry.row) };
}

// Pass the oldest-first forSession result. Save uses the last record across reviewers.
export function previewRegression(session, feedback, options = {}) {
  optionsOnly(options, ["cost", "target", "case_name"]);
  const { cost, target, case_name } = options;
  if (!["completed", "failed", "cancelled", "expired"].includes(session.status)) {
    throw new TypeError("session must have ended");
  }
  if (cost !== undefined && (!Number.isFinite(cost) || cost < 0)) {
    throw new RangeError("cost must be finite and nonnegative");
  }
  for (const record of feedback) {
    if (record.session_id !== session.id || record.agent !== session.agent ||
        record.agent_version !== session.agent_version) throw new TypeError("feedback belongs to another run");
    rating(record.rating);
  }
  const name = case_name === undefined ? "run " + session.id.slice(0, 8) : text(case_name, "case_name");
  if (target !== undefined) {
    if (target.agent !== session.agent) throw new TypeError("eval targets a different agent");
    if (target.cases.length >= 50) throw new RangeError("eval already contains 50 cases");
    if (target.cases.some(c => c.name === name)) throw new TypeError("duplicate case name");
  }
  const latest = feedback.at(-1);
  const down = latest?.rating === "down";
  const correction = latest?.correction?.trim();
  const checks = [{ kind: "completed" }];
  if (correction) {
    if (bytes(correction) > 2000) throw new RangeError("contains check exceeds 2000 UTF-8 bytes");
    checks.push({ kind: "contains", text: correction });
  } else if (down && session.status === "completed") {
    throw new TypeError("a completed run rated down needs a correction");
  } else if (!down && cost) {
    const scaled = Math.max(cost * 2, 0.01) * 10000;
    if (!Number.isFinite(scaled)) throw new RangeError("cost threshold overflow");
    checks.push({ kind: "max_cost", usd: Math.ceil(scaled) / 10000 });
  }
  return {
    case_name: name, feedback_id: latest?.id ?? null, checks,
    cost_unknown: !correction && !down && cost === undefined,
  };
}
