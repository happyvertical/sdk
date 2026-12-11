import { createHash, timingSafeEqual } from 'node:crypto';
import { type FileHandle, rename } from 'node:fs/promises';
import { VerifiedDownloadError } from './download-error.js';
import {
  checkDestination,
  type DownloadLocation,
  downloadLocation,
  eraseMetadata,
  openPartial,
  ownDownload,
  readMetadata,
  sourceFingerprint,
  strongEtag,
  writeMetadata,
} from './download-state.js';
import { buildFetchSignal } from './fetch-signal.js';

export type { VerifiedDownloadErrorCode } from './download-error.js';
export { VerifiedDownloadError } from './download-error.js';

export interface VerifiedDownloadDigest {
  algorithm: 'sha256' | 'sha512';
  encoding: 'hex' | 'base64';
  value: string;
}

export interface VerifiedDownloadOptions {
  url: string | URL;
  /** Stable caller identity for a URL whose signed query is refreshed. */
  sourceId?: string;
  /** Existing private storage directory owned by the caller. */
  storageRoot: string;
  /** Slash-separated relative file path under storageRoot. */
  destination: string;
  expectedBytes: number;
  digest: VerifiedDownloadDigest;
  headers?: HeadersInit;
  /** Reject redirects. The default follows redirects with same-origin caller headers. */
  redirect?: 'error';
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called after writing bytes. Counts can reset when a server forces a restart. */
  onProgress?: (progress: VerifiedDownloadProgress) => void;
}

export interface VerifiedDownloadProgress {
  bytesWritten: number;
  expectedBytes: number;
  resumedBytes: number;
}

export interface VerifiedDownloadResult {
  path: string;
  bytesWritten: number;
  resumedBytes: number;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const verificationBufferSize = 128 * 1024;

function httpUrl(value: string | URL, base?: URL): URL {
  const url = new URL(value, base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error('Invalid HTTP URL');
  }
  url.hash = '';
  return url;
}

function urlScope(url: URL): string {
  return url.origin + url.pathname;
}

function pin(options: VerifiedDownloadOptions) {
  const { expectedBytes, digest, timeoutMs, onProgress, sourceId, redirect } =
    options;
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 0 ||
    (timeoutMs !== undefined &&
      (!Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > 0x7fff_ffff)) ||
    (onProgress !== undefined && typeof onProgress !== 'function') ||
    (redirect !== undefined && redirect !== 'error') ||
    (sourceId !== undefined &&
      (typeof sourceId !== 'string' ||
        sourceId.length === 0 ||
        sourceId.length > 1_024))
  ) {
    throw new VerifiedDownloadError(
      'invalid-options',
      'The download size, timeout, progress callback, source identity, or redirect policy is invalid.',
    );
  }

  const algorithm = digest?.algorithm;
  const encoding = digest?.encoding;
  const value = digest?.value;
  const digestBytes = algorithm === 'sha256' ? 32 : 64;
  if (
    (algorithm !== 'sha256' && algorithm !== 'sha512') ||
    (encoding !== 'hex' && encoding !== 'base64') ||
    typeof value !== 'string' ||
    value.length !==
      (encoding === 'hex' ? digestBytes * 2 : Math.ceil(digestBytes / 3) * 4)
  ) {
    throw new VerifiedDownloadError(
      'invalid-options',
      'A valid SHA-256 or SHA-512 digest is required.',
    );
  }
  const expectedDigest = Buffer.from(value, encoding);
  if (
    expectedDigest.length !== digestBytes ||
    expectedDigest.toString(encoding) !==
      (encoding === 'hex' ? value.toLowerCase() : value)
  ) {
    throw new VerifiedDownloadError(
      'invalid-options',
      'The digest encoding is invalid.',
    );
  }

  try {
    const url = httpUrl(options.url);
    const headers = new Headers(options.headers);
    headers.delete('range');
    headers.delete('if-range');
    headers.set('accept-encoding', 'identity');
    return {
      url,
      headers,
      rejectRedirects: redirect === 'error',
      source: sourceFingerprint(
        JSON.stringify([
          sourceId === undefined ? url.href : [urlScope(url), sourceId],
          expectedBytes,
          algorithm,
          expectedDigest.toString('hex'),
          ...(redirect ? [redirect] : []),
        ]),
      ),
      algorithm,
      expectedDigest,
      signal: buildFetchSignal(timeoutMs, options.signal),
    };
  } catch {
    throw new VerifiedDownloadError(
      'invalid-options',
      'The download URL, headers, or signal is invalid.',
    );
  }
}

type DownloadPin = ReturnType<typeof pin>;
type RangeRequest = { offset: number; etag: string };

