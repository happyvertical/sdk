import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const commandOptions = { timeout: 5_000, windowsHide: true, maxBuffer: 4_096 };

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Node shares its process time origin across worker threads. A fresh process
// can recognize an old ticket with its own reused PID even without OS probes.
export const nodeProcessInstance = fingerprint(String(performance.timeOrigin));

export async function processInstance(
  pid: number,
): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const proc = `/proc/${pid}`;
      const [stat, namespace, boot] = await Promise.all([
        readFile(`${proc}/stat`, 'utf8'),
        readlink(`${proc}/ns/pid`),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      // The parenthesized command name can contain spaces or parentheses.
      // The fields after its closing parenthesis start at column 3 (state).
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (!start || !/^\d+$/.test(start)) return undefined;
      return fingerprint(JSON.stringify([boot.trim(), namespace, start]));
    }
    if (process.platform === 'darwin') {
      const { stdout } = await run(
        '/bin/ps',
        ['-p', String(pid), '-o', 'lstart='],
        {
          ...commandOptions,
          // biome-ignore lint/style/useNamingConvention: POSIX environment variable names.
          env: { LC_ALL: 'C', TZ: 'UTC' },
        },
      );
      const start = stdout.trim();
      return start ? fingerprint(start) : undefined;
    }
    if (process.platform === 'win32') {
      const executable = join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const { stdout } = await run(
        executable,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        commandOptions,
      );
      const start = stdout.trim();
      return /^\d+$/.test(start) ? fingerprint(start) : undefined;
    }
  } catch {
    // A hidden or inaccessible process table cannot prove a live PID stale.
  }
  return undefined;
}
