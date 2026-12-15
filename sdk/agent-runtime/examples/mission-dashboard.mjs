// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { missionSnapshot, renderMissionDashboard } from "@zyvor/sentra-agent/workflow";
import { dashboardPage } from "../src/mission-dashboard.js";

const [command, checkpoint, output, ...extra] = process.argv.slice(2);
if (!checkpoint || extra.length || !["serve", "export", "inspect"].includes(command) ||
    (command === "export") !== (output !== undefined)) {
  throw new Error("Expected serve <checkpoint>, inspect <checkpoint> or export <checkpoint> <new.html>");
}
const initial = missionSnapshot(checkpoint);
if (command === "inspect") console.log(JSON.stringify(initial, null, 2));
if (command === "export") {
  await writeFile(output, renderMissionDashboard(checkpoint), { flag: "wx", mode: 0o600 });
}
if (command === "serve") {
  const path = "/" + randomBytes(24).toString("hex");
  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const host = "127.0.0.1:" + server.address().port;
    const fail = status => { response.writeHead(status); response.end(); };
    if (request.headers.host !== host || ![path, path + "?view=live", path + "?view=pause", path + "?view=json"].includes(request.url)) {
      return fail(404);
    }
    if (request.method !== "GET") return fail(405);
    try {
      const snapshot = missionSnapshot(checkpoint);
      if (snapshot.runId !== initial.runId) return fail(409);
      const json = request.url.endsWith("?view=json");
      const body = json ? JSON.stringify(snapshot) :
        dashboardPage(snapshot, request.url.endsWith("?view=pause") ? "pause" : "live");
      response.setHeader("Content-Type", (json ? "application/json" : "text/html") + "; charset=utf-8");
      response.end(body);
    } catch {
      fail(503);
    }
  });
  server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port + path));
}
