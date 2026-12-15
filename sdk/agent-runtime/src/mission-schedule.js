// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export const policies = ["layered", "ready", "critical"];

// Reverse topological pass. Rank is the longest remaining chain, including
// the current task. Ties keep the first successor in declaration order.
function graph(plan, config) {
  const nodes = new Map(plan.tasks.map(task => [task.id, {
    task, duration: Object.hasOwn(config.durations ?? {}, task.capability) ? config.durations[task.capability] : 1, children: [],
  }]));
  for (const node of nodes.values()) {
    for (const id of node.task.needs) nodes.get(id).children.push(node);
  }
  for (let layer = plan.layers.length - 1; layer >= 0; layer--) {
    for (const id of plan.layers[layer]) {
      const node = nodes.get(id);
      node.layer = layer;
      node.next = node.children.sort((a, b) => b.rank - a.rank)[0];
      node.rank = node.duration + (node.next?.rank ?? 0);
    }
  }
  return [...nodes.values()];
}

// Execution and simulation share the same admission rules. A slot covers
// the full task, including review and all revisions.
function queue(nodes, config, policy) {
  const pending = [...nodes].sort((a, b) =>
    b.task.priority - a.task.priority || (policy === "critical" ? b.rank - a.rank : 0));
  const free = new Map(config.workers.map(worker => [worker.agent, worker.slots]));
  const done = new Set();
  const active = new Set();
  return {
    take() {
      if (!pending.length || active.size >= config.concurrency) return;
      const layer = policy === "layered"
        ? Math.min(...pending.map(n => n.layer), ...Array.from(active, n => n.layer)) : Infinity;
      const index = pending.findIndex(({ task, layer: stage }) =>
        stage <= layer && free.get(task.agent) > 0 && task.needs.every(id => done.has(id)));
      if (index < 0) {
        if (!active.size) throw new Error("mission scheduling stalled");
        return;
      }
      const [node] = pending.splice(index, 1);
      active.add(node);
      const { agent } = node.task;
      free.set(agent, free.get(agent) - 1);
      return node;
    },
    finish(node) {
      active.delete(node);
      const { agent, id } = node.task;
      free.set(agent, free.get(agent) + 1);
      done.add(id);
    },
  };
}

export async function scheduleMission(plan, config, run, controller) {
  const work = queue(graph(plan, config), config, config.schedule ?? "layered");
  const active = new Set();
  while (true) {
    while (!controller.signal.aborted) {
      const node = work.take();
      if (!node) break;
      const job = run(node.task).catch(error => controller.abort(error)).finally(() => {
        active.delete(job);
        work.finish(node);
      });
      active.add(job);
    }
    // On failure drain all outstanding writes before releasing the lock.
    if (!active.size) break;
    await Promise.race(active);
  }
  controller.signal.throwIfAborted();
}

function simulate(nodes, config, policy) {
  const work = queue(nodes, config, policy);
  const active = new Map();
  const timeline = [];
  let elapsed = 0, peak = 0;
  while (true) {
    let node;
    while ((node = work.take())) {
      const { id, agent } = node.task;
      const end = elapsed + node.duration;
      active.set(node, end);
      timeline.push({ id, agent, start: elapsed, end });
    }
    if (!active.size) break;
    peak = Math.max(peak, active.size);
    elapsed = Math.min(...active.values());
    for (const [item, end] of active) {
      if (end === elapsed) {
        active.delete(item);
        work.finish(item);
      }
    }
  }
  return { policy, elapsed, peak, timeline };
}

export function capacityReport(plan, config) {
  const nodes = graph(plan, config);
  const path = [];
  const root = nodes.reduce((a, b) => a.rank >= b.rank ? a : b);
  for (let node = root; node; node = node.next) path.push(node.task.id);
  const workers = config.workers.map(({ agent, slots }) => {
    const assigned = nodes.filter(n => n.task.agent === agent);
    const work = assigned.reduce((sum, n) => sum + n.duration, 0);
    return { agent, slots, tasks: assigned.length, work, lowerBound: Math.ceil(work / slots) };
  });
  const total = workers.reduce((sum, w) => sum + w.work, 0);
  return {
    ...(plan.spend && { spend: {
      ...plan.spend,
      parallelReservations: Math.min(config.concurrency, Math.floor(plan.spend.limitMicros / plan.spend.reserveMicros)),
      fullPlanFitsAtReserve: Math.floor(plan.spend.limitMicros / plan.spend.reserveMicros) >= plan.maximum,
    } }),
    ...(plan.handoffs && { handoffs: plan.handoffs }),
    selected: config.schedule ?? "layered", concurrency: config.concurrency, maximum: plan.maximum,
    criticalPath: path, criticalDuration: root.rank, workers,
    lowerBound: Math.max(root.rank, Math.ceil(total / config.concurrency), ...workers.map(w => w.lowerBound)),
    schedules: policies.map(policy => simulate(nodes, config, policy)),
  };
}
