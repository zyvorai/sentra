# Starting an agent session

Registry → Run options lets you start an agent with JSON or plain text.
A blank field omits input. Use JSON null for an explicit null value.
The regular Run action keeps the quick start path except when an administrator
must supply a per-user home ID. In that case Run opens the configuration panel.

The coding launcher and Run again share the same start policy, lifetime and
ownership controls. A rerun uses the current live version. Its permissions,
runtime and storage requirements may have changed since the original.

## Admission

- Prefer warm uses a ready sandbox where possible and otherwise starts cold.
- Require warm needs a configured pool. The runtime may still refuse if no
  sandbox is ready when the request arrives.
- Cold only skips the pool.
- Lifetime overrides the manifest TTL in seconds from admission. Leave it
  blank to inherit the configured default.

Administrators enter an explicit ID for per-user storage. Verify the intended
owner before starting a run. The UI does not copy the previous owner's ID into
a rerun. Other users get their identity from the gateway. A user may already
have a session with this agent. Registry links the existing run when visible.

Registry estimates free slots from visible nonterminal sessions across agent
versions. Hibernated sessions count toward the limit. The runtime checks
actual availability at admission. Run details show the requested policy,
actual mode, startup time, expiry and sandbox release when reported.

## Retry behavior

Each launch form generates a random request ID. Repeated submissions of
the same request while it is pending share one operation. If the response
is lost, retry the same request in the same open form to reuse its ID.
A successful response clears the ID. Submitting another request or changing
the caller creates a new one.

The key is held in memory. Closing the panel, leaving the page or reloading
can discard it. Check Runs first if the outcome is uncertain. A retry can
return the original session even after the live agent version changes.

## Verification

From web, run npm test, npm run typecheck and npm run build. With
PUPPETEER_EXECUTABLE_PATH set to Chromium, run node session-start-smoke.mjs.
Desktop and phone checks intercept the gateway requests and verify admin
and ordinary-user launches. They do not provision actual sandboxes.
