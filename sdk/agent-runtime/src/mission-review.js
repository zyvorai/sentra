// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runMission } from "./mission.js";
import { digest } from "./workflow-plan.js";
import { lock, readState, save } from "./workflow-store.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const identifier = /^[A-Za-z0-9_-]{1,64}$/;
const hash = /^[a-f0-9]{64}$/;
const phases = ["plan", "handoff", "delivery"];
const outcomes = ["approved", "declined", "cancelled", "error"];
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);

function check(condition, message = "invalid mission decision journal") {
  if (!condition) throw new Error(message);
}

function keys(value, expected) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key)));
}

function checksum(runId, entry) {
  const { sequence, invocation, operator, phase, taskId, outcome, requestedAt,
    decidedAt, requestDigest, previous } = entry;
  return digest(["mission-decision-v1", runId, sequence, invocation, operator, phase,
    taskId, outcome, requestedAt, decidedAt, requestDigest, previous]);
}

function loadJournal(path, expectedHead) {
  const file = lstatSync(path);
  check(file.isFile() && !(file.mode & 0o077), "expected a private decision journal");
  const data = JSON.parse(readFileSync(path, "utf8"));
  keys(data, ["version", "runId", "entries"]);
  check(data.version === 1 && valid(data.runId, uuid) && Array.isArray(data.entries) && data.entries.length);
  let head = null;
  let anchored = expectedHead === undefined;
  for (const [index, entry] of data.entries.entries()) {
    keys(entry, ["sequence", "invocation", "operator", "phase", "taskId", "outcome",
      "requestedAt", "decidedAt", "requestDigest", "previous", "hash"]);
    check(entry.sequence === index + 1 && valid(entry.invocation, uuid) &&
      valid(entry.operator, identifier) && phases.includes(entry.phase) && outcomes.includes(entry.outcome) &&
      (entry.phase === "handoff" ? valid(entry.taskId, identifier) : entry.taskId === null) &&
      valid(entry.requestDigest, hash) && entry.previous === head &&
      entry.hash === checksum(data.runId, entry));
    for (const time of [entry.requestedAt, entry.decidedAt]) {
      check(typeof time === "string" && Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time);
    }
    head = entry.hash;
    if (head === expectedHead) anchored = true;
  }
  check(anchored, "trusted decision hash missing from journal");
  return { ...data, head };
}

export function readMissionDecisions(checkpoint, { expectedHead } = {}) {
  const path = resolve(checkpoint);
  const state = readState(path);
  const journal = loadJournal(path + ".decisions", expectedHead);
  check(state.kind === "mission" && journal.runId === state.runId, "decision journal belongs to another mission");
  const counts = Object.fromEntries(outcomes.map(key => [key, 0]));
  const invocations = new Set();
  for (const entry of journal.entries) {
    counts[entry.outcome]++;
    invocations.add(entry.invocation);
  }
  return { ...journal, counts, invocations: invocations.size };
}

// A companion file keeps approval data out of the execution checkpoint.
// The mission never treats a prior record as consent.
export async function runReviewedMission(client, source, options) {
  const { operator, expectedHead, approve, approveHandoff, checkpoint, signal, ...rest } = options;
  check(valid(operator, identifier), "expected an operator label");
  check(typeof approve === "function" && (approveHandoff === undefined || typeof approveHandoff === "function"),
    "invalid review callback");
  check(typeof checkpoint === "string" && checkpoint.trim(), "expected a checkpoint");
  signal?.throwIfAborted();
  const path = resolve(checkpoint);
  const journalPath = path + ".decisions";
  const invocation = randomUUID();
  const unlock = lock(journalPath);
  try {
    let head = null;
    if (lstatSync(journalPath, { throwIfNoEntry: false })) {
      check(rest.resume === true, "decision journal exists");
      head = readMissionDecisions(path, { expectedHead }).head;
    } else {
      check(expectedHead === undefined, "trusted decision hash missing from journal");
    }

    const wrap = (callback, handoff) => async request => {
      const state = readState(path);
      const phase = handoff ? "handoff" : request.phase;
      const taskId = handoff ? request.taskId : null;
      check(state.kind === "mission" && valid(state.runId, uuid) && phases.includes(phase));
      if (handoff) check(valid(taskId, identifier) && request.runId === state.runId);
      const requestedAt = new Date().toISOString();
      const requestDigest = digest(request);
      let outcome = "error";
      try {
        signal?.throwIfAborted();
        const answer = await callback(request);
        signal?.throwIfAborted();
        outcome = answer === true ? "approved" : "declined";
        return answer === true;
      } finally {
        if (signal?.aborted) outcome = "cancelled";
        let entries = [];
        if (head === null) {
          check(!lstatSync(journalPath, { throwIfNoEntry: false }), "unexpected decision journal");
        } else {
          const current = loadJournal(journalPath, head);
          check(current.runId === state.runId && current.head === head, "decision journal changed during review");
          entries = current.entries;
        }
        const entry = { sequence: entries.length + 1, invocation, operator, phase, taskId,
          outcome, requestedAt, decidedAt: new Date().toISOString(), requestDigest, previous: head };
        entry.hash = checksum(state.runId, entry);
        entries.push(entry);
        save(journalPath, { version: 1, runId: state.runId, entries });
        head = entry.hash;
      }
    };
    return await runMission(client, source, {
      ...rest, checkpoint: path, signal, approve: wrap(approve, false),
      ...(approveHandoff && { approveHandoff: wrap(approveHandoff, true) }),
    });
  } finally {
    unlock();
  }
}

export function summarizeMissionDecisions(checkpoints) {
  check(Array.isArray(checkpoints) && checkpoints.length, "expected at least one checkpoint");
  const runs = new Set(), operators = new Map();
  const missions = checkpoints.map(path => {
    const { runId, entries, head, counts, invocations } = readMissionDecisions(path);
    check(!runs.has(runId), "duplicate mission in report");
    runs.add(runId);
    for (const { operator, outcome } of entries) {
      if (!operators.has(operator)) operators.set(operator, { operator, approved: 0, declined: 0, cancelled: 0, error: 0 });
      operators.get(operator)[outcome]++;
    }
    return { runId, head, counts, invocations, decisions: entries.length };
  });
  return { missions, operators: [...operators.values()] };
}
