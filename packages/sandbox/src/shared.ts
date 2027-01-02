import { createHash, randomBytes } from 'node:crypto';
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
} from 'node:path/posix';
import {
  SandboxError,
  type SandboxJournal,
  type SandboxProcess,
  type SandboxProcessCommand,
  type SandboxStartRequest,
} from './types.js';

export const selectorPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:@/+~-]{0,255}$/;
export const handleIdPattern = /^[a-f0-9]{64}$/;
export const inputLimit = 16 * 1024 * 1024;
export const hardTimeout = 24 * 60 * 60 * 1000;
export const frameBytes = 16 * 1024;

export function invalid(): never {
  throw new SandboxError('invalid');
}

export function denied(): never {
  throw new SandboxError('denied');
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function fingerprint(request: SandboxStartRequest): string {
  return digest([
    request.scopeId,
    request.idempotencyKey,
    request.imageRef,
    request.workspaceRef,
    request.credentialRef ?? null,
  ]);
}

export function integer(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) invalid();
  return result;
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SandboxError('protocol');
  }
  return value as Record<string, unknown>;
}

export function array(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new SandboxError('protocol');
  return value.map(object);
}

export function validateStart(
  request: SandboxStartRequest,
): SandboxStartRequest {
  if (!request || typeof request !== 'object') invalid();
  for (const value of [
    request.scopeId,
    request.idempotencyKey,
    request.imageRef,
    request.workspaceRef,
    ...(request.credentialRef === undefined ? [] : [request.credentialRef]),
  ]) {
    if (typeof value !== 'string' || !selectorPattern.test(value)) invalid();
  }
  return {
    scopeId: request.scopeId,
    idempotencyKey: request.idempotencyKey,
    imageRef: request.imageRef,
    workspaceRef: request.workspaceRef,
    ...(request.credentialRef === undefined
      ? {}
      : { credentialRef: request.credentialRef }),
  };
}

export function validateAbsoluteCanonicalPath(path: string): string {
  if (
    typeof path !== 'string' ||
    !isAbsolute(path) ||
    path === '/' ||
    resolve(path) !== path ||
    path.includes('\0') ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32)
  ) {
    invalid();
  }
  return path;
}

export function relativePath(root: string, path: string): string {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 4096 ||
    path.includes('\\') ||
    Array.from(path).some((char) => char.charCodeAt(0) < 32) ||
    path.split('/').includes('..')
  ) {
    invalid();
  }
  const target = relative(root, resolve(root, path));
  if (target === '..' || target.startsWith('../') || isAbsolute(target)) {
    denied();
  }
  return target || '.';
}

export function directArgv(command: SandboxProcessCommand): string[] {
  if (
    !command?.executable ||
    typeof command.executable !== 'string' ||
    (command.argv !== undefined && !Array.isArray(command.argv))
  ) {
    invalid();
  }
  const argv = [command.executable, ...(command.argv ?? [])];
  if (
    argv.some(
      (arg) =>
        typeof arg !== 'string' ||
        arg.includes('\0') ||
        Buffer.byteLength(arg) > 32 * 1024,
    ) ||
    Buffer.byteLength(JSON.stringify(argv)) > 128 * 1024
  ) {
    invalid();
  }
  return argv;
}

export function createExecId(): string {
  return randomBytes(8).toString('hex');
}

export function createInMemorySandboxJournal<
  TRecord,
>(): SandboxJournal<TRecord> {
  const records = new Map<string, TRecord>();
  const locks = new Map<string, Promise<void>>();

  return {
    async withLock<T>(
      id: string,
      action: (
        record: TRecord | undefined,
        save: (record: TRecord) => Promise<void>,
      ) => Promise<T>,
    ): Promise<T> {
      if (typeof id !== 'string' || !id || id.length > 1024) invalid();
      const previous = locks.get(id) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolveLock) => {
        release = resolveLock;
      });
      locks.set(id, current);
      await previous;
      try {
        return await action(
          structuredClone(records.get(id)),
          async (record) => {
            records.set(id, structuredClone(record));
          },
        );
      } finally {
        release();
        if (locks.get(id) === current) locks.delete(id);
      }
    },
  };
}

/** Single-consumer queue. A slow or abandoned consumer fails closed at the negotiated cap. */
export class OutputQueue implements AsyncIterable<Uint8Array> {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private ended = false;
  private failure?: SandboxError;
  private wake?: () => void;
  private consumed = false;

  constructor(private readonly maxBytes: number) {}

  push(bytes: Uint8Array) {
    if (this.ended) throw new SandboxError('protocol');
    if (
      this.bytes + bytes.length > this.maxBytes ||
      this.chunks.length >= 1024
    ) {
      throw new SandboxError('output-limit');
    }
    if (bytes.length > 0) {
      this.chunks.push(bytes);
      this.bytes += bytes.length;
      this.wake?.();
    }
  }

