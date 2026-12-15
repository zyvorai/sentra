// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { missionFleet } from "./mission-fleet.js";

function table(labels, rows) {
  const row = (cells, tag) => "<tr>" + cells.map(c => "<" + tag + ">" + c + "</" + tag + ">").join("") + "</tr>";
  if (!rows.length) return "<p>None recorded.</p>";
  return '<div class="scroll"><table><thead>' + row(labels, "th") + "</thead><tbody>" +
    rows.map(cells => row(cells, "td")).join("") + "</tbody></table></div>";
}

function money(micros) {
  const digits = String(micros).padStart(7, "0");
  return digits.slice(0, -6) + "." + digits.slice(-6);
}

// Only render validated checkpoint projections and fixed metric names.
// No file paths, operator labels, task inputs or session IDs in this page.
export function renderMissionFleet(checkpoints, options) {
  const { generatedAt, totals, missions, deployments, currencies, violations } = missionFleet(checkpoints, options);
  const metric = (label, value) => '<div class="metric">' + label + "<strong>" + value + "</strong></div>";
  const run = m => "<code>" + m.runId + "</code>";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>Sentra · Mission fleet</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:#f6f7fa;color:#172336;font:15px/1.5 system-ui,sans-serif}
  main{width:min(1180px,94%);margin:auto;padding:32px 0}header{font-weight:750;letter-spacing:.12em}
  header:before{content:"";display:inline-block;background:#ff702e;width:12px;height:12px;border-radius:4px;margin-right:10px}
  h1{font-size:34px;letter-spacing:-.04em;margin:18px 0 0}h2{margin:30px 0 10px;font-size:20px}
  p,.metric{color:#53647a}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
  .metric,.scroll{background:white;border:1px solid #d7dee7;border-radius:14px;overflow:auto}
  .metric{padding:16px}.metric strong{display:block;color:#162132;font-size:28px}
  table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums;font-size:13px}
  td,th{padding:10px 12px;border-bottom:1px solid #e4e8ed}th{color:#415471;background:#f1f4f8}
  code{white-space:nowrap}.issue{color:#9a3023;font-weight:600}
  @media print{body{background:white}main{width:100%}.scroll{overflow:visible}code,td{white-space:normal;overflow-wrap:anywhere}table{table-layout:fixed;font-size:10px}td,th{padding:4px}tr{break-inside:avoid}}
  </style></head><body><main><header>SENTRA</header><h1>Mission fleet</h1>
  <p>Local checkpoint snapshot · ${generatedAt}</p><div class="metrics">
  ${metric("Completed", totals.completed + " / " + totals.missions)}
  ${metric("Awaiting review", totals.waiting)}${metric("Stale", totals.stale)}
  ${metric("Blocked tasks", totals.blocked)}${metric("Retries", totals.retries)}
  ${metric("Budget pauses", totals.paused)}</div>
  ${violations.length ? '<h2 class="issue">Thresholds exceeded</h2>' +
    table(["Metric", "Recorded", "Maximum"], violations.map(v => [v.metric, v.actual, v.maximum])) : ""}
  <h2>Missions</h2>${table(["Run", "Phase", "Attention", "Accepted", "Sessions", "Updated"],
    missions.map(m => [run(m), m.phase, m.flags.length ? '<span class="issue">' + m.flags.join(", ") + "</span>" : "—",
      m.accepted + " / " + m.tasks, m.sessions, m.updatedAt]))}
  <h2>Blocked work</h2>${table(["Run", "Source task", "Outcome", "Blocked descendants"],
    missions.flatMap(m => m.blockers.filter(b => b.blocked.length).map(b =>
      [run(m), b.taskId, b.cause, b.blocked.join(", ")])))}
  <h2>Deployment sessions</h2>${table(["Deployment", "Role", "Total", "Completed", "Failed", "Expired", "Cancelled", "Unresolved", "Retries"],
    deployments.map(d => [d.agent, d.role, d.sessions, d.completed, d.failed, d.expired, d.cancelled, d.unresolved, d.retries]))}
  <h2>Recorded spending</h2>${table(["Currency", "Missions", "Recorded", "Reserved", "Combined limits"],
    currencies.map(c => [c.currency, c.missions, money(c.spentMicros), money(c.reservedMicros), money(c.limitMicros)]))}
  <p>${totals.unguarded} missions without spending data. These estimates reflect the last saved checkpoint.
  Staleness measures time since an update and cannot confirm a stalled runtime.</p></main></body></html>`;
}
