import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { VerifiedDownloadError } from './download-error.js';
import { nodeProcessInstance, processInstance } from './process-instance.js';

const statePrefix = '.hv-download-';
const ticketName =
  /^ticket-([1-9]\d{0,9})-([a-f\d]{64})-(unknown|[a-f\d]{64})-[a-f\d-]{36}$/;
const legacyTicketName = /^ticket-([1-9]\d{0,9})-[a-f\d-]{36}$/;
const liveTickets = new Set<string>();
let ownProcessInstance: Promise<string | undefined> | undefined;
const metadataLimit = 16_384;

export interface DownloadLocation {
  destination: string;
  stateDirectory: string;
  partial: string;
  metadata: string;
  pendingMetadata: string;
}

export interface PartialMetadata {
  version: 1;
  source: string;
  endpoint: string;
  etag: string | null;
  complete: boolean;
}

export function sourceFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function strongEtag(value: string | null): string | null {
  return value && value.length <= 4096 && /^"[!#-~\u0080-\u00ff]*"$/.test(value)
    ? value
    : null;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function inspect(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
    return undefined;
  }
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) throw error;
  }
  if (!(await inspect(path))?.isDirectory()) {
    throw new VerifiedDownloadError(
      'unsafe-path',
      'A download directory is unsafe.',
    );
  }
}

export async function checkDestination(path: string): Promise<void> {
  const stats = await inspect(path);
  if (stats && !stats.isFile()) {
    throw new VerifiedDownloadError(
      'unsafe-path',
      'The download destination is unsafe.',
    );
  }
}

function unsafeSegment(segment: string): boolean {
  return (
    !segment ||
    /[\\:<>|?*"]|[. ]$/.test(segment) ||
    Array.from(segment).some((character) => character.charCodeAt(0) < 32) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment) ||
    /~[0-9]/.test(segment) ||
    portableName(segment).startsWith(statePrefix)
  );
}

function portableName(segment: string): string {
  return segment
    .normalize('NFKC')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFKC');
}

export async function downloadLocation(
  storageRoot: string,
  destination: string,
): Promise<DownloadLocation> {
  if (
    typeof storageRoot !== 'string' ||
    !storageRoot ||
    storageRoot.includes('\0') ||
    typeof destination !== 'string'
  ) {
    throw new VerifiedDownloadError(
      'invalid-options',
      'A storage root and relative destination are required.',
    );
  }
  const segments = destination.split('/');
  const filename = segments.pop() ?? '';
  if (unsafeSegment(filename) || segments.some(unsafeSegment)) {
    throw new VerifiedDownloadError(
      'unsafe-path',
      'Use a safe relative download destination.',
    );
  }
  const root = resolve(storageRoot);
  if (!(await inspect(root))?.isDirectory()) {
    throw new VerifiedDownloadError(
      'unsafe-path',
      'The storage root must be an existing directory.',
    );
  }
  let parent = await realpath(root);
  for (const segment of segments) {
    parent = join(parent, segment);
    await ensureDirectory(parent);
  }
  const path = join(parent, filename);
  await checkDestination(path);

  // Case and normalization aliases must share ownership on case-insensitive filesystems.
  const key = sourceFingerprint(portableName(filename));
  const stateDirectory = join(parent, `${statePrefix}${key}`);
  await ensureDirectory(stateDirectory);
  return {
    destination: path,
    stateDirectory,
    partial: `${stateDirectory}.partial`,
    metadata: join(stateDirectory, 'metadata.json'),
    pendingMetadata: join(stateDirectory, 'metadata.pending'),
  };
}

function processExists(pid: number): boolean {
  // Node accepts a signed 32-bit positive PID. Never signal a process group.
  if (pid > 0x7fff_ffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) return false;
    if (hasErrorCode(error, 'EPERM')) return true;
    throw error;
  }
}

async function ticketIsLive(
  ticket: string,
  match: RegExpExecArray,
): Promise<boolean> {
  const pid = Number(match[1]);
  if (liveTickets.has(ticket)) return true;
  if (!processExists(pid)) return false;

  const nodeInstance = match[2];
  if (pid === process.pid && nodeInstance) {
    return nodeInstance === nodeProcessInstance;
  }
  const savedInstance = match[3];
  if (!savedInstance || savedInstance === 'unknown') return true;

  const currentInstance = await processInstance(pid);
  return currentInstance === undefined || currentInstance === savedInstance;
}