  end(failure?: SandboxError) {
    if (this.ended) return;
    this.ended = true;
    this.failure = failure;
    if (failure) {
      this.chunks = [];
      this.bytes = 0;
    }
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    if (this.consumed) throw new SandboxError('invalid');
    this.consumed = true;
    for (;;) {
      const chunk = this.chunks.shift();
      if (chunk) {
        this.bytes -= chunk.length;
        yield chunk;
      } else if (this.failure) {
        throw this.failure;
      } else if (this.ended) {
        return;
      } else {
        await new Promise<void>((resolveWait) => {
          this.wake = resolveWait;
        });
        this.wake = undefined;
      }
    }
  }
}

export async function collectProcess(proc: SandboxProcess, stdin?: Uint8Array) {
  async function read(stream: AsyncIterable<Uint8Array>) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return new Uint8Array(Buffer.concat(chunks));
  }
  try {
    const input = (async () => {
      try {
        if (stdin?.length) await proc.writeInput(stdin);
        await proc.closeInput();
      } catch (error) {
        // A command may legitimately exit before it finishes consuming stdin.
        await proc.wait();
        if (
          !(error instanceof SandboxError) ||
          !['invalid', 'disconnected'].includes(error.code)
        ) {
          throw error;
        }
      }
    })();
    const [stdout, stderr, exit] = await Promise.all([
      read(proc.stdout),
      read(proc.stderr),
      proc.wait(),
      input,
    ]);
    return { ...exit, stdout, stderr };
  } catch (error) {
    await proc.wait();
    throw error;
  }
}

export const KEEPALIVE_COMMAND: readonly string[] = [
  '/bin/sh',
  '-c',
  'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done',
];

const EXEC_WRAPPER_SCRIPT = `
exec_id=$1
state_dir=$2
ws_root=$3
cwd_rel=$4
shift 4
pidf="\${state_dir}/.hv-exec-\${exec_id}.pid"
canon_root=$(cd -- "$ws_root" 2>/dev/null && pwd -P) || exit 13
if [ -n "$cwd_rel" ] && [ "$cwd_rel" != "." ]; then
  cur=$canon_root
  set -f
  old_ifs=$IFS
  IFS=/
  for seg in $cwd_rel; do
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      IFS=$old_ifs
      set +f
      exit 13
    fi
  done
  IFS=$old_ifs
  set +f
  cd -- "$cur" 2>/dev/null || exit 126
  canon_cwd=$(pwd -P) || exit 13
  case "$canon_cwd" in
    "$canon_root"|"$canon_root"/*) ;;
    *) exit 13 ;;
  esac
else
  cd -- "$canon_root" 2>/dev/null || exit 126
fi
cleanup() {
  rm -f -- "$pidf" 2>/dev/null || true
}
trap cleanup EXIT
printf '%s\\n' "$$" > "$pidf" 2>/dev/null || true
exec 3<&0
"$@" <&3 3<&- &
child=$!
exec 3<&-
printf '%s\\n' "$$ $child" > "$pidf" 2>/dev/null || true
trap 'kill -TERM -- "$child" 2>/dev/null || true' TERM INT
wait "$child"
`.trim();

const KILL_EXEC_SCRIPT = `
exec_id=$1
state_dir=$2
pidf="\${state_dir}/.hv-exec-\${exec_id}.pid"
collect_tree() {
  queue=$1
  all=""
  while [ -n "$queue" ]; do
    next=""
    for parent in $queue; do
      all="$all $parent"
      if [ -d /proc ]; then
        for s in /proc/[0-9]*/stat; do
          [ -r "$s" ] || continue
          pid=\${s#/proc/}
          pid=\${pid%%/*}
          line=$(cat "$s" 2>/dev/null) || continue
          rest=\${line##*) }
          set -- $rest
          if [ "$2" = "$parent" ]; then
            case " $all $next " in
              *" $pid "*) ;;
              *) next="$next $pid" ;;
            esac
          fi
        done
      elif command -v pgrep >/dev/null 2>&1; then
        children=$(pgrep -P "$parent" 2>/dev/null || true)
        for pid in $children; do
          case " $all $next " in
            *" $pid "*) ;;
            *) next="$next $pid" ;;
          esac
        done
      fi
    done
    queue=$next
  done
  printf '%s\\n' "$all"
}
sh_pid=""
child_pid=""
if [ -r "$pidf" ]; then
  read -r sh_pid child_pid < "$pidf" 2>/dev/null || true
  rm -f -- "$pidf" 2>/dev/null || true
elif [ -d /proc ]; then
  for c in /proc/[0-9]*/cmdline; do
    [ -r "$c" ] || continue
    if tr '\\0' ' ' < "$c" 2>/dev/null | grep -Fq -- "hv-exec $exec_id "; then
      sh_pid=\${c#/proc/}
      sh_pid=\${sh_pid%%/*}
      break
    fi
  done
fi
roots=""
[ -n "$child_pid" ] && roots="$roots $child_pid"
[ -n "$sh_pid" ] && roots="$roots $sh_pid"
if [ -n "$roots" ]; then
  pids=$(collect_tree "$roots")
  for p in $pids; do
    kill -TERM -- "$p" 2>/dev/null || true
  done
  sleep 0.05 2>/dev/null || sleep 1
  for p in $pids; do
    kill -KILL -- "$p" 2>/dev/null || true
  done
fi
`.trim();

