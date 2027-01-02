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

export function readyBanner(execId: string): string {
  return `__HV_READY_${execId}__\n`;
}

/** Filters the internal startup readiness banner line from an exec stderr stream. */
export class ReadyGate {
  private readonly expected: Uint8Array;
  private matched = false;
  private buffer = Buffer.alloc(0);
  private settled = false;
  private resolveReady!: () => void;
  private rejectReady!: (error: SandboxError) => void;
  readonly promise: Promise<void>;

  constructor(execId: string) {
    this.expected = Buffer.from(readyBanner(execId), 'utf8');
    this.promise = new Promise<void>((res, rej) => {
      this.resolveReady = res;
      this.rejectReady = rej;
    });
    void this.promise.catch(() => {});
  }

  push(chunk: Uint8Array, emit: (bytes: Uint8Array) => void) {
    if (this.matched) {
      if (chunk.byteLength > 0) emit(chunk);
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length < this.expected.length) {
      // If a non-matching prefix already contains newline or differs before banner completes, pass through.
      const prefix = this.expected.subarray(0, this.buffer.length);
      if (!this.buffer.equals(prefix)) {
        this.matched = true;
        const flushed = this.buffer;
        this.buffer = Buffer.alloc(0);
        this.finish();
        if (flushed.byteLength > 0) emit(new Uint8Array(flushed));
      }
      return;
    }
    this.matched = true;
    if (this.buffer.subarray(0, this.expected.length).equals(this.expected)) {
      const rest = this.buffer.subarray(this.expected.length);
      this.buffer = Buffer.alloc(0);
      this.finish();
      if (rest.byteLength > 0) emit(new Uint8Array(rest));
      return;
    }
    const flushed = this.buffer;
    this.buffer = Buffer.alloc(0);
    this.finish();
    if (flushed.byteLength > 0) emit(new Uint8Array(flushed));
  }

  flush(emit: (bytes: Uint8Array) => void) {
    if (!this.matched && this.buffer.byteLength > 0) {
      const flushed = this.buffer;
      this.buffer = Buffer.alloc(0);
      this.matched = true;
      emit(new Uint8Array(flushed));
    }
    this.finish();
  }

  fail(error: SandboxError) {
    if (this.settled) return;
    this.settled = true;
    this.rejectReady(error);
  }

  private finish() {
    if (this.settled) return;
    this.settled = true;
    this.resolveReady();
  }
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
ws_root=$2
cwd_rel=$3
shift 3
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
exec 3<&0
killed=0
child=""
trap 'killed=1; [ -n "$child" ] && kill -TERM "$child" 2>/dev/null || true' TERM INT
printf '__HV_READY_%s__\\n' "$exec_id" >&2
if [ "$killed" = 1 ]; then
  exit 143
fi
"$@" <&3 3<&- &
child=$!
exec 3<&-
if [ "$killed" = 1 ]; then
  kill -TERM "$child" 2>/dev/null || true
fi
wait "$child"
`.trim();

// Uses kernel-owned /proc (Linux) or ps (macOS fixtures) rather than any workload-writable PID file,
// splits exec_id across $1/$2 so the killer's own cmdline never contains the joined target ID,
// and omits `--` from `kill` for strict compatibility with Debian/Ubuntu `dash`.
const KILL_EXEC_SCRIPT = `
exec_id="\${1}\${2}"
case "$exec_id" in
  ""|*[!0-9a-fA-F]*) exit 1 ;;
esac

