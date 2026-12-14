# Configure agent compute in Registry

Choose Deploy agent, supply the template and bundle, then review Sandbox
configuration. The owner is optional. The template must contain the guest
runtime you select. Node.js runs the worker directly. The Claude, Codex
and Gemini options use the corresponding CLI in the template.

## Sizing

Leave both CPU and memory blank to inherit the template size. To override
it, supply 1–255 vCPUs and at least 128 MiB per sandbox. The operator and
template can impose lower ceilings on requested resources. The server
validates these at deployment or sandbox creation.

The review estimates demand with all configured session slots occupied
and the warm pool fully replenished. For example, a limit of four sessions
and two warm sandboxes at 2 vCPUs and 1024 MiB each yields 12 vCPUs and
6144 MiB. This excludes overhead and does not measure free capacity.
Without an explicit concurrency limit, the console does not estimate
aggregate demand.

## Compatibility

- GPU passthrough needs an explicit QEMU backend and 1–8 devices per
  sandbox. Leave GPUs blank for no passthrough. GPU requests cannot
  combine with confidential computing, warm pools or idle hibernation.
- Per-user home volumes need QEMU-backed templates. The gateway adds
  per-user storage for non-admin deployments. The server validates final
  volume names after tenant scoping.
- Firecracker cannot attach a home volume. Required confidential mode
  also excludes home volumes. Auto mode depends on host support.
- Neither per-user storage nor confidential mode supports warm pools
  or idle hibernation. The editor reports conflicts without silently
  clearing the settings you picked.

The deployment review summarizes credential and host counts without listing
their values. Only Deploy reads the bundle into the request. The Registry
shows the runtime, backend and sizing recorded on the live manifest.

## Verification

Run npm test, npm run typecheck and npm run build in web. Set
PUPPETEER_EXECUTABLE_PATH to Chromium and run node deployment-smoke.mjs.
The desktop and phone checks intercept API calls and verify the submitted
manifest and bundle. They do not provision a sandbox or GPU.
