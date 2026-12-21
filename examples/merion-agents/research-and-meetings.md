# Release monitoring and meeting advice

Bundle and deploy each directory as an independent Node 22 agent. Run
`node --test scripts/research-agents.test.mjs` from the repository root with the
agent SDK dependencies installed for offline contract tests.

## Release radar

Once release-radar is deployed, use an authenticated Python SDK client to schedule it.

```python
client.create_schedule(
    "release-radar", "0 8 * * *",
    input={"repos": ["kubernetes/kubernetes", "k3s-io/k3s"],
           "keywords": ["storage", "network"], "hours": 26},
    bounds={"max_duration_secs": 90},
)
```

This sends repository names to GitHub. Use public projects only. Each run
reads the first 20 releases per repository without authentication. Allow the
GitHub API through the broker and budget for rate limits. The window is relative
to execution time. Overlapping runs may repeat tags. Deduplicate by URL.
An empty keyword list matches every stable release. Matching uses substrings
in tags and notes. Only the latest five matches per project are returned.
Check fullPage for potentially incomplete history and partial for unavailable
sources. If all sources fail the run fails. No release notes go to a model.

## Meeting advisor

Replace the example socket URL and model in meeting-advisor/pack.json and
bind the llm credential through the host before deployment. Use a vision model
for optional frames. Agenda, reviewed excerpts and any supplied frame go to
that model. Remove sensitive content first. Text-only meetings need no image.
Deploy under distinct agent names to compare different model configurations
in Operations Lab. Each invocation is independent and has no tools to apply
recommendations. Review the output before sharing it.

```json
{
  "schema": "sentra.roundtable.v1",
  "perspective": "Challenge assumptions and identify risks",
  "question": "Should we proceed with the upgrade?",
  "excerpts": [{"speaker":"operations","text":"Restore rehearsal is pending."}]
}
```
