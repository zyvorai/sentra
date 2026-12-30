#!/usr/bin/env node
// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Entry for the release GitHub Action (`release-action/action.yml`): `release ...` with no dependency beyond Node.
import { releaseCommand } from "./release-cli.js";

try {
  process.exitCode = await releaseCommand(process.argv.slice(2));
} catch (error) {
  console.error("release:", error.message);
  process.exitCode = 1;
}
