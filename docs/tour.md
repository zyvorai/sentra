# Sentra tour

How a run works, what is in the console, the infrastructure underneath, and who Sentra is for.

[Back to the README](https://github.com/zyvorai/sentra/blob/main/README.md)

## How it works

1. **Launch.** Pick a runtime (Claude, Codex, Gemini or OpenCode), a repository, a branch and a task. Sentra checks the brief and the egress and credential settings before anything starts.
2. **Run.** Each session gets its own FluxVM microVM. The host sets the network rules and injects credentials at the egress broker, so secrets never enter the sandbox.
3. **Watch.** Model calls, tool calls, egress, approvals and cost land on one timeline you can replay.
4. **Decide.** Anything the agent wants to change waits as a changeset. You review the diff and approve or deny. The agent cannot approve its own work.
5. **Improve.** Run an agent against known cases, compare versions, and cap spend with budgets.

<table>
<tr>
<td width="50%"><img src="assets/sentra/overview-dark.png" alt="Overview: agents running, approvals waiting, success rate, and a prompt to start a task."><br><sub><b>Overview.</b> What is running, what needs you, what failed.</sub></td>
<td width="50%"><img src="assets/sentra/approvals-light.png" alt="Approvals inbox with a pending change, a second opinion and a Review button."><br><sub><b>Approvals.</b> The longest wait first, the diff one click away.</sub></td>
</tr>
<tr>
<td width="50%"><img src="assets/sentra/runs-dark.png" alt="Runs list with status, cost and duration."><br><sub><b>Runs.</b> Every session with its timeline, cost and replay.</sub></td>
<td width="50%"><img src="assets/sentra/evals-light.png" alt="Evals: an agent run against known cases with a score per version."><br><sub><b>Evals.</b> Known cases with checks, compared across versions.</sub></td>
</tr>
</table>

## What is in the console

| Area | What you do there |
|---|---|
| **Launch** | Brief a coding agent with a repo, branch, task, egress allowlist and budget |
| **Runs** | Watch live, replay, see cost per step, and compare two runs side by side |
| **[Agent insights](https://github.com/zyvorai/sentra/blob/main/web/AGENT_INSIGHTS.md)** | Compare version performance, investigate failed sessions and estimate spend from priced model calls |
| **Approvals** | Review diffs, approve or deny, with an audit trail on every decision |
| **Goals and Conversations** | Give an agent an outcome, approve its plan, and read the chats people have had with agents |
| **Registry** | Agents and versions, each with its reach (sealed, scoped or wide) and per-version results; make any version live or roll back, held back by the eval gate when it regresses |
| **Tools, Triggers, Memory** | Tool servers and skills agents may use, what starts them (schedules, webhooks) and what they remember |
| **Evals** | Run an agent against known cases; flag regressions between versions |
| **Security tests** (a tab on Evals) | Attack an agent version with bundled prompt-injection and exfiltration attempts on shadow runs (no writes), score each category, run nightly and alert when one works |
| **Usage and budgets** | Spend per agent and model against the limits you set |
| **Governance** | Agent audit and infrastructure audit, access control, which model endpoints agents may send text to (revocable), and signed evidence packs with a printable readable copy |
| **Infrastructure** | VMs, networks, storage, backups and monitoring: the platform underneath |

<p align="center">
  <img src="assets/demos/merion-live-speculate.gif" alt="A real run: an agent proposes a file change, a person approves it, and only then is it applied in the guest. A second proposal is denied and the file stays." width="820">
</p>
<p align="center"><sub><b>An agent proposes. A person decides.</b> A real run on a shared lab host. Waits are trimmed; the printed times (75 s to speculate, 118 s to apply) are what that loaded host took, not a benchmark. <a href="assets/demos/README.md">How these are made</a></sub></p>

## Built for review

- **Sealed by design.** A deny-all network policy set by the host, credentials that never enter the sandbox, and a counter that shows zero outbound connections. [What the evidence does and does not prove](merion/VERIFICATION.md).
- **Approve from anywhere.** Your phone signs each decision with a key that never leaves the device; Slack and Teams get the same request with the host-rendered preview. [Chat approvals](merion/design/chatops-approvals.md) · [Android](https://github.com/zyvorai/sentra/blob/main/integrations/android-merion/README.md)
- **See everything.** Every action is in a signed audit trail, exportable to any OpenTelemetry collector. [OpenTelemetry export](merion/design/otlp-export.md)
- **Tools through a gateway.** Register MCP tool servers; a sandbox reaches them only through the broker, which allows listed tools, rate limits and journals names (never arguments). [MCP gateway](merion/design/mcp-gateway.md)

## Infrastructure underneath

Agents need somewhere to run. Sentra includes the private cloud they run on: VM lifecycle, software-defined networking with a TC/eBPF dataplane, pluggable storage, security policy and OpenAI-compatible inference (Beta), from one Rust daemon, `sentrad`. The CLI (`sentractl`), the console, the Kubernetes operator and Terraform all use the same API.

![Sentra, Infrastructure overview](assets/dashboard.png)

<p align="center"><sub>The Infrastructure section: fleet health, capacity and live VM metrics.</sub></p>

**Sentra decides what should exist. [FluxVM](https://github.com/zyvorai/zyvor-fluxvm) makes it exist. [GuestKit](https://github.com/zyvorai/zyvor-guestkit) prepares the disk.**

![Sentra decides; FluxVM runs; GuestKit prepares](ux/readme-how-it-works.jpg)

[Network Fabric](network-fabric-architecture.md) · [Security](https://github.com/zyvorai/sentra/blob/main/SECURITY.md) · [Kubernetes](KUBERNETES.md) · [AI Workloads](ai-workloads-at-a-glance.md) · [Federation](federation.md) · [Architecture](architecture-fluxvm-guestkit.md)

## Who it is for

| If you are… | Use it for | Start here |
|---|---|---|
| Building with AI agents | A sealed microVM per run, network rules the host sets, approvals you hold | [Merion](merion/README.md) |
| Running a private cloud | VMs, networking, storage and security from one daemon | [Quickstart](https://github.com/zyvorai/sentra/blob/main/README.md#quickstart) |
| Running Kubernetes | VMs as `VirtualMachine` resources next to your pods | [Kubernetes](KUBERNETES.md) |
| Managing a Mac fleet | Solvor, the native Mac client for Merion | [Solvor](https://github.com/zyvorai/sentra/tree/main/integrations/macos-merion) |
| Wanting inference near your VMs | OpenAI-compatible endpoints on the same daemon (single-cluster Beta) | [AI Workloads](ai-workloads.md) |

**Is this for you?** It fits API-first automation, single-host or small-cluster deployments, security-conscious teams, and private inference next to the VMs. It is not yet the right fit for large multi-host clusters with mature live migration, a deep libvirt-XML ecosystem, or first-class Windows guests. [The honest version](why-fabric.md#is-this-for-you) and the [FAQ](quick-reference/faq.md).

## Contributing

Source contributions are by arrangement with Zyvor AI Labs (sales@zyvor.dev). See **[CONTRIBUTING.md](https://github.com/zyvorai/sentra/blob/main/CONTRIBUTING.md)** for the development setup, code style and PR process.

```bash
make build          # backend + web
make test           # Rust + web tests
make lint && make fmt
```

`docs/` and this README are authoritative; historical build summaries in the repo root are snapshots.

## Part of the Zyvor stack

| Product | Role next to Sentra |
|---|---|
| **Sentra** | Agent control plane and the private cloud under it |
| **[FluxVM](https://github.com/zyvorai/zyvor-fluxvm)** | The VM engine: makes what Sentra decides exist |
| **[GuestKit](https://github.com/zyvorai/zyvor-guestkit)** | Offline VM disk inspection, repair and customization |
| **[hyper2kvm](https://github.com/zyvorai/zyvor-h2kvm)** | Multi-cloud VM migration, listed in the [platform stack](platform-stack.md) |

→ [zyvor.dev](https://zyvor.dev)
