# Publishing agent skills

Administrators can open Tools → Publish a skill. Use HTTPS or localhost
so the browser can calculate the SHA-256 digest with Web Crypto.

1. Enter a name and an optional description. Leave the scope blank for a
   base skill available to every agent. For a scoped skill, make sure the
   intended agent scope is allowed by the runtime's operator policy.
2. Write the top-level SKILL.md in the editor or upload it with the other
   files. Uploaded files start with their base names and read-only mode.
   Assign relative paths such as docs/guide.md and review executable flags.
   Include only files intended for distribution to agent sandboxes.
3. Choose Review bundle. File contents remain local during review. Check
   the mount path, file list, modes, scope, full digest and proposed version.
   The catalog supplies metadata for the current version. Same-size edits
   can change the digest without appearing in the file metadata comparison.
4. Publish version sends the reviewed bytes to the gateway. The console
   checks the current catalog immediately beforehand and asks for another
   review if the current digest has changed. The check and write are separate
   requests, so simultaneous publishers can still race.
5. The console compares the returned name, version and full digest with the
   preview. If they disagree, check the catalog before attempting another
   publication. An error after submission does not guarantee a failed write.
6. In Registry, select the published version for a new deployment. Existing
   deployments retain their exact pins.

## Limits and version identity

The runtime accepts up to 32 files of at most 512 KiB each. The console
also checks the 2 MiB gateway limit against the UTF-8 JSON request,
including base64 expansion. Uploads can reach that limit before the raw
files total 2 MiB.

Version identity includes the skill name, scope, sorted paths, executable
flags, byte lengths and content. The first twelve hexadecimal characters
of SHA-256 identify the version. Description changes alone do not create
a version. Republishing a previous bundle makes its stored record current.
Drafts live only in memory and are lost on navigation or refresh.

## Local verification

Run npm test, npm run typecheck and npm run build in web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node skill-publish-smoke.mjs
and node skill-pins-smoke.mjs. Browser checks use synthetic files and a
mock gateway. No live skill publication is needed.