async function remove(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  }
}

export async function ownDownload<T>(
  location: DownloadLocation,
  run: () => Promise<T>,
): Promise<T> {
  ownProcessInstance ??= processInstance(process.pid);
  const instance = (await ownProcessInstance) ?? 'unknown';
  const name = `ticket-${process.pid}-${nodeProcessInstance}-${instance}-${randomUUID()}`;
  const ticket = join(location.stateDirectory, name);

  // Publish a unique ticket before looking for competitors. Any later caller
  // sees this ticket before it can mutate state, and crashes leave only dead
  // tickets. Two simultaneous callers may both get a retryable busy error.
  const file = await open(ticket, 'wx', 0o600);
  liveTickets.add(ticket);
  try {
    await file.close();
    for (const entry of await readdir(location.stateDirectory)) {
      const match = ticketName.exec(entry) ?? legacyTicketName.exec(entry);
      if (entry === name || !match) continue;
      const competitor = join(location.stateDirectory, entry);
      if (await ticketIsLive(competitor, match)) {
        throw new VerifiedDownloadError(
          'busy',
          'A download already owns this destination.',
        );
      }
      await remove(competitor);
    }
    return await run();
  } finally {
    liveTickets.delete(ticket);
    await remove(ticket).catch(() => {});
  }
}

function checkStateFile(stats: Stats): void {
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new VerifiedDownloadError(
      'unsafe-path',
      'A download state file is unsafe.',
    );
  }
}

async function openStateFile(path: string, create: true): Promise<FileHandle>;
async function openStateFile(
  path: string,
  create: false,
): Promise<FileHandle | undefined>;
async function openStateFile(
  path: string,
  create: boolean,
): Promise<FileHandle | undefined> {
  const stats = await inspect(path);
  if (stats) checkStateFile(stats);
  else if (!create) return undefined;

  const flags = create
    ? constants.O_RDWR | (stats ? 0 : constants.O_CREAT | constants.O_EXCL)
    : constants.O_RDONLY;
  const file = await open(
    path,
    flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    const opened = await file.stat();
    checkStateFile(opened);
    if (stats && (stats.dev !== opened.dev || stats.ino !== opened.ino)) {
      throw new VerifiedDownloadError(
        'unsafe-path',
        'A download state file changed while opening.',
      );
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function openPartial(location: DownloadLocation): Promise<FileHandle> {
  return openStateFile(location.partial, true);
}

export async function readMetadata(
  location: DownloadLocation,
): Promise<PartialMetadata | undefined> {
  const file = await openStateFile(location.metadata, false);
  if (!file) return undefined;

  try {
    const length = (await file.stat()).size;
    if (length > metadataLimit) return undefined;
    const data = Buffer.alloc(length);
    const { bytesRead } = await file.read(data, 0, length, 0);
    if (bytesRead !== length) return undefined;

    let metadata: PartialMetadata;
    try {
      metadata = JSON.parse(data.toString('utf8'));
    } catch {
      return undefined;
    }
    if (
      metadata?.version !== 1 ||
      typeof metadata.source !== 'string' ||
      typeof metadata.endpoint !== 'string' ||
      typeof metadata.complete !== 'boolean' ||
      (metadata.etag !== null &&
        (typeof metadata.etag !== 'string' || !strongEtag(metadata.etag)))
    )
      return undefined;
    return metadata;
  } finally {
    await file.close();
  }
}

export async function writeMetadata(
  location: DownloadLocation,
  metadata: PartialMetadata,
): Promise<void> {
  const previous = await inspect(location.pendingMetadata);
  if (previous) {
    checkStateFile(previous);
    await remove(location.pendingMetadata);
  }
  const file = await open(location.pendingMetadata, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(metadata));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(location.pendingMetadata, location.metadata);
}

export async function eraseMetadata(location: DownloadLocation): Promise<void> {
  await remove(location.metadata);
}
