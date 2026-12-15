// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { missionSnapshot } from "./mission-monitor.js";

const labels = {
  planning: "Preparing plan", plan_review: "Awaiting plan approval", running: "In progress",
  delivery_review: "Awaiting delivery approval", completed: "Completed", needs_review: "Needs review",
  declined: "Declined", interrupted: "Interrupted", budget_paused: "Paused by spending policy",
  funded: "Limit approved · awaiting resume",
};

const style = `
*{box-sizing:border-box}
body{margin:0;background:#f5f6f8;color:#162132;font:15px/1.5 system-ui,sans-serif}
main{width:min(1152px,94%);margin:auto;padding:30px 0 56px}
header,.row,nav{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}
header{border-bottom:1px solid #d7dee7;padding-bottom:18px}
.brand,h1,h2,h3,p{margin:0}
.brand{font-size:17px;font-weight:750;letter-spacing:.13em}
.brand:before{content:"";display:inline-block;background:#ff702e;width:12px;height:12px;border-radius:4px;margin-right:10px}
h1{font-size:clamp(26px,4vw,40px);letter-spacing:-.04em;line-height:1.15;margin:28px 0 10px}
h2{font-size:20px;letter-spacing:-.02em;margin:30px 0 12px}
h3{font-size:17px;overflow-wrap:anywhere}
small,.sub,footer,dt{font-size:13px;color:#53647a}
code{font:13px ui-monospace,monospace;overflow-wrap:anywhere}
a{color:#1455ad;text-underline-offset:3px}
.metrics,.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(235px,100%),1fr));gap:12px}
.metrics{margin-top:24px}
article,.metric,details{background:white;border:1px solid #dce2ea;border-radius:15px;padding:18px;min-width:0}
.metric strong{display:block;font-size:30px;font-weight:660;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
progress{width:100%;accent-color:#2463cb;height:9px}
.stage{padding:6px 0 12px 18px;border-left:2px solid #cfd9e7;margin-left:5px}
.stage>p{font-size:12px;font-weight:750;color:#465a73;text-transform:uppercase;letter-spacing:.09em;margin:0 0 10px}
article:target{outline:3px solid #215fc4}
.tag{font-size:12px;font-weight:660;padding:4px 10px;border-radius:20px;background:#eaf0f6;color:#364659;text-transform:capitalize}
.awaiting_handoff,.working,.retrying,.reviewing,.revising,.running{color:#174d9d;background:#e5efff}
.accepted,.completed{color:#126447;background:#def5ed}
.withheld,.blocked,.failed,.rejected,.interrupted,.needs_review{color:#9a3023;background:#ffebe7}
dl{display:grid;grid-template-columns:auto 1fr;gap:7px 14px;margin:14px 0 0}
dd{margin:0;overflow-wrap:anywhere;font-size:13px}
summary{font-weight:650;cursor:pointer}
details{margin-top:22px}
.scroll{overflow:auto}
table{border-collapse:collapse;width:100%;text-align:left;font-size:13px;margin-top:14px}
td,th{border-top:1px solid #e1e5eb;padding:10px 7px;white-space:nowrap}
footer{margin-top:20px}
nav{justify-content:flex-start;gap:16px}
@media(max-width:540px){.metrics{grid-template-columns:1fr 1fr}.metric{padding:12px}.metric strong{font-size:24px}.stage{padding-left:10px}}
@media print{body{background:white}main{width:100%;padding:0}article,.metric{break-inside:avoid}nav{display:none}.metrics{grid-template-columns:repeat(4,1fr)}}
`;

// Values are projected and validated by missionSnapshot. No user prose,
// arbitrary HTML, URLs, remote resources or executable scripts enter the page.
function links(ids) {
  return ids.map(id => `<a href="#task-${id}">${id}</a>`).join(", ") || "None";
}

function card(task) {
  const line = (label, value) => `<dt>${label}</dt><dd>${value}</dd>`;
  return `<article id="task-${task.id}">
    <div class="row"><h3>${task.id}</h3><span class="tag ${task.status}">${task.status.replaceAll("_", " ")}</span></div>
    <dl>${line("Worker", task.agent)}${line("Capability", task.capability)}
    ${line("Rounds", task.rounds)}${line("Requires", links(task.needs))}
    ${line("Reads from", links(task.collect))}
    ${task.origins ? line("All sources", links(task.origins)) + line("Review required", links(task.review)) : ""}
    ${task.blockedBy.length ? line("Blocked by", links(task.blockedBy)) : ""}</dl>
  </article>`;
}

