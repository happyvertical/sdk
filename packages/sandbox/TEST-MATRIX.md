# Sandbox contract test matrix

New package implementation. Node SDK runtime, no database/dialect dependency. `pnpm --filter @happyvertical/sandbox test` executes the test file `src/nomad.test.ts`. Fake Nomad transport is the external-contract executor and a shared serialized journal fixture represents durable host custody. One child-process fixture exercises real, incremental stdin/stdout/stderr. Live deployment is intentionally outside this test matrix.

| Invariant | Trigger / actor | Allow | Deny/failure | Executor / contract edge | Test level |
| --- | --- | --- | --- | --- | --- |
| Host-granted scoped ownership | Start, reads, exec, stop by host | Matching live grant and allocation; scoped stop after revoke | Unknown profile, malformed selector, foreign handle, wrong allocation group, revoked exec | Journal lock, Nomad HTTP scope, task verification | Adapter integration |
| Dispatch idempotency | Concurrent start and restart | One POST, same handle across adapters | Unknown outcome does not redispatch, mismatched refs, stopped-handle reuse | Shared journal, Nomad job POST and GET metadata | Adapter integration |
| Sensitive bytes stay host-side | Dispatch | Scope/idempotency/fingerprint only | Malformed selector | Exact recorded POST, no payload | Adapter integration |
| Process and file request | Host exec/read/write | Literal executable/argv, binary stdin, cwd helper, bounded raw read/write | Traversal/outside path | Real command payload, helper argv contract; image-side fd confinement deployment test pending | Integration |
| Foreground custody | Open exec across adapters | New exec permitted only after durable valid exit | Parallel/restarted adapter blocked while previous process pending | Shared journal, persisted exec intent | Integration |
| Duplex lifecycle | Multiple input turns in one process | Incremental stdout/stderr and exit response, EOF separately | Abrupt close, malformed frame | Real child + fake WebSocket frames, non-TTY exec API | Integration |
| Deadline isolation | Socket handshake and HTTP status | Healthy stream remains connected through handshake deadline and sends heartbeat | Never/late handshake stops allocation, late socket closes, stalled status times out | Host transport deadlines and readback | Integration |
| Limits/backpressure | Output/input while active | Chunked writes await socket buffer availability | Concurrent write, slow consumer cap, cumulative output cap | Bounded queues, fake WebSocket | Integration |
| Cancellation and stop | Deadline, caller cancel, disconnect | Allocation confirmed stopped, explicit status/readback | Denied cleanup and lost allocation fail closed; further exec denied | Deregister job and poll allocation state until terminal | Integration |
| Startup reconciliation | Allocation fails to become runnable | Durable record and cleanup | Startup timeout and cleanup confirmation | Nomad list/status | Integration |

Architecture authority: SDK owns typed adapter interfaces and protocol; trusted host owns opaque grant and durable custody store plus deployment configuration; Nomad owns dispatch and allocation mutations; image helper owns secure confined filesystem operations. No existing writer replaced. Installed export is checked by package build/pack smoke; production host registration and actual Nomad image/network/ACL verification remain activation prerequisites. A host-supplied journal is required for restart safety; fixture serializes saves across independently created adapters.
