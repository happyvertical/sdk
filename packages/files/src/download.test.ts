import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadVerifiedFile,
  type VerifiedDownloadDigest,
  type VerifiedDownloadOptions,
  type VerifiedDownloadProgress,
} from './download.js';
import { processInstance } from './process-instance.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing HTTP address');
  return `http://127.0.0.1:${address.port}/artifact`;
}

function checksum(
  data: Buffer,
  algorithm = 'sha256' as VerifiedDownloadDigest['algorithm'],
): VerifiedDownloadDigest {
  const encoding = algorithm === 'sha256' ? 'hex' : 'base64';
  return {
    algorithm,
    encoding,
    value: createHash(algorithm).update(data).digest(encoding),
  };
}

const artifact = Buffer.from(
  'A pinned model artifact for verified HTTP fixture transfers.',
);
const prefix = artifact.subarray(0, 23);
const sourceEtag = '"fixture-v1"';
const childScript = `
  import { registerHooks } from 'node:module';
  const [entry, rawOptions] = process.argv.slice(1);
  const sourceDir = new URL('.', entry).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(sourceDir) && specifier.startsWith('./') && specifier.endsWith('.js')) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
      return nextResolve(specifier, context);
    },
  });
  const { downloadVerifiedFile } = await import(entry);
  try {
    const result = await downloadVerifiedFile({
      ...JSON.parse(rawOptions),
      onProgress: progress => process.stdout.write('progress ' + JSON.stringify(progress) + '\\n'),
    });
    process.stdout.write('result ' + JSON.stringify(result) + '\\n');
  } catch (error) {
    process.stderr.write(String(error.stack) + '\\n');
    process.exitCode = 1;
  }
`;

