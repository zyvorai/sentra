// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** A readable, printable copy of a signed evidence pack: one self-contained HTML page (print it to PDF from the
 *  browser). The signature belongs to the JSON file; this page prints the digest and signer so the two can be matched,
 *  and says plainly that the page itself is not signed. Every value is escaped, because subjects and agent names are
 *  written by agents and people. */

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const asObj = (v: unknown): Obj => (isObj(v) ? v : {})
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function table(head: string[], rows: unknown[][], empty = 'None.'): string {
  if (rows.length === 0) return `<p class="none">${esc(empty)}</p>`
  const th = head.map((h) => `<th>${esc(h)}</th>`).join('')
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`
}

const counts = (o: unknown): unknown[][] => Object.entries(asObj(o)).map(([k, v]) => [k, v])

/** The page for a signed pack (`{bundle, digest, signature, signer}`). Throws when it is not one. */
export function evidenceReportHtml(signed: unknown): string {
  const s = asObj(signed)
  const b = asObj(s.bundle)
  if (!isObj(s.bundle) || typeof b.format !== 'string') throw new Error('This is not an evidence pack.')
  const period = asObj(b.period)
  const chain = asObj(b.audit_chain)
  const sessions = asObj(b.sessions)
  const approvals = asObj(b.approvals)
  const spend = asObj(b.spend)
  const refusals = asObj(b.refusals)
  const priced = typeof spend.cost === 'number'
  const sections = [
    `<h2>Audit chain</h2>${table(
      ['Check', 'Value'],
      [
        ['Chain verified', chain.verified === true ? 'yes' : 'NO'],
        ['Broken at', chain.broken_at ?? 'n/a'],
        ['Entries in the period', chain.period_entries],
        ['First and last entry', `${chain.first_seq ?? '–'} to ${chain.last_seq ?? '–'}`],
        ['Last entry hash', chain.last_hash ?? '–'],
      ],
    )}`,
    `<h2>Sessions</h2><p>${esc(sessions.total ?? 0)} sessions, ${esc(sessions.brokered_requests ?? 0)} brokered requests.</p>
     <h3>By status</h3>${table(['Status', 'Sessions'], counts(sessions.by_status))}
     <h3>By agent</h3>${table(['Agent', 'Sessions'], counts(sessions.by_agent))}`,
    `<h2>Approvals</h2><p>${esc(approvals.total ?? 0)} approvals, ${esc(approvals.pending ?? 0)} still pending.</p>
     ${table(['Decision', 'Count'], counts(approvals.by_decision))}
     ${table(
       ['Kind', 'Subject', 'Status', 'Asked', 'Decided', 'Waited (s)'],
       asArr(approvals.items).map((a) => {
         const i = asObj(a)
         return [i.kind, i.subject, i.status, i.created_at, i.decided_at ?? '–', i.waited_seconds ?? '–']
       }),
       'No approvals in this period.',
     )}`,
    `<h2>Refusals</h2><p>${esc(refusals.total ?? 0)} requests the runtime refused (${esc(refusals.listed ?? 0)} listed).</p>
     ${table(['Action', 'Count'], counts(refusals.by_action), 'Nothing was refused.')}
     ${table(
       ['Entry', 'At', 'Action', 'Subject'],
       asArr(refusals.items).map((r) => {
         const i = asObj(r)
         return [i.seq, i.at, i.action, i.subject ?? '–']
       }),
       'No refusals listed.',
     )}`,
    `<h2>Emergency stops</h2>${table(
      ['Entry', 'At', 'Action', 'Subject'],
      asArr(b.emergency_stops).map((r) => {
        const i = asObj(r)
        return [i.seq, i.at, i.action, i.subject ?? '–']
      }),
      'No emergency stops in this period.',
    )}`,
    `<h2>Model spend</h2><p>${esc(spend.calls ?? 0)} calls (${esc(spend.failed_calls ?? 0)} failed), ${esc(spend.prompt_tokens ?? 0)} prompt and ${esc(spend.completion_tokens ?? 0)} completion tokens.
     ${priced ? `Cost ${esc((spend.cost as number).toFixed(2))} ${esc(spend.currency ?? '')}.` : 'No prices are set, so no cost is shown.'}
     ${esc(spend.unpriced_calls ?? 0)} calls could not be priced.</p>
     ${table(['Model', 'Calls'], Object.entries(asObj(spend.by_model)).map(([k, v]) => [k, asObj(v).calls]))}`,
    `<h2>Agents</h2>${table(
      ['Agent', 'Version', 'Owner'],
      asArr(b.agents).map((a) => {
        const i = asObj(a)
        return [i.name, i.version, i.owner ?? 'nobody named']
      }),
      'No agents deployed.',
    )}`,
  ].join('\n')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sentra evidence, ${esc(period.from)} to ${esc(period.to)}</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#111}
h1{font-size:1.6rem}h2{margin-top:2rem;border-bottom:1px solid #999}h3{font-size:1rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0}th,td{border:1px solid #bbb;padding:.25rem .5rem;text-align:left;vertical-align:top;word-break:break-word}
th{background:#eee}.none{color:#555}code{word-break:break-all}.note{border:1px solid #999;padding:.5rem;background:#f6f6f6}
@media print{body{margin:0}h2{break-after:avoid}tr{break-inside:avoid}}
</style></head><body>
<h1>Sentra evidence report</h1>
<p>Period ${esc(period.from)} to ${esc(period.to)}. Generated ${esc(b.generated_at)}. Format ${esc(b.format)}.</p>
<p class="note">This page is a readable copy. It is <strong>not signed</strong>: the signed file is the JSON pack it came from.
To check the pack, verify the JSON (it carries the signature), then compare the digest and signer below with the ones in that file.<br>
Digest <code>${esc(s.digest)}</code><br>Signer <code>${esc(s.signer)}</code></p>
${sections}
<p class="none">${esc(b.masking)}</p>
</body></html>`
}
