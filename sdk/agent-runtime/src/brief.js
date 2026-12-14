// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

const roles = ["planner", "worker", "reviewer", "verifier", "supervisor"];

function string(value, limit, label) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new TypeError("invalid " + label);
  }
  return value;
}

function sourceId(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(value)) {
    throw new TypeError("invalid source ID");
  }
  return value;
}

export function validateBrief({ objective, sources, approve, agents = {}, concurrency = 3, user_id }) {
  string(objective, 1500, "objective");
  if (!Array.isArray(sources) || !sources.length || sources.length > 8) {
    throw new RangeError("supply one to eight sources");
  }
  if (typeof approve !== "function") throw new TypeError("human approval callback required");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new RangeError("concurrency must be 1 to 8");
  }
  if (user_id !== undefined) string(user_id, 256, "user_id");
  const docs = Array.from(sources, source => ({
    id: sourceId(source.id),
    title: string(source.title, 160, "source title"),
    text: string(source.text, 12000, "source text"),
  }));
  if (new Set(docs.map(doc => doc.id)).size !== docs.length) throw new Error("duplicate source ID");
  if (!agents || typeof agents !== "object" || Array.isArray(agents) ||
      Object.keys(agents).some(key => !roles.includes(key))) throw new TypeError("invalid role mapping");
  const names = {};
  for (const role of roles) {
    const name = Object.hasOwn(agents, role) ? agents[role] : "brief-" + role;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
      throw new TypeError("invalid deployment name");
    }
    names[role] = name;
  }
  if (new Set(Object.values(names)).size !== roles.length) throw new Error("use separate role deployments");
  return { objective, docs, names, approve, concurrency, user_id };
}

function tasksFrom(plan, docs) {
  const remaining = new Set(docs.map(doc => doc.id));
  if (!Array.isArray(plan?.tasks) || plan.tasks.length !== docs.length) {
    throw new Error("expected one task per source");
  }
  return Array.from(plan.tasks, task => {
    if (!remaining.delete(sourceId(task.source))) throw new Error("unknown or duplicate task source");
    return { source: task.source, question: string(task.question, 500, "task question") };
  });
}

function findingFrom(value, task) {
  if (value?.source !== task.source) throw new Error("worker source mismatch");
  return {
    source: task.source,
    claim: string(value.claim, 800, "claim"),
    quote: string(value.quote, 600, "quote"),
  };
}

// A verifier cannot waive a missing quotation or substitute a different source.
function checkedCitations(value, findings, docs) {
  if (!Array.isArray(value?.citations) || value.citations.length !== findings.length) {
    throw new Error("incomplete verification");
  }
  return findings.map(({ source, quote }, index) => {
    const citation = value.citations[index];
    const text = docs.get(source).text;
    if (citation?.source !== source || !Number.isSafeInteger(citation.start) || citation.start < 0 ||
        citation.end !== citation.start + quote.length || citation.end > text.length ||
        text.slice(citation.start, citation.end) !== quote) {
      throw new Error("unverified quote for " + source);
    }
    return { source, start: citation.start, end: citation.end };
  });
}

function assemble(value, findings, citations, docs) {
  const order = value?.order;
  if (!Array.isArray(order) || order.length !== findings.length || new Set(order).size !== order.length) {
    throw new Error("supervisor must include each finding once");
  }
  return Array.from(order, source => {
    const i = findings.findIndex(finding => finding.source === source);
    if (i < 0) throw new Error("supervisor returned unknown source");
    const { start, end } = citations[i];
    return { ...findings[i], title: docs.get(source).title, start, end };
  });
}

export async function executeBrief(runTeam, client, options) {
  const { objective, docs, names, approve, concurrency, user_id } = validateBrief(options);
  const byId = new Map(docs.map(doc => [doc.id, doc]));
  const sessions = [];
  const request = role => ({ agent: names[role], ...(user_id === undefined ? {} : { user_id }) });

  async function stage(role, input) {
    const session = await client.sessions.create({ ...request(role), input });
    sessions.push({ role, sessionId: session.id });
    return session.result();
  }

  try {
    const sources = docs.map(({ id, title }) => ({ id, title }));
    const tasks = tasksFrom(await stage("planner", { objective, sources }), docs);
    // The application gets a separate copy. Mutating it cannot change the dispatched work.
    const plan = structuredClone({ phase: "plan", objective, sources, tasks, agents: names });
    if (await approve(plan) !== true) return { status: "declined", phase: "plan", sessions };

    const results = await runTeam(client, tasks.map(task => ({
      id: task.source, ...request("worker"),
      input: { objective, question: task.question, source: byId.get(task.source) },
    })), { concurrency });
    for (const result of results) {
      if (result.sessionId) sessions.push({ role: "worker", source: result.id, sessionId: result.sessionId });
    }
    const failures = results.filter(r => r.status !== "completed").map(r => r.id);
    if (failures.length) return { status: "worker_failed", failures, sessions };
    const findings = results.map((result, i) => findingFrom(result.value, tasks[i]));

    const review = await stage("reviewer", { objective, tasks, findings });
    if (typeof review?.passed !== "boolean") throw new Error("invalid review decision");
    if (!review.passed) {
      return { status: "review_failed", reason: string(review.reason, 1000, "review reason"), sessions };
    }

    const verification = await stage("verifier", { findings, sources: docs });
    const citations = checkedCitations(verification, findings, byId);
    const decision = await stage("supervisor", { objective, findings, citations });
    const sections = assemble(decision, findings, citations, byId);
    if (await approve(structuredClone({ phase: "delivery", objective, sections })) !== true) {
      return { status: "declined", phase: "delivery", sessions };
    }
    return { status: "completed", objective, sections, sessions };
  } catch (cause) {
    throw new BriefError(sessions, cause);
  }
}

export class BriefError extends Error {
  constructor(sessions, cause) {
    super("brief halted before delivery", { cause });
    this.name = "BriefError";
    this.sessions = sessions;
  }
}
