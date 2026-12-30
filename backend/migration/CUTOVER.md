# Native cutover verification

The prepared-target helper follows the receiver contract of FluxVM 0.4.36:

1. check runtime capability and storage confirmation;
2. create a receiver on the target from the source VM's record, then activate
   it so it listens;
3. quiesce and export the source network state, when asked to;
4. start the transfer and poll it every 250 ms for up to 15 minutes;
5. finish the source, which removes its copy of the guest;
6. adopt the receiver, then restore and resume the network. The VM now has the
   receiver's id.

It pins the source UUID. Activation failures and failed exports abort the
receiver. An interrupted post-copy operation requires operator
reconciliation. QEMU states that FluxVM reports as unknown or cancelled while
still in flight (such as `device` and `cancelling`) are followed until
terminal, and up to 20 consecutive status errors are tolerated. A failed
pre-copy resumes the source network even when the unused receiver cannot be
removed.

## Journal and recovery

`migrate_prepared_target` takes a `CutoverJournal`: a directory with one
record per source VM, written before each step. It holds the receiver token
and the exported network state, so keep it private and on a disk that survives
a restart. An unresolved record blocks another cut-over of that VM.

After an error or a controller restart, `recover(source_vm_id, ...)` rolls
back a cut-over whose transfer never started or failed in pre-copy, and
otherwise finishes it. When the transfer completed and the source copy still
exists, `recover` removes it only if the caller passes
`source_paused_confirmed`; check on the source host first. It stops when a
start request left no transfer state, or after an interrupted post-copy:
inspect both hosts, resolve them by hand, then delete the record.

Recover promptly. A receiver expires (10 minutes unless
`receiver_ttl_seconds` says otherwise), and FluxVM may then remove it. After
the source was finished, that receiver is the only copy of the guest's memory.

## Limits

- **No cluster fencing.** The journal and its lock are local to one
  controller. The caller owns fencing.
- **A cancel after completion is not always visible.** FluxVM then resumes the
  source guest but still reports the transfer completed. The helper re-reads
  the status before finishing the source, which catches a status that
  changed, and not this case. Do not cancel once a transfer has completed.
- **`sentrad` does not run the journaled helper.** Its routes are separate
  steps (`prepare-receiver`, `start`, `status`,
  `receivers/{id}/commit`), keep no journal and do not move network state.

## Verification

The tests run against stub HTTP servers. No two-node run has been made. Run
`cargo test -p migration` from the backend workspace. In a disposable two-node
lab, exercise successful pre-copy and post-copy, explicit cancellation, failed
export, a dropped start response, a controller restart at each step and a
network restore failure. Check source and receiver identities, exclusive disk
ownership, VM reachability, application continuity and absence of duplicate
writers. Inspect both endpoints before retrying an uncertain operation. Do not
assume a client timeout terminated the transport.
