#!/usr/bin/env node
// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Entry for the GitHub Action (`action.yml`): `eval run ...` with no dependency beyond Node, so the action needs no `npm install`.
import { evalCommand } from "./eval-cli.js";

try {
  process.exitCode = await evalCommand(process.argv.slice(2));
} catch (error) {
  console.error("eval:", error.message);
  process.exitCode = 1;
}