export function dashboardPage(view, mode) {
  const { phase, counts, tasks, sessions, limit, maximum, revisions } = view;
  const spend = view.spend;
  const money = n => (n / 1_000_000).toFixed(6);
  const attention = counts.blocked + counts.rejected + counts.failed + counts.withheld + counts.awaiting_handoff;
  const layers = [...new Set(tasks.map(t => t.layer))].sort((a, b) => a - b);
  const metric = (label, value, detail) =>
    `<section class="metric"><div class="sub">${label}</div><strong>${value}</strong>${detail}</section>`;
  const live = mode === "live" && ["planning", "plan_review", "running", "delivery_review"].includes(phase);
  const controls = mode === "static" ? "Saved snapshot" :
    `<nav><a href="?view=${live ? "pause" : "live"}">${live ? "Pause refresh" : "Refresh now"}</a>
    <a href="?view=json">JSON snapshot</a></nav>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  ${live ? '<meta http-equiv="refresh" content="3">' : ""}
  <title>Sentra · ${labels[phase]}</title><style>${style}</style></head>
  <body><main><header><div class="brand">SENTRA</div>${controls}</header>
  <h1>${labels[phase]}</h1>
  <div class="row"><code>${view.runId}</code><small>Last update ${view.updatedAt}</small></div>
  <div class="metrics">
  ${metric("Accepted tasks", counts.accepted + " / " + tasks.length,
    `<progress aria-label="Accepted tasks" value="${counts.accepted}" max="${tasks.length || 1}"></progress>`)}
  ${metric("Sessions used", sessions.length + " / " + limit, `<small>${view.remaining} remaining under cap</small>`)}
  ${metric("Revision attempts", revisions, `<small>${view.retries} retries · Plan maximum · ${maximum ?? "Pending"} sessions</small>`)}
  ${metric("Needs attention", attention, `<small>${counts.awaiting_handoff} awaiting approval · ${counts.withheld} withheld · ${counts.failed} failed · ${counts.rejected} rejected · ${counts.blocked} blocked</small>`)}
  </div>
  ${spend ? `<section class="metric"><h2>Mission spending · ${spend.currency}</h2>
    <p>${money(spend.spentMicros)} recorded of ${money(spend.limitMicros)} · ${money(spend.reservedMicros)} reserved</p>
    <small>${spend.reason ? spend.reason.replaceAll("_", " ") : "Estimated from session audits"}</small></section>` : ""}
  ${view.funding?.length ? `<details><summary>Approved limit increases (${view.funding.length})</summary>
  <div class="scroll"><table><thead><tr><th>Approved</th><th>Previous</th><th>New limit</th><th>Recorded cost</th><th>Sessions</th></tr></thead>
  <tbody>${view.funding.map(f => `<tr><td>${f.approvedAt}</td><td>${money(f.fromMicros)}</td><td>${money(f.toMicros)}</td>
    <td>${money(f.spentMicros)}</td><td>${f.sessions}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
  <h2>Task dependencies</h2>
  <p class="sub">Schedule · ${view.schedule}. Reviewer · ${view.reviewer}. Only tasks listed under “Reads from” share their answers.</p>
  ${layers.map(layer => `<section class="stage"><p>Stage ${layer}</p>
    <div class="cards">${tasks.filter(t => t.layer === layer).map(card).join("")}</div></section>`).join("") ||
    "<p>Waiting for a validated plan.</p>"}
  <details><summary>Session history (${sessions.length})</summary><div class="scroll">
  <table><thead><tr><th>Task</th><th>Role</th><th>Agent</th><th>Round</th><th>Attempt</th><th>State</th><th>Session ID</th></tr></thead>
  <tbody>${sessions.map(s => `<tr><td>${s.taskId || "Plan"}</td><td>${s.role}</td><td>${s.agent}</td>
    <td>${s.round}</td><td>${s.attempt}</td><td>${s.status}</td><td><code>${s.sessionId ?? "Unconfirmed"}</code></td></tr>`).join("")}</tbody>
  </table></div></details>
  <footer>${live ? "Refreshes every 3 seconds. " : ""}Local checkpoint only. Session states reflect the last recorded activity.
  Make approval decisions in the mission terminal.</footer></main></body></html>`;
}

export function renderMissionDashboard(checkpoint) {
  return dashboardPage(missionSnapshot(checkpoint), "static");
}
