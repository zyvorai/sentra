// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { createHash } from "node:crypto";
import { validateBrief } from "./brief.js";

const format = "sentra-brief-v1";
const hex = /^[a-f0-9]{64}$/;
const sha = value => createHash("sha256").update(value).digest("hex");

function field(value, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit ||
      /[\uD800-\uDFFF]/u.test(value)) throw new TypeError("invalid brief text");
  return value;
}

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new TypeError("unexpected evidence fields");
  }
}

function section(value) {
  const { source, title, claim, quote, start, end, sourceHash } = value;
  if (!/^[a-zA-Z0-9_-]+$/.test(field(source, 48)) ||
      !Number.isSafeInteger(start) || start < 0 || end !== start + field(quote, 600).length ||
      end > 12000 || typeof sourceHash !== "string" || !hex.test(sourceHash)) {
    throw new TypeError("invalid citation");
  }
  return { source, title: field(title, 160), claim: field(claim, 800), quote, start, end, sourceHash };
}

// Rebuild the schema in a fixed field order. Ignore transport whitespace and
// key order, but retain every character of the original text and quotations.
function payload(objective, sections) {
  if (!Array.isArray(sections) || sections.length < 1 || sections.length > 8) {
    throw new TypeError("expected one to eight findings");
  }
  const rows = Array.from(sections, section);
  if (new Set(rows.map(row => row.source)).size !== rows.length) throw new Error("duplicate source");
  return { format, objective: field(objective, 1500), sections: rows };
}

function documents(config) {
  const { docs } = validateBrief({ objective: config.objective, sources: config.sources, approve: () => false });
  return new Map(docs.map(doc => [doc.id, { title: doc.title, text: field(doc.text, 12000) }]));
}

export function createBriefEvidence(result, config) {
  if (result?.status !== "completed" || result.objective !== config.objective) {
    throw new Error("expected a completed brief with the same objective");
  }
  const docs = documents(config);
  if (!Array.isArray(result.sections) || result.sections.length !== docs.size) {
    throw new Error("incomplete source coverage");
  }
  const data = payload(result.objective, result.sections.map(row => {
    const doc = docs.get(row.source);
    if (!doc || doc.title !== row.title || doc.text.slice(row.start, row.end) !== row.quote) {
      throw new Error("citation does not match the supplied source");
    }
    return { ...row, sourceHash: sha(doc.text) };
  }));
  return { ...data, digest: sha(JSON.stringify(data)) };
}

function checked(bundle, expectedDigest) {
  exactKeys(bundle, ["format", "objective", "sections", "digest"]);
  if (bundle.format !== format) throw new TypeError("unsupported brief format");
  const data = payload(bundle.objective, bundle.sections);
  for (const row of bundle.sections) exactKeys(row, Object.keys(data.sections[0]));
  const actual = sha(JSON.stringify(data));
  if (actual !== bundle.digest) throw new Error("brief checksum mismatch");
  if (expectedDigest !== undefined && actual !== expectedDigest) throw new Error("unexpected brief digest");
  return data;
}

export function verifyBriefEvidence(bundle, config, { expectedDigest } = {}) {
  const data = checked(bundle, expectedDigest);
  const docs = documents(config);
  const issues = [];
  if (config.objective !== data.objective) issues.push({ kind: "objective_changed" });
  for (const row of data.sections) {
    const { source, title, start, end, quote, sourceHash } = row;
    const doc = docs.get(source);
    if (!doc) {
      issues.push({ source, kind: "missing_source" });
      continue;
    }
    docs.delete(source);
    if (doc.title !== title) issues.push({ source, kind: "title_changed" });
    if (sha(doc.text) !== sourceHash) issues.push({ source, kind: "content_changed" });
    if (doc.text.slice(start, end) !== quote) {
      issues.push({ source, kind: doc.text.includes(quote) ? "quote_moved" : "quote_missing" });
    }
  }
  for (const source of docs.keys()) issues.push({ source, kind: "extra_source" });
  return { ok: issues.length === 0, digest: bundle.digest, pinned: expectedDigest !== undefined, issues };
}

export function compareBriefEvidence(before, after) {
  const a = checked(before), b = checked(after);
  const previous = new Map(a.sections.map(row => [row.source, row]));
  const added = [], changed = [];
  for (const row of b.sections) {
    const old = previous.get(row.source);
    if (!old) {
      added.push(row.source);
      continue;
    }
    const fields = ["title", "claim", "quote", "start", "end", "sourceHash"].filter(key => old[key] !== row[key]);
    if (fields.length) changed.push({ source: row.source, fields });
    previous.delete(row.source);
  }
  const retained = (rows, excluded) => rows.map(row => row.source).filter(id => !excluded.includes(id));
  const removed = [...previous.keys()];
  return {
    objectiveChanged: a.objective !== b.objective,
    reordered: retained(a.sections, removed).join(",") !== retained(b.sections, added).join(","),
    added, removed, changed,
  };
}

// Render untrusted content as text. Make invisible formatting characters
// visible so that they cannot change the display order of nearby evidence.
function escape(text) {
  const substitutions = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, c => substitutions[c])
    .replace(/[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
      c => "\\u{" + c.codePointAt(0).toString(16) + "}");
}

export function renderBriefEvidence(bundle, config, options) {
  const report = verifyBriefEvidence(bundle, config, options);
  if (!report.ok) throw new Error("source verification failed");
  const cards = bundle.sections.map((row, i) => `<article>
    <header>Source ${i + 1} · ${escape(row.source)}</header>
    <h2 dir="auto">${escape(row.title)}</h2>
    <p dir="auto">${escape(row.claim)}</p>
    <blockquote dir="auto">${escape(row.quote)}</blockquote>
    <small>UTF-16 range [${row.start}, ${row.end}) · Source SHA-256</small>
    <code>${row.sourceHash}</code>
  </article>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sentra research brief</title>
<style>
body{font:17px/1.55 system-ui,sans-serif;margin:3rem auto;max-width:48rem;padding:0 5%;color:#182436;overflow-wrap:anywhere}
header{font-weight:650;color:#17569a;font-size:.9rem;letter-spacing:.04em}
h1,h2{line-height:1.2;letter-spacing:-.025em}
h1{font-size:clamp(1.8rem,5vw,2.6rem)}
article,footer{border-top:1px solid #cbd5e1;padding:1.6rem 0;break-inside:avoid}
blockquote{margin:1rem 0;padding:.7rem 1rem;border-left:3px solid #286eb4;background:#f1f6fc}
[dir]{white-space:pre-wrap;unicode-bidi:plaintext}
code,small,footer{color:#465974;font-size:.82rem}code{display:block}
@media print{body{margin:0;font-size:11pt}article{padding:1rem 0}}
</style></head><body><main>
<header>SENTRA / RESEARCH BRIEF</header>
<h1 dir="auto">${escape(bundle.objective)}</h1>
<p>${bundle.sections.length} source(s) checked against supplied documents.
Quotes match the cited text. Review the interpretation independently.</p>
${cards}
<footer>Brief SHA-256 · ${report.pinned ? "Matched supplied digest" : "Local checksum only"}
<code>${report.digest}</code></footer></main></body></html>\n`;
}

/** Check the full schema and canonical checksum without requesting source documents. */
export function checkedBriefDigest(bundle) {
  checked(bundle);
  return bundle.digest;
}