find_wrapper_pids() {
  if [ -d /proc ]; then
    matches=$(grep -Fl "$exec_id" /proc/[0-9]*/cmdline 2>/dev/null || true)
    for c in $matches; do
      [ -r "$c" ] || continue
      p=\${c#/proc/}
      p=\${p%%/*}
      [ "$p" = "$$" ] && continue
      cmd=$(tr '\\0' ' ' < "$c" 2>/dev/null || true)
      case "$cmd" in
        *"hv-exec $exec_id "*) printf '%s ' "$p" ;;
      esac
    done
  elif command -v ps >/dev/null 2>&1; then
    ps -ax -o pid=,ppid=,command= 2>/dev/null | while IFS= read -r line; do
      set -- $line
      p=$1
      [ -n "$p" ] || continue
      [ "$p" = "$$" ] && continue
      case "$line" in
        *"hv-exec $exec_id "*) printf '%s ' "$p" ;;
      esac
    done
  fi
}

collect_tree() {
  queue=$1
  all=""
  while [ -n "$queue" ]; do
    next=""
    for parent in $queue; do
      case "$parent" in
        ""|*[!0-9]*) continue ;;
      esac
      [ "$parent" -gt 1 ] || continue
      case " $all " in
        *" $parent "*) ;;
        *) all="$all $parent" ;;
      esac
      if [ -d /proc ]; then
        for s in /proc/[0-9]*/stat; do
          [ -r "$s" ] || continue
          pid=\${s#/proc/}
          pid=\${pid%%/*}
          [ "$pid" = "$$" ] && continue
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
          [ "$pid" = "$$" ] && continue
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

roots=$(find_wrapper_pids)
if [ -n "$roots" ]; then
  pids=$(collect_tree "$roots")
  for p in $pids; do
    case "$p" in
      ""|*[!0-9]*) continue ;;
    esac
    [ "$p" -gt 1 ] || continue
    kill -TERM "$p" 2>/dev/null || true
  done
  sleep 0.05 2>/dev/null || sleep 1
  # Re-collect after SIGTERM in case a child spawned concurrently before wrapper observed signal.
  pids=$(collect_tree "$roots $pids")
  for p in $pids; do
    case "$p" in
      ""|*[!0-9]*) continue ;;
    esac
    [ "$p" -gt 1 ] || continue
    kill -KILL "$p" 2>/dev/null || true
  done
  attempt=0
  while [ "$attempt" -lt 10 ]; do
    alive=""
    for p in $pids; do
      case "$p" in
        ""|*[!0-9]*) continue ;;
      esac
      [ "$p" -gt 1 ] || continue
      if kill -0 "$p" 2>/dev/null; then
        alive="$alive $p"
      fi
    done
    [ -z "$alive" ] && exit 0
    for p in $alive; do
      kill -KILL "$p" 2>/dev/null || true
    done
    sleep 0.05 2>/dev/null || sleep 1
    attempt=$((attempt + 1))
  done
  exit 1
fi
exit 0
`.trim();

// Uses POSIX dir_fd (openat) + O_NOFOLLOW + fstat to prevent symlink TOCTOU swaps.
// Fails closed with exit 15 if python3 is unavailable and no helperExecutable is configured.
const PYTHON_READ_SCRIPT = `
import errno, os, stat, sys
ws_root, rel_path, max_bytes = sys.argv[1], sys.argv[2], int(sys.argv[3])
dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
cur_fd = None
try:
    cur_fd = os.open(ws_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
        sys.exit(13)
    parts = [p for p in rel_path.split("/") if p and p != "."]
    if not parts:
        sys.exit(13)
    for seg in parts[:-1]:
        if seg == "..":
            sys.exit(13)
        nxt = os.open(seg, dir_flags, dir_fd=cur_fd)
        if not stat.S_ISDIR(os.fstat(nxt).st_mode):
            os.close(nxt)
            sys.exit(13)
        os.close(cur_fd)
        cur_fd = nxt
    leaf = parts[-1]
    if leaf == "..":
        sys.exit(13)
    leaf_fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=cur_fd)
    try:
        st = os.fstat(leaf_fd)
        if not stat.S_ISREG(st.st_mode):
            sys.exit(13)
        if st.st_size > max_bytes:
            sys.exit(14)
        total = 0
        with os.fdopen(leaf_fd, "rb", closefd=False) as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    sys.exit(14)
                sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    finally:
        os.close(leaf_fd)
except OSError as e:
    if e.errno in (errno.ELOOP, errno.ENOTDIR, errno.EACCES, errno.EPERM):
        sys.exit(13)
    if e.errno == errno.ENOENT:
        sys.exit(2)
    sys.exit(1)
finally:
    if cur_fd is not None:
        try:
            os.close(cur_fd)
        except OSError:
            pass
`.trim();

const PYTHON_WRITE_SCRIPT = `
import errno, os, stat, sys
ws_root, rel_dir, file_name, exec_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
cur_fd = None
tmp_name = f".hv-write-{exec_id}-{os.getpid()}.tmp"
tmp_created = False
try:
    cur_fd = os.open(ws_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
        sys.exit(13)
    if rel_dir not in ("", "."):
        for seg in [p for p in rel_dir.split("/") if p and p != "."]:
            if seg == "..":
                sys.exit(13)
            try:
                nxt = os.open(seg, dir_flags, dir_fd=cur_fd)
            except OSError as e:
                if e.errno != errno.ENOENT:
                    raise
                try:
                    os.mkdir(seg, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                nxt = os.open(seg, dir_flags, dir_fd=cur_fd)
            if not stat.S_ISDIR(os.fstat(nxt).st_mode):
                os.close(nxt)
                sys.exit(13)
            os.close(cur_fd)
            cur_fd = nxt
    if file_name in ("", ".", ".."):
        sys.exit(13)
    try:
        existing_st = os.lstat(file_name, dir_fd=cur_fd)
        if stat.S_ISLNK(existing_st.st_mode) or not stat.S_ISREG(existing_st.st_mode):
            sys.exit(13)
    except FileNotFoundError:
        pass
    tmp_fd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=cur_fd)
    tmp_created = True
    try:
        while True:
            chunk = sys.stdin.buffer.read(65536)
            if not chunk:
                break
            view = memoryview(chunk)
            written = 0
            while written < len(view):
                written += os.write(tmp_fd, view[written:])
        os.fsync(tmp_fd)
        tmp_st = os.fstat(tmp_fd)
        src_st = os.lstat(tmp_name, dir_fd=cur_fd)
        if (
            stat.S_ISLNK(src_st.st_mode)
            or not stat.S_ISREG(src_st.st_mode)
            or src_st.st_dev != tmp_st.st_dev
            or src_st.st_ino != tmp_st.st_ino
        ):
            sys.exit(13)
        try:
            existing_st = os.lstat(file_name, dir_fd=cur_fd)
            if stat.S_ISLNK(existing_st.st_mode) or not stat.S_ISREG(existing_st.st_mode):
                sys.exit(13)
        except FileNotFoundError:
            pass
        os.replace(tmp_name, file_name, src_dir_fd=cur_fd, dst_dir_fd=cur_fd)
        tmp_created = False
        dst_st = os.lstat(file_name, dir_fd=cur_fd)
        if (
            stat.S_ISLNK(dst_st.st_mode)
            or not stat.S_ISREG(dst_st.st_mode)
            or dst_st.st_dev != tmp_st.st_dev
            or dst_st.st_ino != tmp_st.st_ino
        ):
            sys.exit(13)
    finally:
        os.close(tmp_fd)
except OSError as e:
    if e.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.EACCES, errno.EPERM):
        sys.exit(13)
    sys.exit(1)
finally:
    if tmp_created and cur_fd is not None:
        try:
            os.unlink(tmp_name, dir_fd=cur_fd)
        except OSError:
            pass
    if cur_fd is not None:
        try:
            os.close(cur_fd)
        except OSError:
            pass
`.trim();

const READ_FILE_SCRIPT = `
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c "$1" "$2" "$3" "$4"
fi
exit 15
`.trim();

const WRITE_FILE_SCRIPT = `
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c "$1" "$2" "$3" "$4" "$5"
fi
exit 15
`.trim();

export function buildExecWrapperArgv(options: {
  shellExecutable: string;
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
    options.workspaceRoot,
    options.cwdRelative,
    ...options.argv,
  ];
}

export function buildKillExecArgv(options: {
  shellExecutable: string;
  execId: string;
}): string[] {
  const half = Math.floor(options.execId.length / 2);
  return [
    options.shellExecutable,
    '-c',
    KILL_EXEC_SCRIPT,
    'hv-kill',
    options.execId.slice(0, half),
    options.execId.slice(half),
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
    PYTHON_READ_SCRIPT,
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
    PYTHON_WRITE_SCRIPT,
    options.workspaceRoot,
    dirname(options.relPath),
    basename(options.relPath),
    options.execId,
  ];
}
