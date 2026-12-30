// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** The session timeline's words for the `net.drop` and `net.coverage` journal rows. */

export interface NetworkEvidenceRow {
  seq: number
  at: string
  action: string
  detail?: {
    state?: string
    last_read_ok?: boolean
    destination?: string
    destinations?: number
    port?: number
    protocol?: string
    reason?: string
    verdict?: string
    packets?: number
    overflow?: boolean
  }
}

function packets(n: number | undefined): string {
  return `${n ?? 0} ${n === 1 ? 'packet' : 'packets'}`
}

function describe(row: NetworkEvidenceRow): string | null {
  const d = row.detail ?? {}
  if (row.action === 'net.coverage') {
    if (d.state === 'started') return 'Network monitoring started'
    if (d.state === 'failed') {
      return 'Network monitoring failed: drops could not be read'
    }
    if (d.state === 'stopped') {
      return d.last_read_ok
        ? 'Network monitoring stopped'
        : 'Network monitoring stopped: later drops could not be read'
    }
    return null
  }
  if (row.action !== 'net.drop') return null
  if (d.overflow) {
    const where = d.destinations ? ` to ${d.destinations} other destinations` : ' not listed one by one'
    return `Network drops${where}: ${packets(d.packets)}`
  }
  const host = d.destination?.includes(':') ? `[${d.destination}]` : d.destination
  const to = d.port ? `${host}:${d.port}` : host
  const verb = d.verdict === 'audit' ? 'Allowed in audit mode' : 'Dropped'
  return `${verb}: ${d.protocol} to ${to}, ${packets(d.packets)} (${d.reason})`
}

export function networkEntries(rows: NetworkEvidenceRow[] | undefined) {
  return (rows ?? []).flatMap((row) => {
    const label = describe(row)
    return label ? [{ label, kind: row.action, at: row.at, source: 'host-observed' }] : []
  })
}