const READ_FILE_SCRIPT = `
ws_root=$1
rel_path=$2
max_bytes=$3
canon_root=$(cd -- "$ws_root" 2>/dev/null && pwd -P) || exit 13
cur=$canon_root
set -f
old_ifs=$IFS
IFS=/
for seg in $rel_path; do
  [ -n "$seg" ] || continue
  cur="$cur/$seg"
  if [ -L "$cur" ]; then
    IFS=$old_ifs
    set +f
    exit 13
  fi
done
IFS=$old_ifs
set +f
[ -e "$cur" ] || exit 2
[ -f "$cur" ] || exit 13
canon_dir=$(cd -- "$(dirname -- "$cur")" 2>/dev/null && pwd -P) || exit 13
case "$canon_dir" in
  "$canon_root"|"$canon_root"/*) ;;
  *) exit 13 ;;
esac
size=$(wc -c < "$cur" 2>/dev/null) || exit 1
size=$(printf '%s' "$size" | tr -d '[:space:]')
if [ -n "$max_bytes" ] && [ "$size" -gt "$max_bytes" ] 2>/dev/null; then
  exit 14
fi
exec cat -- "$cur"
`.trim();

const WRITE_FILE_SCRIPT = `
ws_root=$1
rel_dir=$2
file_name=$3
exec_id=$4
canon_root=$(cd -- "$ws_root" 2>/dev/null && pwd -P) || exit 13
cur=$canon_root
if [ "$rel_dir" != "." ] && [ -n "$rel_dir" ]; then
  set -f
  old_ifs=$IFS
  IFS=/
  for seg in $rel_dir; do
    [ -n "$seg" ] || continue
    cur="$cur/$seg"
    if [ -L "$cur" ]; then
      IFS=$old_ifs
      set +f
      exit 13
    fi
    if [ -e "$cur" ]; then
      if [ ! -d "$cur" ]; then
        IFS=$old_ifs
        set +f
        exit 13
      fi
    else
      mkdir -- "$cur" || {
        IFS=$old_ifs
        set +f
        exit 1
      }
    fi
  done
  IFS=$old_ifs
  set +f
fi
canon_dir=$(cd -- "$cur" 2>/dev/null && pwd -P) || exit 13
case "$canon_dir" in
  "$canon_root"|"$canon_root"/*) ;;
  *) exit 13 ;;
esac
target="$canon_dir/$file_name"
if [ -L "$target" ]; then
  exit 13
fi
if [ -e "$target" ] && [ ! -f "$target" ]; then
  exit 13
fi
tmp="$canon_dir/.hv-write-\${exec_id}-$$.tmp"
cleanup() {
  rm -f -- "$tmp" 2>/dev/null || true
}
trap cleanup EXIT
cat > "$tmp" || exit 1
mv -f -- "$tmp" "$target" || exit 1
`.trim();

export function buildExecWrapperArgv(options: {
  shellExecutable: string;
  execStateDir: string;
  execId: string;
  workspaceRoot: string;
  cwdRelative: string;
  argv: readonly string[];
}): string[] {
  return [
    options.shellExecutable,
    '-c',
    EXEC_WRAPPER_SCRIPT,
    'hv-exec',
    options.execId,
    options.execStateDir,
    options.workspaceRoot,
    options.cwdRelative,
    ...options.argv,
  ];
}

export function buildKillExecArgv(options: {
  shellExecutable: string;
  execStateDir: string;
  execId: string;
}): string[] {
  return [
    options.shellExecutable,
    '-c',
    KILL_EXEC_SCRIPT,
    'hv-kill',
    options.execId,
    options.execStateDir,
  ];
}

export function buildReadFileArgv(options: {
  shellExecutable: string;
  workspaceRoot: string;
  relPath: string;
  maxBytes: number;
}): string[] {
  return [
    options.shellExecutable,
    '-c',
    READ_FILE_SCRIPT,
    'hv-read',
    options.workspaceRoot,
    options.relPath,
    String(options.maxBytes),
  ];
}

export function buildWriteFileArgv(options: {
  shellExecutable: string;
  workspaceRoot: string;
  relPath: string;
  execId: string;
}): string[] {
  return [
    options.shellExecutable,
    '-c',
    WRITE_FILE_SCRIPT,
    'hv-write',
    options.workspaceRoot,
    dirname(options.relPath),
    basename(options.relPath),
    options.execId,
  ];
}
