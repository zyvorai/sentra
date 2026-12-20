// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { apiGet } from './client'

export type CloudProvider = 'aws' | 'gcp' | 'azure' | 'digitalocean' | 'oci' | 'other'
export type CheckStatus = 'pass' | 'warn' | 'fail'
export type ConditionKind = 'not_cloud' | 'metadata_unreachable' | 'kvm_missing' | 'spot'
export type GuardState = 'active' | 'inactive' | 'unknown' | 'not_applicable'

export interface CloudCheck {
  name: string
  status: CheckStatus
  detail: string
  /** Remediation; absent when there is nothing to do. */
  fix?: string
}

export interface CloudCondition {
  kind: ConditionKind
  title: string
  detail: string
  remediation: string
}

/** The host's cloud facts: the same detection as `sentractl cloud check`, plus MTU and the metadata guard. */
export interface CloudView {
  cloud: boolean
  provider: CloudProvider
  region: string
  zone: string
  instance_type: string
  instance_id: string
  spot: boolean
  kvm: { dev_kvm: boolean; cpu_virt_flags: boolean; nested: boolean; bare_metal: boolean }
  time_sync: CloudCheck
  mtu: { interface: string; mtu: number | null }
  imds_guard: { state: GuardState; detail: string; remediation: string }
  checks: CloudCheck[]
  conditions: CloudCondition[]
  ok: boolean
}

export interface CloudPeer {
  id: string
  name: string
  url: string
  /** `ok`, or why there is no view: `unreachable`, `unauthorized`, `token_missing`, `error`. */
  status: string
  message?: string
  view?: CloudView
}

export interface CloudHosts {
  local: { hostname: string; view: CloudView }
  peers: CloudPeer[]
}

/** Read-only. `refresh` asks sentrad to re-read the metadata service (it still rate limits itself). */
export function getCloudHosts(refresh = false): Promise<CloudHosts> {
  return apiGet<CloudHosts>(`/api/cloud/hosts${refresh ? '?refresh=true' : ''}`)
}