async function request(
  { url, headers: initialHeaders, signal, rejectRedirects }: DownloadPin,
  range?: RangeRequest,
): Promise<Response> {
  const headers = new Headers(initialHeaders);
  if (range) {
    headers.set('range', `bytes=${range.offset}-`);
    headers.set('if-range', range.etag);
  }
  for (let redirects = 0; redirects <= 10; redirects++) {
    let response: Response;
    // A fetch failure may include credentials inside a URL or reason field.
    try {
      response = await fetch(url, { headers, signal, redirect: 'manual' });
    } catch {
      throw new VerifiedDownloadError(
        'network',
        'The download request failed.',
      );
    }
    if (!redirectStatuses.has(response.status)) return response;

    await releaseBody(response);
    if (rejectRedirects) {
      throw new VerifiedDownloadError(
        'http',
        'The download redirect was refused.',
      );
    }
    const location = response.headers.get('location');
    let next: URL;
    try {
      if (!location || redirects === 10) throw new Error();
      next = httpUrl(location, url);
    } catch {
      throw new VerifiedDownloadError(
        'http',
        'The download returned an invalid redirect.',
      );
    }
    if (url.origin !== next.origin) {
      for (const name of initialHeaders.keys()) {
        if (name !== 'accept-encoding') headers.delete(name);
      }
    }
    url = next;
  }
  throw new VerifiedDownloadError(
    'http',
    'The download returned too many redirects.',
  );
}

async function releaseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function responseLength(
  response: Response,
  offset: number,
  expectedBytes: number,
): number {
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new VerifiedDownloadError(
      'http',
      'The download requires an identity-encoded response.',
    );
  }

  const contentRange = response.headers.get('content-range');
  let length = expectedBytes;
  if (response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange ?? '');
    if (!match) {
      throw new VerifiedDownloadError(
        'invalid-range',
        'The partial response omitted a valid byte range.',
      );
    }
    const [start, end, total] = match.slice(1).map(Number);
    if (
      start !== offset ||
      !Number.isSafeInteger(end) ||
      end < start ||
      end >= expectedBytes ||
      total !== expectedBytes
    ) {
      throw new VerifiedDownloadError(
        'invalid-range',
        'The partial response range does not match the artifact.',
      );
    }
    length = end - start + 1;
  } else if (contentRange !== null) {
    throw new VerifiedDownloadError(
      'invalid-range',
      'A full response must not declare a byte range.',
    );
  }

  const contentLength = response.headers.get('content-length');
  if (
    contentLength !== null &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) !== length)
  ) {
    throw new VerifiedDownloadError(
      'size-mismatch',
      'The declared response length does not match the artifact.',
    );
  }
  return length;
}

function reportProgress(
  options: VerifiedDownloadOptions,
  bytesWritten: number,
  resumedBytes: number,
): void {
  try {
    options.onProgress?.({
      bytesWritten,
      expectedBytes: options.expectedBytes,
      resumedBytes,
    });
  } catch {
    throw new VerifiedDownloadError(
      'progress',
      'The download progress callback failed.',
    );
  }
}

async function writeBody(
  file: FileHandle,
  response: Response,
  offset: number,
  length: number,
  signal: AbortSignal | undefined,
  report: (bytesWritten: number) => void,
): Promise<number> {
  const reader = response.body?.getReader();
  let position = offset;
  try {
    // Pull one chunk at a time and enforce the bound before any write.
    while (reader) {
      signal?.throwIfAborted();
      const result = await reader.read().catch(() => {
        throw new VerifiedDownloadError(
          'network',
          'The download response was interrupted.',
        );
      });
      if (result.done) break;

      const chunk = result.value;
      if (chunk.byteLength > length - (position - offset)) {
        throw new VerifiedDownloadError(
          'size-mismatch',
          'The response exceeded its expected length.',
        );
      }
      for (let written = 0; written < chunk.byteLength; ) {
        signal?.throwIfAborted();
        const { bytesWritten } = await file.write(
          chunk,
          written,
          chunk.byteLength - written,
          position,
        );
        if (bytesWritten === 0)
          throw new VerifiedDownloadError(
            'filesystem',
            'The partial file could not be written.',
          );
        written += bytesWritten;
        position += bytesWritten;
      }
      if (chunk.byteLength > 0) report(position);
    }
    if (position - offset !== length) {
      throw new VerifiedDownloadError(
        'size-mismatch',
        'The response ended before its expected length.',
      );
    }
    return position;
  } catch (error) {
    if (
      error instanceof VerifiedDownloadError &&
      error.code === 'size-mismatch'
    ) {
      await file.truncate(offset);
    }
    // Keep the valid prefix on interruption. The next holder obtains its size
    // from the actual file and only appends under the same strong ETag.
    throw error;
  } finally {
    reader?.releaseLock();
  }
}

