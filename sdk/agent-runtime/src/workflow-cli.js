// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { Sentra } from "./index.js";
import { compareWorkflows, settleWorkflowRetry, fundWorkflowRetry, workflowUsage, workflowHistory, retryWorkflow, WorkflowPolicyError, reconcileWorkflow, analyzeWorkflow, preflightWorkflow, runWorkflow, validateWorkflow, workflowStatus } from "./workflow.js";

function retryOptions(args) {
  const options = {};
  for (let i = 3; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!value || value.startsWith("--")) throw new Error("expected a retry option value");
    if (flag === "--step") (options.steps ??= []).push(value);
    else if (flag === "--out" && !options.destination) options.destination = value;
    else if (flag === "--policy" && !options.policyFile) options.policyFile = value;
    else throw new Error("invalid or duplicate retry option");
  }
  return options;
}

export async function workflowCommand(args) {
  const [command, file, checkpoint] = args;
  const print = data => console.log(JSON.stringify(data, null, 2));
  if (command === "diff") {
    if (![3, 4].includes(args.length)) throw new Error("expected diff BASELINE CANDIDATE [OPTIONS]");
    const values = [];
    for (const path of args.slice(1)) {
      const data = await readFile(path, "utf8");
      try { values.push(JSON.parse(data)); } catch { throw new Error("invalid workflow comparison JSON"); }
    }
    const report = compareWorkflows(...values);
    print(report);
    return report.passed ? 0 : 2;
  }
  if (command === "history") {
    const paths = args.slice(1);
    let limits;
    if (paths.length >= 3 && paths.at(-2) === "--limits") {
      const data = await readFile(paths.pop(), "utf8");
      paths.pop();
      try { limits = JSON.parse(data); } catch { throw new Error("invalid workflow history limits JSON"); }
    }
    if (paths.some(path => path.startsWith("--"))) throw new Error("unexpected history option");
    const report = workflowHistory(paths, limits);
    print(report);
    return report.passed ? 0 : 2;
  }
  if (command === "status" && args.length === 2) {
    print(workflowStatus(file));
    return 0;
  }
  const settle = command === "settle" && args.length === 4;
  const funding = command === "fund-retry" && args.length >= 4;
  const usage = command === "usage" && args.length >= 4;
  const retry = command === "retry" && args.length >= 3 ? retryOptions(args) : null;
  const reconcile = command === "reconcile";
  const apply = reconcile && args.length > 3 && args.at(-1) === "--apply";
  const count = args.length - Number(apply);
  const execute = ["run", "resume"].includes(command);
  const guarded = (execute || reconcile) && count === 5 && args[3] === "--policy";
  const analyze = command === "analyze" && [2, 3].includes(args.length);
  const validate = command === "validate";
  const preflight = command === "preflight";
  if (!settle && !funding && !usage && !retry && !analyze && !((validate || preflight) && args.length === 2) &&
      !((execute || reconcile) && (count === 3 || guarded))) {
    throw new Error("expected retry PLAN CHECKPOINT [--step ID] [--out FILE] [--policy FILE], analyze PLAN [POLICY], validate|preflight PLAN, status CHECKPOINT or run|resume|reconcile PLAN CHECKPOINT [--policy FILE] (reconcile accepts --apply last)");
  }
  let source;
  const text = await readFile(file, "utf8");
  try { source = JSON.parse(text); } catch { throw new Error("invalid workflow JSON"); }
  let policy;
  if (retry?.policyFile || guarded || (analyze && args.length === 3)) {
    const data = await readFile(retry?.policyFile ?? (guarded ? args[4] : checkpoint), "utf8");
    try { policy = JSON.parse(data); } catch { throw new Error("invalid workflow policy JSON"); }
  }
  if (analyze) {
    const report = analyzeWorkflow(source, policy);
    print(report);
    return report.passed ? 0 : 2;
  }
  if (validate) {
    print(validateWorkflow(source));
    return 0;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const client = new Sentra({
    baseUrl: (process.env.SENTRA_AGENT_URL || process.env.FABRIC_AGENT_URL),
    token: (process.env.SENTRA_AGENT_TOKEN || process.env.FABRIC_AGENT_TOKEN),
    fetch: (url, init) => fetch(url, {
      ...init, signal: init.signal ?? controller.signal, redirect: "error",
    }),
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (funding) {
      const paths = [];
      let destination, expectedReviewHash;
      for (let i = 3; i < args.length; i++) {
        const arg = args[i];
        if (!arg.startsWith("--")) {
          paths.push(arg);
          continue;
        }
        const value = args[++i];
        if (!value || value.startsWith("--")) throw new Error("missing funding option value");
        if (arg === "--out" && !destination) destination = value;
        else if (arg === "--expect" && !expectedReviewHash) expectedReviewHash = value;
        else throw new Error("unexpected or duplicate funding option");
      }
      if (!paths.length) throw new Error("expected a source checkpoint");
      const data = await readFile(checkpoint, "utf8");
      let settings;
      try { settings = JSON.parse(data); } catch { throw new Error("invalid funding settings JSON"); }
      if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
          Object.keys(settings).some(key => !["policy", "spend", "steps"].includes(key))) {
        throw new Error("invalid funding settings");
      }
      const report = await fundWorkflowRetry(client, source, {
        ...settings, checkpoint: paths[0], history: paths.slice(1), destination, expectedReviewHash, signal: controller.signal,
      });
      print(report);
      return report.status === "blocked" ? 2 : 0;
    }
    if (usage || settle) {
      const data = await readFile(checkpoint, "utf8");
      let settings;
      try { settings = JSON.parse(data); } catch { throw new Error("invalid usage settings JSON"); }
      if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
          Object.keys(settings).some(key => !(settle ? ["policy", "priceFile"] : ["policy", "priceFile", "budget"]).includes(key))) {
        throw new Error("invalid usage settings");
      }
      if (settle) {
        const result = await settleWorkflowRetry(client, source, {
          ...settings, checkpoint: args[3], signal: controller.signal,
        });
        print(result);
        return result.passed ? 0 : 2;
      }
      const report = await workflowUsage(client, source, {
        ...settings, checkpoints: args.slice(3), signal: controller.signal,
      });
      print(report);
      return report.partial || !report.settled || report.budget?.state === "reached" ? 2 : 0;
    }
    if (retry) {
      const report = retryWorkflow(client, source, {
        checkpoint, policy, steps: retry.steps, destination: retry.destination,
      });
      print(report);
      return report.sessions ? 0 : 2;
    }
    if (preflight) {
      const report = await preflightWorkflow(client, source, { signal: controller.signal });
      print(report);
      return report.ready ? 0 : 2;
    }
    if (reconcile) {
      const report = await reconcileWorkflow(client, source, {
        checkpoint, policy, apply, signal: controller.signal,
      });
      print(report);
      return report.ready ? 0 : 2;
    }
    await runWorkflow(client, source, {
      checkpoint, policy, resume: command === "resume", signal: controller.signal,
    });
    const status = workflowStatus(checkpoint);
    print(status);
    return status.jobs.every(job => job.status === "completed") ? 0 : 2;
  } catch (error) {
    if (error instanceof WorkflowPolicyError) {
      print(error.report);
      return 2;
    }
    if (controller.signal.aborted) {
      if (settle || funding || usage || preflight || reconcile) return 130;
      console.error("Detached. Remote sessions may continue. Use workflow resume to reconnect.");
      return 130;
    }
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
