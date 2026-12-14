# Pinning skills to agent versions

In Registry, open Deploy agent and choose Browse skills. The catalog is
loaded on demand. A deployment without skills does not need catalog access.

1. Search current skill names, descriptions, scope labels and file paths.
   Filter for base skills, scoped skills or skills with executable files.
2. Inspect a skill to load its published versions. Review the exact version,
   bundle digest, file list, executable flags and guest mount directory.
   The version comparison shows additions, removals, size and executable
   changes. An equal size and mode cannot establish equal file contents.
3. Pin a version. To switch, inspect that skill again and replace the pin.
   The manifest accepts one version per name and up to 16 skills in total.
   Removing a pin here changes only the deployment draft.
4. If a selected version has a scope, supply the agent scope assigned by
   your operator. The runtime checks each mapping at deployment. An agent
   scope can map to several skill scopes, so matching labels alone cannot
   confirm access.
5. Check the exact references in Deployment review, then deploy the agent.
   Publishing a newer skill does not change an existing agent version.

Base skills mount beneath /opt/zyvor/skills and scoped versions beneath
/opt/zyvor/skills-scoped. The picker reads metadata only. It never downloads
file contents or executes scripts.

## Review existing deployments

In Tools, choose Check agent pins. Search by agent, owner, skill or version.
The results compare visible deployed agents to the current catalog loaded
with the page. Refresh agents to recheck deployments. Reload the page after
publishing a skill to fetch a fresh catalog.

A different version may be intentional. Missing from catalog means the
skill name was absent from this catalog snapshot. This view does not check
whether an older version still exists or inspect retired deployments.

## Verification

Run npm test, npm run typecheck and npm run build from web. With
PUPPETEER_EXECUTABLE_PATH set to Chromium, run node skill-pins-smoke.mjs
and node deployment-smoke.mjs. The tests use a mock gateway to inspect the
submitted manifest on desktop and phone and check the resulting usage row.