async function receive(
  options: VerifiedDownloadOptions,
  artifact: DownloadPin,
  location: DownloadLocation,
  file: FileHandle,
): Promise<number> {
  const metadata = await readMetadata(location);
  const savedBytes = (await file.stat()).size;
  if (
    metadata?.source === artifact.source &&
    metadata.complete &&
    savedBytes === options.expectedBytes
  ) {
    return savedBytes;
  }
  let current = metadata?.source === artifact.source ? metadata : undefined;
  let offset =
    current?.etag && savedBytes < options.expectedBytes ? savedBytes : 0;
  let resumedBytes = offset;

  // A server can satisfy an open-ended Range in several responses.
  for (;;) {
    artifact.signal?.throwIfAborted();
    const range =
      offset && current?.etag ? { offset, etag: current.etag } : undefined;
    const response = await request(artifact, range);

    try {
      const etag = strongEtag(response.headers.get('etag'));
      const endpoint = sourceFingerprint(urlScope(new URL(response.url)));
      if (
        range &&
        (response.status === 416 ||
          (response.status === 206 &&
            (current?.endpoint !== endpoint || etag !== range.etag)))
      ) {
        // A 416 never proves completeness. A changed representation must not
        // contribute any bytes from its partial response.
        offset = 0;
        resumedBytes = 0;
        continue;
      }
      if (response.status === 200) {
        offset = 0;
        resumedBytes = 0;
      } else if (response.status === 206) {
        if (!range) {
          throw new VerifiedDownloadError(
            'invalid-range',
            'The server returned an unsolicited partial response.',
          );
        }
      } else {
        throw new VerifiedDownloadError(
          'http',
          `The download returned HTTP ${response.status}.`,
        );
      }
      const length = responseLength(response, offset, options.expectedBytes);

      if (response.status === 200) {
        // Reset bytes before replacing their identity. An interruption between
        // these operations leaves an empty or newly identified partial.
        await file.truncate(0);
        current = {
          version: 1,
          source: artifact.source,
          endpoint,
          etag,
          complete: false,
        };
        await writeMetadata(location, current);
      }

      offset = await writeBody(
        file,
        response,
        offset,
        length,
        artifact.signal,
        (position) => reportProgress(options, position, resumedBytes),
      );
      if (offset === options.expectedBytes) {
        await file.sync();
        await writeMetadata(location, {
          version: 1,
          source: artifact.source,
          endpoint,
          etag,
          complete: true,
        });
        return resumedBytes;
      }
    } finally {
      await releaseBody(response);
    }
  }
}

async function verify(
  file: FileHandle,
  location: DownloadLocation,
  artifact: DownloadPin,
  expectedBytes: number,
): Promise<void> {
  const hash = createHash(artifact.algorithm);
  const buffer = Buffer.allocUnsafe(verificationBufferSize);
  let position = 0;
  while (position < expectedBytes) {
    artifact.signal?.throwIfAborted();
    const length = Math.min(buffer.length, expectedBytes - position);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (
    position !== expectedBytes ||
    (await file.stat()).size !== expectedBytes
  ) {
    await file.truncate(0);
    await eraseMetadata(location);
    throw new VerifiedDownloadError(
      'size-mismatch',
      'The local partial does not have the expected size.',
    );
  }
  if (!timingSafeEqual(hash.digest(), artifact.expectedDigest)) {
    await file.truncate(0);
    await eraseMetadata(location);
    throw new VerifiedDownloadError(
      'digest-mismatch',
      'The download digest does not match the artifact.',
    );
  }
}

/**
 * Stream a pinned HTTP artifact into private local storage. The destination
 * changes atomically after the exact byte length and trusted digest are verified.
 */
export async function downloadVerifiedFile(
  input: VerifiedDownloadOptions,
): Promise<VerifiedDownloadResult> {
  const options = { ...input };
  const artifact = pin(options);
  try {
    artifact.signal?.throwIfAborted();
    const location = await downloadLocation(
      options.storageRoot,
      options.destination,
    );
    return await ownDownload(location, async () => {
      artifact.signal?.throwIfAborted();
      const file = await openPartial(location);
      let resumedBytes: number;
      try {
        resumedBytes = await receive(options, artifact, location, file);
        await verify(file, location, artifact, options.expectedBytes);
      } finally {
        await file.close();
      }

      await checkDestination(location.destination);
      artifact.signal?.throwIfAborted();
      await rename(location.partial, location.destination);
      await eraseMetadata(location).catch(() => {});
      return {
        path: location.destination,
        bytesWritten: options.expectedBytes,
        resumedBytes,
      };
    });
  } catch (error) {
    if (artifact.signal?.aborted) {
      if (
        options.signal?.aborted &&
        options.signal.reason === artifact.signal.reason
      ) {
        throw new VerifiedDownloadError(
          'aborted',
          'The download was cancelled.',
        );
      }
      throw new VerifiedDownloadError('timeout', 'The download timed out.');
    }
    if (error instanceof VerifiedDownloadError) throw error;
    throw new VerifiedDownloadError(
      'filesystem',
      'The download could not use the selected storage.',
    );
  }
}
