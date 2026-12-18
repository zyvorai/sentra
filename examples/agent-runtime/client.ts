// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { Sentra } from "@zyvor/sentra-agent";

const sentra = new Sentra({
  baseUrl: process.env.SENTRA_AGENT_URL,
  token: process.env.SENTRA_AGENT_TOKEN,
});

const session = await sentra.agent("research-agent").run({
  prompt: "Compare KVM and Firecracker isolation for untrusted agents.",
});

for await (const event of session.events()) {
  console.log(event.kind, event.data);
}
