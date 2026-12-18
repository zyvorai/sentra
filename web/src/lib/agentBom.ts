// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** The file name for a downloaded bill of materials: `<agent>-<version prefix>.cdx.json`, safe on any file system. */
export function bomFileName(agent: string, version: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return `${safe(agent)}-${safe(version).slice(0, 12)}.cdx.json`
}
