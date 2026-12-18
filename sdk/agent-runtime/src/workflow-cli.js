// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { readFile } from "node:fs/promises";
import { Fabric } from "./index.js";
import { WorkflowPolicyError, analyzeWorkflow, preflightWorkflow, runWorkflow, validateWorkflow, workflowStatus } from "./workflow.js";

export async function workflowCommand(args) {
  const [command, file, checkpoint] = args;
  const print = data => console.log(JSON.stringify(data, null, 2));
  if (command === "status" && args.length === 2) {
    print(workflowStatus(file));
    return 0;
  }
  const execute = ["run", "resume"].includes(command);
  const guarded = execute && args.length === 5 && args[3] === "--policy";
  const analyze = command === "analyze" && [2, 3].includes(args.length);
  const validate = command === "validate";
  const preflight = command === "preflight";
  if (!analyze && !((validate || preflight) && args.length === 2) &&
      !(execute && (args.length === 3 || guarded))) {
    throw new Error("expected analyze PLAN [POLICY], validate|preflight PLAN, status CHECKPOINT or run|resume PLAN CHECKPOINT [--policy FILE]");
  }
  let source;
  const text = await readFile(file, "utf8");
  try { source = JSON.parse(text); } catch { throw new Error("invalid workflow JSON"); }
  let policy;
  if (guarded || (analyze && args.length === 3)) {
    const data = await readFile(guarded ? args[4] : checkpoint, "utf8");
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
  const client = new Fabric({
    baseUrl: process.env.FABRIC_AGENT_URL,
    token: process.env.FABRIC_AGENT_TOKEN,
    fetch: (url, init) => fetch(url, {
      ...init, signal: init.signal ?? controller.signal, redirect: "error",
    }),
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (preflight) {
      const report = await preflightWorkflow(client, source, { signal: controller.signal });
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
      if (preflight) return 130;
      console.error("Detached. Remote sessions may continue. Use workflow resume to reconnect.");
      return 130;
    }
    throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
