// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Test builders for the Cloud page (no production code imports this).
import type { CloudCheck, CloudView } from '../api/cloud'

export const check = (name: string, status: CloudCheck['status'], detail = name, fix = ''): CloudCheck => ({ name, status, detail, ...(fix ? { fix } : {}) })

export function view(over: Partial<CloudView> = {}): CloudView {
  return {
    cloud: true, provider: 'aws', region: 'us-east-1', zone: 'us-east-1a', instance_type: 'm8i.xlarge', instance_id: 'i-1', spot: false,
    kvm: { dev_kvm: true, cpu_virt_flags: true, nested: true, bare_metal: false },
    time_sync: check('time_sync', 'pass'), mtu: { interface: 'ens5', mtu: 9001 },
    imds_guard: { state: 'active', detail: 'loaded', remediation: '' },
    checks: [check('dev_kvm', 'pass'), check('time_sync', 'pass')], conditions: [], ok: true, ...over,
  }
}
