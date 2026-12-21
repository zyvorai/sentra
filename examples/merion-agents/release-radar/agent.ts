// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from "@zyvor/sentra-agent";

const project = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i;
type Release = {draft: boolean; prerelease: boolean; tag_name: string; published_at: string; body: string | null};

export default defineAgent({
  async run(ctx) {
    const data = ctx.input as {repos: string[]; keywords?: string[]; hours?: number};
    if (!Array.isArray(data?.repos) || !data.repos.length || data.repos.length > 4
        || data.repos.some(r => typeof r !== "string" || !project.test(r))) throw Error("Supply 1 to 4 owner/repo names");
    const {hours = 24, keywords = []} = data;
    if (!Number.isInteger(hours) || hours < 1 || hours > 720 || !Array.isArray(keywords)
        || keywords.length > 8 || keywords.some(k => typeof k !== "string" || !k.trim() || k.length > 64)) {
      throw Error("Invalid time window or keywords");
    }
    const now = Date.now();
    const since = now - hours * 3600000;
    const reports = [];
    for (const repo of new Set(data.repos.map(r => r.toLowerCase()))) {
      try {
        const response = await ctx.fetch("https://api.github.com/repos/" + repo + "/releases?per_page=20", {
          method: "GET", redirect: "error", headers: {Accept: "application/vnd.github+json", "User-Agent": "Sentra-Release-Radar"},
        });
        if (!response.ok) {
          reports.push({repo, error: "HTTP " + response.status});
          continue;
        }
        const raw = await response.text();
        if (raw.length > 2000000) throw Error("Oversized page");
        const rows: Release[] = JSON.parse(raw);
        if (!Array.isArray(rows) || rows.length > 20) throw Error("Invalid page");
        const releases = [];
        for (const row of rows) {
          if (row.draft === true || row.prerelease === true) continue;
          const tag = row.tag_name;
          const date = Date.parse(row.published_at);
          if (row.draft !== false || row.prerelease !== false || !Number.isFinite(date)
              || typeof tag !== "string" || !tag.trim() || tag.length > 200 || tag === "." || tag === ".."
              || (row.body !== null && typeof row.body !== "string")) throw Error("Invalid release");
          if (date < since || date > now) continue;
          const index = (tag + " " + (row.body ?? "")).toLowerCase();
          const matches = keywords.filter(k => index.includes(k.trim().toLowerCase()));
          if (keywords.length && !matches.length) continue;
          releases.push({tag, published: new Date(date).toISOString(), matches,
            url: "https://github.com/" + repo + "/releases/tag/" + encodeURIComponent(tag)});
        }
        releases.sort((a,b) => b.published.localeCompare(a.published));
        reports.push({repo, fullPage: rows.length === 20, count: releases.length, latest: releases.slice(0, 5)});
      } catch {
        reports.push({repo, error: "Unavailable or invalid release data"});
      }
    }
    if (reports.every(r => "error" in r)) throw Error("All release sources failed");
    return {since: new Date(since).toISOString(), partial: reports.some(r => "error" in r), reports};
  },
});
