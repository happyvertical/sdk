import type { SandboxStartRequest } from './types.js';

/** Authenticated transport supplied by the trusted host. All paths are relative to its Nomad endpoint. */
export interface NomadTransport {
  request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }>;
  openExec(path: string, signal: AbortSignal): Promise<NomadExecSocket>;
}

/** Non-TTY JSON text WebSocket. Host must bound inbound frame buffering, honor AbortSignal,
 * and resolve send only when the frame has been accepted by its bounded outgoing queue.
 */
export interface NomadExecSocket {
  readonly messages: AsyncIterable<string>;
  send(frame: string): Promise<void>;
  close(): void;
}

/** Host-controlled allowlist: each approved image selector resolves to a fixed registered parameterized job. */
export interface NomadSandboxProfile {
  namespace: string;
  parentJobId: string;
  taskGroup: string;
  task: string;
  workspaceRoot: string;
  /** Trusted image helper implementing workspace-relative exec/read/write operations. */
  helperExecutable: string;
}

export interface NomadSandboxRecord {
  request: SandboxStartRequest;
  profile: NomadSandboxProfile;
  dispatchedJobId?: string;
  allocationId?: string;
  /** Persisted before opening exec, cleared only after a valid exit. */
  processPending?: boolean;
  state: 'dispatching' | 'active' | 'stopping' | 'stopped';
}

/** Durable host-owned custody store. Locks serialize all adapters using the same store and ID.
 * Each save must commit durably before returning, even if the callback later rejects.
 * Locks must not roll back saved records on failure or release while callbacks are running.
 */
export interface NomadSandboxJournal {
  withLock<T>(
    id: string,
    action: (
      record: NomadSandboxRecord | undefined,
      save: (record: NomadSandboxRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}

export interface NomadSandboxOptions {
  transport: NomadTransport;
  journal: NomadSandboxJournal;
  profiles: Readonly<Record<string, NomadSandboxProfile>>;
  /** Host revalidates the caller grant, active scope and all references. Return false to deny. */
  authorize(
    request: SandboxStartRequest,
    operation: 'start' | 'exec' | 'status' | 'stop',
  ): Promise<boolean>;
  lifecycleTimeoutMs?: number;
  pollIntervalMs?: number;
  processTimeoutMs?: number;
  maxOutputBytes?: number;
  maxBufferedBytes?: number;
  heartbeatIntervalMs?: number;
}
