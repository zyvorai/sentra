# Local coding harness checks

Run `node --test agent-runtime/tests/cli-session.test.mjs` from the
repository root on Linux with Node 22. The test launches the actual
session adapter on loopback. Each CLI executable is a local fixture.
No provider API, guest kernel, broker or human identity service is used.

The comparison baseline is [Gemini Managed Agents](https://blog.google/innovation-and-ai/technology/developers-tools/managed-agents-gemini-api/)
and the [Agent Development Kit](https://docs.cloud.google.com/gemini/platform/build/adk).
These checks cover a subset of the developer workflow.

| Capability | Sentra evidence | Remaining verification |
|---|---|---|
| Instruction and skill files | Fixture reads AGENTS.md and a nested SKILL.md from the workspace | Real provider skill discovery and execution |
| Stateful follow-up | Two CLI processes share a file across an approval pause | Restore after guest or host replacement |
| Human decisions | A split UTF-8 request with no newline pauses the session and a simulated operator response resumes it | End-to-end signed decisions with enrolled devices |
| Event collection | Read events after a checkpoint sequence and observe terminal output | Continuity through a remote transport outage |
| Sandbox execution | Local processes test the adapter protocol only | FluxVM isolation, resource controls and broker enforcement |
| Agent teams | Separate SDK swarm and council tests cover dispatch and handoffs | Live multi-agent runs and cross-provider behavior |

The checkpoint endpoint records progress within a running adapter. It
does not snapshot the guest. These tests do not establish Gemini
Interactions API compatibility, hosted service parity or model quality.
