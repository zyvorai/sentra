# Native cutover verification

The prepared-target helper validates runtime capability and storage
confirmation before arming a receiver. It pins the source UUID, retains
the exported network state in memory and polls active transfers every
250 ms for up to 15 minutes. Activation follows a completed transfer.
An interrupted post-copy operation requires operator reconciliation.

Run the migration crate tests from the backend workspace. In a disposable
two-node lab, exercise successful pre-copy and post-copy, explicit
cancellation, failed export, a dropped start response and network restore
failure. Check source and receiver identities, exclusive disk ownership,
VM reachability, application continuity and absence of duplicate writers.
Inspect both endpoints before retrying an uncertain operation. Do not
assume a client timeout terminated the transport.

This helper does not establish cluster fencing or persist the network
snapshot across a controller crash. The caller owns fencing and recovery.
