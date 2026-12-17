// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** The status to show for a run. A paused agent keeps the status `running` (it still holds its sandbox and deadline), so the
    pause comes from the separate `waiting` flag; only a running run can be waiting. */
export function displayStatus(run: { status: string; waiting?: boolean }): string {
  return run.status === 'running' && run.waiting ? 'waiting' : run.status
}

/** True for a run that is paused waiting on a person or a steer message, not working. */
export function isPaused(run: { status: string; waiting?: boolean }): boolean {
  return displayStatus(run) === 'waiting'
}