describe('downloadVerifiedFile', () => {
  let storageRoot: string;
  let url: string;
  let express: (request: IncomingMessage, response: ServerResponse) => void;
  let servers: Server[];
  let children: ChildProcess[];

  async function startServer(handler: typeof express): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    return listen(server);
  }

  beforeEach(async () => {
    servers = [];
    children = [];
    storageRoot = await fs.realpath(
      await fs.mkdtemp(join(tmpdir(), 'verified-download-')),
    );
    express = (_request, response) => {
      response.setHeader('etag', sourceEtag);
      response.end(artifact);
    };
    url = await startServer((request, response) => express(request, response));
  });

  afterEach(async () => {
    vi.mocked(fs.rename).mockReset();
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, 'close');
          child.kill('SIGKILL');
          await closed;
        }
      }),
    );
    await Promise.all(
      servers.map(async (server) => {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }),
    );
    await fs.rm(storageRoot, { recursive: true, force: true });
  });

  function options(
    overrides: Partial<VerifiedDownloadOptions> = {},
  ): VerifiedDownloadOptions {
    return {
      url,
      storageRoot,
      destination: 'artifact.bin',
      expectedBytes: artifact.length,
      digest: checksum(artifact),
      ...overrides,
    };
  }

  async function stateFile(name: string): Promise<string> {
    const entries = await fs.readdir(storageRoot);
    const directory = entries.find((entry) =>
      entry.startsWith('.hv-download-'),
    );
    if (!directory) throw new Error('Missing partial state');
    return name === 'partial'
      ? join(storageRoot, `${directory}.partial`)
      : join(storageRoot, directory, name);
  }

  function startChild(): {
    child: ChildProcess;
    output: () => string;
    errors: () => string;
    closed: Promise<[number | null, NodeJS.Signals | null]>;
  } {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        childScript,
        new URL('./download.ts', import.meta.url).href,
        JSON.stringify(options()),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    children.push(child);
    let output = '';
    let errors = '';
    child.stdout.on('data', (part) => {
      output += part.toString();
    });
    child.stderr.on('data', (part) => {
      errors += part.toString();
    });
    return {
      child,
      output: () => output,
      errors: () => errors,
      closed: once(child, 'close'),
    };
  }

  function reply206(
    response: ServerResponse,
    start = prefix.length,
    end = artifact.length - 1,
  ): void {
    response.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${artifact.length}`,
      etag: sourceEtag,
    });
    response.end(artifact.subarray(start, end + 1));
  }

  async function savePrefix(
    etag: string | undefined = sourceEtag,
    overrides: Partial<VerifiedDownloadOptions> = {},
  ): Promise<void> {
    const controller = new AbortController();
    express = (_request, response) => {
      if (etag) response.setHeader('etag', etag);
      response.write(prefix);
    };
    await expect(
      downloadVerifiedFile(
        options({
          ...overrides,
          signal: controller.signal,
          onProgress: () => controller.abort('private reason'),
        }),
      ),
    ).rejects.toMatchObject({
      code: 'aborted',
      message: 'The download was cancelled.',
    });
    expect(await fs.readFile(await stateFile('partial'))).toEqual(prefix);
  }

  it.each([
    'sha256',
    'sha512',
  ] as const)('streams and replaces only after %s verification', async (algorithm) => {
    await fs.mkdir(join(storageRoot, 'model'));
    const path = join(storageRoot, 'model/artifact.bin');
    await fs.writeFile(path, 'old artifact');
    let progress: VerifiedDownloadProgress | undefined;
    const result = await downloadVerifiedFile(
      options({
        destination: 'model/artifact.bin',
        digest: checksum(artifact, algorithm),
        onProgress: (update) => {
          progress = update;
        },
      }),
    );
    expect(await fs.readFile(path)).toEqual(artifact);
    expect(result).toEqual({
      path,
      bytesWritten: artifact.length,
      resumedBytes: 0,
    });
    expect(progress).toEqual({
      bytesWritten: artifact.length,
      expectedBytes: artifact.length,
      resumedBytes: 0,
    });
  });

  it('handles an empty, pinned artifact', async () => {
    express = (_request, response) => {
      response.end();
    };
    const result = await downloadVerifiedFile(
      options({
        expectedBytes: 0,
        digest: checksum(Buffer.alloc(0)),
      }),
    );
    expect((await fs.stat(result.path)).size).toBe(0);
  });

  it('retakes a crashed owner ticket and resumes in a fresh process with several valid ranges', async () => {
    express = (_request, response) => {
      response.setHeader('etag', sourceEtag);
      response.write(prefix);
    };
    const stopped = startChild();
    await vi.waitFor(() => {
      expect(stopped.errors()).toBe('');
      expect(stopped.output()).toContain(`"bytesWritten":${prefix.length}`);
    });
    const competing = startChild();
    expect(await competing.closed).toEqual([1, null]);
    expect(competing.errors()).toContain(
      'A download already owns this destination.',
    );
    stopped.child.kill('SIGKILL');
    expect(await stopped.closed).toEqual([null, 'SIGKILL']);

    const requested: [string | undefined, string | undefined][] = [];
    express = (request, response) => {
      requested.push([request.headers.range, request.headers['if-range']]);
      const offset =
        requested.length === 1 ? prefix.length : prefix.length + 11;
      reply206(
        response,
        offset,
        requested.length === 1 ? offset + 10 : artifact.length - 1,
      );
    };
    const retry = startChild();
    expect(await retry.closed, retry.errors()).toEqual([0, null]);
    expect(retry.output()).toContain(`"resumedBytes":${prefix.length}`);
    expect(requested).toEqual([
      [`bytes=${prefix.length}-`, sourceEtag],
      [`bytes=${prefix.length + 11}-`, sourceEtag],
    ]);
    expect(await fs.readFile(join(storageRoot, 'artifact.bin'))).toEqual(
      artifact,
    );
  });

  it('recovers a stale ticket with its own reused PID without a process-table identity', async () => {
    await savePrefix();
    const state = dirname(await stateFile('metadata.json'));
    const ticket = `ticket-${process.pid}-${'0'.repeat(64)}-unknown-${randomUUID()}`;
    await fs.writeFile(join(state, ticket), '');
    express = (request, response) => {
      expect(request.headers.range).toBe(`bytes=${prefix.length}-`);
      reply206(response);
    };

    await expect(downloadVerifiedFile(options())).resolves.toMatchObject({
      resumedBytes: prefix.length,
    });
    expect(await fs.readdir(state)).not.toContain(ticket);
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'compares the lifetime of another live PID and keeps unverifiable competitors busy',
    async () => {
      await savePrefix();
      const state = dirname(await stateFile('metadata.json'));
      const other = spawn(process.execPath, [
        '--eval',
        'setInterval(() => {}, 1000)',
      ]);
      children.push(other);
      await once(other, 'spawn');
      const pid = other.pid;
      if (!pid) throw new Error('Missing child PID');

      const identity = await processInstance(pid);
      expect(identity).toMatch(/^[a-f\d]{64}$/);
      const ticketFor = (instance: string | undefined) =>
        `ticket-${pid}-${'0'.repeat(64)}-${instance ?? 'unknown'}-${randomUUID()}`;

      for (const liveIdentity of [identity, undefined]) {
        const ticket = join(state, ticketFor(liveIdentity));
        await fs.writeFile(ticket, '');
        await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
          code: 'busy',
        });
        await fs.unlink(ticket);
      }

      const stale = ticketFor('0'.repeat(64));
      await fs.writeFile(join(state, stale), '');
      express = (_request, response) => reply206(response);
      await expect(downloadVerifiedFile(options())).resolves.toMatchObject({
        resumedBytes: prefix.length,
      });
      expect(await fs.readdir(state)).not.toContain(stale);
      expect(other.exitCode).toBeNull();
    },
  );

  it.each([
    200, 206, 416,
  ])('restarts safely from a %i response to a resume request', async (status) => {
    await savePrefix();
    const ranges: (string | undefined)[] = [];
    express = (request, response) => {
      ranges.push(request.headers.range);
      if (ranges.length > 1 || status === 200) {
        response.setHeader('etag', '"fixture-v2"');
        response.end(artifact);
      } else if (status === 206) {
        response.writeHead(206, {
          'content-range': `bytes ${prefix.length}-${artifact.length - 1}/${artifact.length}`,
          etag: '"changed"',
        });
        response.end(Buffer.alloc(artifact.length - prefix.length, 0xff));
      } else {
        response.writeHead(416, {
          'content-range': `bytes */${prefix.length}`,
        });
        response.end();
      }
    };
    const result = await downloadVerifiedFile(options());
    expect(result.resumedBytes).toBe(0);
    expect(ranges).toEqual(
      status === 200
        ? [`bytes=${prefix.length}-`]
        : [`bytes=${prefix.length}-`, undefined],
    );
    expect(await fs.readFile(result.path)).toEqual(artifact);
  });

  it.each([
    'missing',
    'weak',
    'changed URL',
  ])('starts fresh with %s prior source identity', async (scenario) => {
    await savePrefix(
      scenario === 'missing'
        ? ''
        : scenario === 'weak'
          ? 'W/"weak"'
          : sourceEtag,
    );
    const rangeHeaders: (string | undefined)[] = [];
    express = (request, response) => {
      rangeHeaders.push(request.headers.range);
      response.end(artifact);
    };
    const result = await downloadVerifiedFile(
      options({
        url: scenario === 'changed URL' ? `${url}?another-source=1` : url,
      }),
    );
    expect(rangeHeaders).toEqual([undefined]);
    expect(result.resumedBytes).toBe(0);
  });

  it.each([
    [
      'incorrect start',
      `bytes ${prefix.length + 1}-${artifact.length - 1}/${artifact.length}`,
    ],
    [
      'incorrect total',
      `bytes ${prefix.length}-${artifact.length - 1}/${artifact.length + 1}`,
    ],
    [
      'incorrect end',
      `bytes ${prefix.length}-${artifact.length}/${artifact.length}`,
    ],
    ['malformed range', 'bytes -1-2/10'],
  ])('rejects a resumed response with %s before changing the partial', async (_scenario, contentRange) => {
    await savePrefix();
    express = (_request, response) => {
      response.writeHead(206, {
        'content-range': contentRange,
        etag: sourceEtag,
      });
      response.end(artifact.subarray(prefix.length));
    };
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'invalid-range',
    });
    expect(await fs.readFile(await stateFile('partial'))).toEqual(prefix);
  });

  it('rejects length violations including overflow on a resumed chunked body, then retries the prior prefix', async () => {
    await savePrefix();
    express = (_request, response) => {
      response.writeHead(206, {
        'content-range': `bytes ${prefix.length}-${artifact.length - 1}/${artifact.length}`,
        etag: sourceEtag,
      });
      response.write(artifact.subarray(prefix.length));
      response.end(Buffer.from([0]));
    };
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'size-mismatch',
    });
    expect(await fs.readFile(await stateFile('partial'))).toEqual(prefix);
    express = (_request, response) => reply206(response);
    await expect(downloadVerifiedFile(options())).resolves.toMatchObject({
      resumedBytes: prefix.length,
    });
  });

  it.each([
    'declared size',
    'short chunked body',
    'digest',
    'http',
    'content encoding',
  ])('preserves the old destination after failure of %s', async (scenario) => {
    const path = join(storageRoot, 'artifact.bin');
    await fs.writeFile(path, 'old artifact');
    express = (_request, response) => {
      if (scenario === 'declared size')
        response.setHeader('content-length', prefix.length);
      if (scenario === 'content encoding')
        response.setHeader('content-encoding', 'gzip');
      if (scenario === 'http') response.statusCode = 403;
      response.write(
        scenario === 'digest' ? Buffer.alloc(artifact.length) : prefix,
      );
      response.end();
    };
    const code =
      scenario === 'digest'
        ? 'digest-mismatch'
        : scenario === 'declared size' || scenario === 'short chunked body'
          ? 'size-mismatch'
          : 'http';
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code,
    });
    expect(await fs.readFile(path, 'utf8')).toBe('old artifact');
  });

  it('preserves the old destination when atomic promotion fails and retries the verified file', async () => {
    const path = join(storageRoot, 'artifact.bin');
    await fs.writeFile(path, 'old artifact');
    const { rename } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.mocked(fs.rename).mockImplementation(async (source, destination) => {
      if (destination === path) throw new Error('simulated rename failure');
      return rename(source, destination);
    });
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'filesystem',
    });
    expect(await fs.readFile(path, 'utf8')).toBe('old artifact');
    vi.mocked(fs.rename).mockReset();
    let requests = 0;
    express = (_request, response) => {
      requests++;
      response.end(artifact);
    };
    await expect(downloadVerifiedFile(options())).resolves.toMatchObject({
      resumedBytes: artifact.length,
    });
    expect(requests).toBe(0);
    expect(await fs.readFile(path)).toEqual(artifact);
  });

  it('categorizes timeout, network interruption, and callback failure', async () => {
    express = () => {};
    await expect(
      downloadVerifiedFile(options({ timeoutMs: 30 })),
    ).rejects.toMatchObject({ code: 'timeout' });
    express = (_request, response) => {
      response.destroy();
    };
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'network',
    });
    express = (_request, response) => {
      response.end(artifact);
    };
    await expect(
      downloadVerifiedFile(
        options({
          onProgress: () => {
            throw new Error('must not leak');
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'progress',
      message: 'The download progress callback failed.',
    });
  });

  it('keeps a valid written prefix when the body disconnects and verifies it on retry', async () => {
    let responseToDisconnect: ServerResponse | undefined;
    express = (_request, response) => {
      responseToDisconnect = response;
      response.setHeader('etag', sourceEtag);
      response.write(prefix);
    };
    await expect(
      downloadVerifiedFile(
        options({
          onProgress: () => responseToDisconnect?.destroy(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'network' });
    expect(await fs.readFile(await stateFile('partial'))).toEqual(prefix);
    express = (_request, response) => reply206(response);
    const result = await downloadVerifiedFile(options());
    expect(result.resumedBytes).toBe(prefix.length);
    expect(await fs.readFile(result.path)).toEqual(artifact);
  });

  it('validates the pin and pre-request cancellation before acquiring storage', async () => {
    const invalidOptions: Partial<VerifiedDownloadOptions>[] = [
      { url: 'https://client:secret@example.test/model' },
      { expectedBytes: Number.MAX_SAFE_INTEGER + 1 },
      { timeoutMs: 0x8000_0000 },
      { sourceId: '' },
      {
        digest: { algorithm: 'sha256', encoding: 'hex', value: 'z'.repeat(64) },
      },
      { digest: { ...checksum(artifact, 'sha512'), value: 'x'.repeat(88) } },
    ];
    for (const invalid of invalidOptions) {
      await expect(
        downloadVerifiedFile(options(invalid)),
      ).rejects.toMatchObject({ code: 'invalid-options' });
    }
    await expect(
      downloadVerifiedFile(
        options({
          signal: AbortSignal.abort('private reason'),
        }),
      ),
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(await fs.readdir(storageRoot)).toEqual([]);
  });

  it('rejects unsolicited partial responses and corruption of a saved prefix', async () => {
    express = (_request, response) => reply206(response);
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'invalid-range',
    });
    await savePrefix();
    await fs.writeFile(
      await stateFile('partial'),
      Buffer.alloc(prefix.length, 13),
    );
    const path = join(storageRoot, 'artifact.bin');
    await fs.writeFile(path, 'previous');
    express = (_request, response) => reply206(response);
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'digest-mismatch',
    });
    expect(await fs.readFile(path, 'utf8')).toBe('previous');
    expect((await fs.stat(await stateFile('partial'))).size).toBe(0);
  });

  it('rejects traversal, a linked parent, linked destination, and linked partial state', async () => {
    const protectedFile = join(storageRoot, 'protected.bin');
    await fs.writeFile(protectedFile, 'protected bytes');
    await fs.mkdir(join(storageRoot, 'target'));
    await fs.symlink(
      join(storageRoot, 'target'),
      join(storageRoot, 'linked-parent'),
      'dir',
    );
    await fs.symlink(protectedFile, join(storageRoot, 'linked-dest'));
    for (const destination of [
      '../artifact.bin',
      '/artifact.bin',
      'win\\file',
      'linked-parent/file',
      'linked-dest',
    ]) {
      await expect(
        downloadVerifiedFile(options({ destination })),
      ).rejects.toMatchObject({ code: 'unsafe-path' });
    }

    await savePrefix();
    const partial = await stateFile('partial');
    await fs.unlink(partial);
    await fs.symlink(protectedFile, partial);
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'unsafe-path',
    });
    await fs.unlink(partial);
    await fs.link(protectedFile, partial);
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'unsafe-path',
    });
    expect(await fs.readFile(protectedFile, 'utf8')).toBe('protected bytes');
  });

  it('sanitizes failures and state, and drops caller headers on a cross-origin redirect', async () => {
    const headers = {
      authorization: 'Bearer header-secret',
      'x-token': 'custom-secret',
    };
    url += '?signature=query-secret';
    let observed: IncomingMessage['headers'] | undefined;
    const redirected = await startServer((request, response) => {
      observed = request.headers;
      response.setHeader('etag', sourceEtag);
      response.write(prefix);
    });
    express = (request, response) => {
      expect(request.headers.authorization).toBe(headers.authorization);
      expect(request.headers['x-token']).toBe(headers['x-token']);
      response.writeHead(302, {
        location: `${redirected}?key=redirect-secret`,
      });
      response.end();
    };
    const controller = new AbortController();
    await expect(
      downloadVerifiedFile(
        options({
          headers,
          signal: controller.signal,
          onProgress: () => controller.abort('abort-secret'),
        }),
      ),
    ).rejects.toMatchObject({
      code: 'aborted',
      message: 'The download was cancelled.',
    });
    expect(observed?.authorization).toBeUndefined();
    expect(observed?.['x-token']).toBeUndefined();
    const metadata = await fs.readFile(
      await stateFile('metadata.json'),
      'utf8',
    );
    expect(metadata).not.toMatch(/secret|http/);
    expect(metadata).toContain('fixture-v1');
  });

  it('can refuse a redirect before any request reaches the target', async () => {
    let targetRequests = 0;
    const target = await startServer((_request, response) => {
      targetRequests++;
      response.end(artifact);
    });
    express = (_request, response) => {
      response.writeHead(302, { location: target });
      response.end();
    };
    const path = join(storageRoot, 'artifact.bin');
    await fs.writeFile(path, 'existing artifact');

    await expect(
      downloadVerifiedFile(options({ redirect: 'error' })),
    ).rejects.toMatchObject({
      code: 'http',
      message: 'The download redirect was refused.',
    });
    expect(targetRequests).toBe(0);
    expect(await fs.readFile(path, 'utf8')).toBe('existing artifact');

    await expect(downloadVerifiedFile(options())).resolves.toMatchObject({
      bytesWritten: artifact.length,
    });
    expect(targetRequests).toBe(1);
  });

  it('keeps a completed redirected partial outside the no-redirect policy', async () => {
    let targetRequests = 0;
    const target = await startServer((_request, response) => {
      targetRequests++;
      response.end(artifact);
    });
    express = (_request, response) => {
      response.writeHead(302, { location: target });
      response.end();
    };
    const path = join(storageRoot, 'artifact.bin');
    await fs.writeFile(path, 'existing artifact');
    const { rename } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.mocked(fs.rename).mockImplementation(async (source, destination) => {
      if (destination === path) throw new Error('simulated rename failure');
      return rename(source, destination);
    });
    await expect(downloadVerifiedFile(options())).rejects.toMatchObject({
      code: 'filesystem',
    });
    vi.mocked(fs.rename).mockReset();

    await expect(
      downloadVerifiedFile(options({ redirect: 'error' })),
    ).rejects.toMatchObject({
      code: 'http',
    });
    expect(targetRequests).toBe(1);
    expect(await fs.readFile(path, 'utf8')).toBe('existing artifact');
  });

  it('resumes across rotating signed redirect queries without sending caller credentials', async () => {
    const requests: { url?: string; range?: string; validator?: string }[] = [];
    const cdn = await startServer((request, response) => {
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers['x-token']).toBeUndefined();
      requests.push({
        url: request.url,
        range: request.headers.range,
        validator: request.headers['if-range'],
      });
      if (request.headers.range) {
        reply206(response);
      } else if (requests.length === 1) {
        response.setHeader('etag', sourceEtag);
        response.write(prefix);
      } else {
        response.end(artifact);
      }
    });
    let signed = 0;
    express = (request, response) => {
      expect(request.headers.authorization).toBe('Bearer header-secret');
      response.writeHead(302, {
        location: `${cdn}?signature=secret-${++signed}`,
      });
      response.end();
    };
    const controller = new AbortController();
    const headers = {
      authorization: 'Bearer header-secret',
      'x-token': 'custom-secret',
    };
    await expect(
      downloadVerifiedFile(
        options({
          headers,
          signal: controller.signal,
          onProgress: () => controller.abort(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'aborted' });
    const metadata = await fs.readFile(
      await stateFile('metadata.json'),
      'utf8',
    );
    expect(metadata).not.toContain('secret');
    await expect(
      downloadVerifiedFile(options({ headers })),
    ).resolves.toMatchObject({
      resumedBytes: prefix.length,
    });
    expect(requests).toEqual([
      { url: '/artifact?signature=secret-1' },
      {
        url: '/artifact?signature=secret-2',
        range: `bytes=${prefix.length}-`,
        validator: sourceEtag,
      },
    ]);
  });

  it.each([
    'same path and identity',
    'new path',
    'new identity',
  ])('uses a caller identity for a refreshed direct signed query with %s', async (scenario) => {
    const sourceId = 'pinned-fixture';
    await savePrefix(sourceEtag, {
      url: `${url}?signature=old-secret`,
      sourceId,
    });
    const requests: (string | undefined)[] = [];
    express = (request, response) => {
      requests.push(request.headers.range);
      if (request.headers.range) reply206(response);
      else response.end(artifact);
    };

    const path =
      scenario === 'new path' ? url.replace('/artifact', '/other') : url;
    const result = await downloadVerifiedFile(
      options({
        url: `${path}?signature=new-secret`,
        sourceId: scenario === 'new identity' ? 'other-fixture' : sourceId,
      }),
    );
    const reused = scenario === 'same path and identity';
    expect(result.resumedBytes).toBe(reused ? prefix.length : 0);
    expect(requests).toEqual([reused ? `bytes=${prefix.length}-` : undefined]);
  });

  it('verifies a 32 MiB fixture provided as backpressured chunks', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0xa9);
    const chunkCount = 512;
    const hash = createHash('sha256');
    for (let i = 0; i < chunkCount; i++) hash.update(chunk);
    const expectedBytes = chunkCount * chunk.length;
    express = (_request, response) => {
      let sent = 0;
      const pump = () => {
        while (sent < chunkCount) {
          sent++;
          if (!response.write(chunk)) {
            response.once('drain', pump);
            return;
          }
        }
        response.end();
      };
      pump();
    };
    const result = await downloadVerifiedFile(
      options({
        expectedBytes,
        digest: {
          algorithm: 'sha256',
          encoding: 'hex',
          value: hash.digest('hex'),
        },
      }),
    );
    expect((await fs.stat(result.path)).size).toBe(expectedBytes);
  });
});
