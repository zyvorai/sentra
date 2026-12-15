// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

export function validateHandoffs(rules, workers) {
  if (rules === undefined) return;
  if (!Array.isArray(rules) || rules.length > 1024) throw new TypeError("invalid mission handoffs");
  const capabilities = new Set(workers.flatMap(worker => worker.capabilities));
  const seen = new Set();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
        Object.keys(rule).some(key => !["from", "to", "action"].includes(key)) ||
        !capabilities.has(rule.from) || !capabilities.has(rule.to) ||
        !["allow", "review"].includes(rule.action)) throw new TypeError("invalid mission handoff rule");
    const key = rule.from + ":" + rule.to;
    if (seen.has(key)) throw new TypeError("duplicate mission handoff rule");
    seen.add(key);
  }
}

// Track possible information flow, including through a summary. Ordering
// dependencies alone never contribute an answer to the next task.
export function planHandoffs(rules, tasks, layers) {
  const policy = new Map(rules.map(r => [r.from + ":" + r.to, r.action]));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const lineage = new Map();
  const transfers = [];
  for (const id of layers.flat()) {
    const task = byId.get(id);
    const origins = new Set();
    for (const input of task.collect) {
      origins.add(input);
      for (const ancestor of lineage.get(input)) origins.add(ancestor);
    }
    lineage.set(id, origins);
    if (!origins.size) continue;
    const review = [];
    for (const origin of origins) {
      const source = byId.get(origin);
      const action = policy.get(source.capability + ":" + task.capability);
      if (!action) throw new TypeError("mission handoff denied from " + origin + " to " + id);
      if (action === "review") review.push(origin);
    }
    transfers.push({ taskId: id, origins: [...origins], review });
  }
  return transfers;
}

// Share a single decision queue across parallel tasks. An exception poisons
// the queue so another prompt cannot open during cancellation.
export function handoffGate(plan, config, runId, approve, emit, signal) {
  let tail = Promise.resolve();
  const transfers = new Map(plan.handoffs?.map(item => [item.taskId, item]));
  return (task, dependencies) => {
    const transfer = transfers.get(task.id);
    if (!transfer?.review.length) return true;
    emit({ event: "awaiting_handoff", taskId: task.id });
    tail = tail.then(async () => {
      signal.throwIfAborted();
      const decision = await approve(structuredClone({
        runId, taskId: task.id, instruction: task.instruction, agent: task.agent,
        reviewer: config.reviewer, capability: task.capability, dependencies,
        origins: transfer.origins, review: transfer.review,
      }));
      signal.throwIfAborted();
      return decision === true;
    });
    return tail;
  };
}
