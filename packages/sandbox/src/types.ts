/** All reference values are opaque, host-issued selectors, never credentials or source bytes. */
export interface SandboxStartRequest {
  scopeId: string;
  idempotencyKey: string;
  imageRef: string;
  workspaceRef: string;
  credentialRef?: string;
  timeoutMs?: number;
}

export interface SandboxHandle {
  readonly id: string;
  readonly scopeId: string;
}

export interface SandboxProcessCommand {
  executable: string;
  argv?: readonly string[];
  /** Absolute or relative path beneath the approved workspace root. */
  cwd?: string;
  timeoutMs?: number;
  /** Combined stdout/stderr byte limit for the entire process lifetime. */
  maxOutputBytes?: number;
}

export interface SandboxCommand extends SandboxProcessCommand {
  stdin?: string | Uint8Array;
}

export interface SandboxExit {
  exitCode: number;
  durationMs: number;
}

export interface SandboxCommandResult extends SandboxExit {
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface SandboxProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  writeInput(bytes: Uint8Array): Promise<void>;
  closeInput(): Promise<void>;
  wait(): Promise<SandboxExit>;
  /** Terminates the process, potentially invalidating the entire sandbox. */
  cancel(): Promise<void>;
}

export type SandboxStatus = 'running' | 'starting' | 'stopped';

/** Durable or in-memory custody store serializing operations per sandbox handle ID. */
export interface SandboxJournal<TRecord> {
  withLock<T>(
    id: string,
    action: (
      record: TRecord | undefined,
      save: (record: TRecord) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}

export interface SandboxBackend {
  start(request: SandboxStartRequest): Promise<SandboxHandle>;
  exec(
    handle: SandboxHandle,
    command: SandboxCommand,
  ): Promise<SandboxCommandResult>;
  openProcess(
    handle: SandboxHandle,
    command: SandboxProcessCommand,
  ): Promise<SandboxProcess>;
  readFile(
    handle: SandboxHandle,
    path: string,
    maxBytes?: number,
  ): Promise<Uint8Array>;
  writeFile(
    handle: SandboxHandle,
    path: string,
    bytes: Uint8Array,
  ): Promise<void>;
  status(handle: SandboxHandle): Promise<SandboxStatus>;
  stop(handle: SandboxHandle): Promise<void>;
}

export class SandboxError extends Error {
  constructor(
    readonly code:
      | 'invalid'
      | 'denied'
      | 'unavailable'
      | 'uncertain'
      | 'timeout'
      | 'disconnected'
      | 'output-limit'
      | 'cancelled'
      | 'protocol'
      | 'cleanup'
      | 'command-failed',
  ) {
    super(`Sandbox ${code}`);
    this.name = 'SandboxError';
  }
}
