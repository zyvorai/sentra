// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
// Match LoopBounds::stop_reason priority when multiple limits are reached.
const limits = {
  max_runs: ["runs", "max_runs"],
  max_duration_secs: ["elapsed_secs", "max_duration"],
  max_cost: ["accumulated_cost", "max_cost"],
  max_no_progress: ["consecutive_no_progress", "no_progress"],
};

function instant(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "string" && value.includes("T") && /(Z|[+-]\d\d:\d\d)$/.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  throw new TypeError("expected a timestamp with a timezone");
}

function stamp(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function field(spec, [low, high]) {
  if (spec.length > 64) throw new RangeError("cron field exceeds 64 characters");
  const values = new Set();
  for (const term of spec.split(",")) {
    const match = /^(\*|\+?\d+)(?:-(\+?\d+))?(?:\/(\+?\d+))?$/.exec(term);
    if (!match) throw new TypeError("invalid cron term " + term);
    const [, first, last, step] = match;
    const start = first === "*" ? low : Number(first);
    const end = first === "*" && !last ? high : Number(last ?? first);
    const stride = Number(step ?? 1);
    if ((first === "*" && last) || start < low || start > end || end > high ||
        stride < 1 || stride > 0xffffffff) {
      throw new RangeError("invalid cron range or step " + term);
    }
    for (let n = start; n <= end; n += stride) values.add(n);
  }
  return [...values].sort((a, b) => a - b);
}

export function previewCron(cron, { after = new Date(), count = 5 } = {}) {
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new RangeError("count must be between 1 and 1000");
  }
  const parts = typeof cron === "string" ? cron.trim().split(/\s+/) : [];
  if (parts.length !== 5) throw new TypeError("expected five UTC cron fields");
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => field(part, ranges[i]));
  const dayMs = 86400000;
  const horizon = 366 * dayMs;
  let cursor = Math.floor(instant(after) / 60000) * 60000;
  const result = [];
  for (let day = Math.floor(cursor / dayMs) * dayMs; day <= cursor + horizon; day += dayMs) {
    const date = new Date(day);
    const dow = date.getUTCDay();
    if (!months.includes(date.getUTCMonth() + 1) || !days.includes(date.getUTCDate()) ||
        !(weekdays.includes(dow) || (dow === 0 && weekdays.includes(7)))) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const when = day + (hour * 60 + minute) * 60000;
        if (when <= cursor || when > cursor + horizon) continue;
        result.push(stamp(when));
        if (result.length === count) return result;
        cursor = when;
      }
    }
  }
  throw new RangeError("no matching cron minute within 366 days");
}

export function scheduleBody(definition) {
  const { agent, cron, input = null, bounds = {}, user_id } = definition;
  for (const key of Object.keys(definition)) {
    if (!["agent", "cron", "input", "bounds", "user_id"].includes(key)) {
      throw new TypeError("unknown schedule option " + key);
    }
  }
  if (typeof agent !== "string" || !agent.trim()) throw new TypeError("agent is required");
  previewCron(cron, { count: 1 });
  if (!bounds || ![Object.prototype, null].includes(Object.getPrototypeOf(bounds))) {
    throw new TypeError("bounds must be a plain object");
  }
  const checked = {};
  for (const [key, limit] of Object.entries(bounds)) {
    if (!Object.hasOwn(limits, key)) throw new TypeError("unknown schedule bound " + key);
    const max = key === "max_duration_secs" ? Number.MAX_SAFE_INTEGER : 0xffffffff;
    if (!Number.isFinite(limit) || limit <= 0 ||
        (key !== "max_cost" && (!Number.isSafeInteger(limit) || limit > max))) {
      throw new RangeError("invalid " + key);
    }
    checked[key] = limit;
  }
  if (user_id !== undefined && (typeof user_id !== "string" || !user_id.trim())) {
    throw new TypeError("user_id must be a nonempty string");
  }
  return { agent, cron, input, bounds: checked, user_id };
}

export function reviewSchedules(records, { now = new Date() } = {}) {
  const current = instant(now);
  const slots = new Map();
  const rows = records.map(record => {
    const started = instant(record.started_at);
    const due = instant(record.next_run_at);
    const elapsed_secs = Math.max(0, Math.floor((current - started) / 1000));
    const usage = { ...record, elapsed_secs };
    const remaining = {};
    let reason = record.stopped_reason ?? null;
    for (const [key, [metric, code]] of Object.entries(limits)) {
      const limit = record.bounds[key];
      if (limit == null) continue;
      remaining[key] = Math.max(0, limit - usage[metric]);
      if (!remaining[key] && !reason) reason = code;
    }
    let state;
    const deadline = record.bounds.max_duration_secs;
    if (!record.enabled) state = "stopped";
    else if (reason) state = "limit_reached";
    else if (deadline != null && (due - started) / 1000 >= deadline) state = "expires_before_run";
    else {
      state = due <= current ? "due" : "scheduled";
      const minute = stamp(Math.floor(due / 60000) * 60000);
      if (!slots.has(minute)) slots.set(minute, []);
      slots.get(minute).push(record.id);
    }
    return {
      id: record.id, agent: record.agent, state, reason, remaining, next_run_at: stamp(due),
      pending_session_id: record.active_session_id === record.accounted_session_id
        ? null : record.active_session_id ?? null,
    };
  });
  const collisions = [...slots.keys()].sort().filter(minute => slots.get(minute).length > 1)
    .map(minute => ({ minute, ids: slots.get(minute) }));
  return { rows, collisions };
}
