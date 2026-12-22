import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  DriveAcquisitionLimitError,
  FileNotFoundError,
  PermissionError,
} from '../shared/types';

/**
 * gdrive.spec.ts mocks both Google packages, so it cannot notice a client
 * upgrade that changes error shapes, body types or auth compatibility. This
 * spec runs the real Drive client and the real auth client over loopback HTTP;
 * only the API root URL is redirected.
 */
const endpoint = vi.hoisted(() => ({ rootUrl: '' }));

vi.mock('@googleapis/drive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@googleapis/drive')>();
  return {
    ...actual,
    drive: (options: Parameters<typeof actual.drive>[0]) =>
      actual.drive({ ...(options as any), rootUrl: endpoint.rootUrl }),
  };
});

import { GoogleDriveProvider } from './gdrive';

interface RecordedRequest {
  method: string;
  url: URL;
  authorization?: string;
  body: Buffer;
}

type Handler = (request: RecordedRequest, response: ServerResponse) => void;

const FOLDER = 'application/vnd.google-apps.folder';

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function apiError(status: number, reason: string) {
  return {
    error: {
      code: status,
      message: `simulated ${reason}`,
      errors: [{ message: `simulated ${reason}`, domain: 'global', reason }],
    },
  };
}

describe('GoogleDriveProvider over the real Google clients', () => {
  let server: Server;
  let handler: Handler;
  const requests: RecordedRequest[] = [];

  beforeAll(async () => {
    server = createServer(
      async (request: IncomingMessage, response: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const recorded: RecordedRequest = {
          method: request.method ?? '',
          url: new URL(request.url ?? '/', endpoint.rootUrl),
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks),
        };
        requests.push(recorded);
        handler(recorded, response);
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    endpoint.rootUrl = `http://127.0.0.1:${port}/`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    requests.length = 0;
  });

  const provider = () =>
    new GoogleDriveProvider({
      type: 'gdrive',
      accessToken: 'loopback-token',
      folderId: 'folder-1',
    });

  /** Serves one file named `file.bin` under the configured folder. */
  const serveFile =
    (content: Buffer, mimeType = 'application/octet-stream'): Handler =>
    (request, response) => {
      const { pathname, searchParams } = request.url;
      if (pathname.endsWith('/export') || searchParams.get('alt') === 'media') {
        response.writeHead(200, { 'content-type': mimeType });
        response.end(content);
      } else if (pathname.endsWith('/files/file-1')) {
        json(response, 200, {
          id: 'file-1',
          name: 'file.bin',
          mimeType,
          headRevisionId: 'rev-1',
          version: '7',
          parents: ['folder-1'],
          trashed: false,
        });
      } else if (pathname.endsWith('/files/folder-1')) {
        json(response, 200, {
          id: 'folder-1',
          name: 'root',
          mimeType: FOLDER,
          parents: [],
          trashed: false,
        });
      } else {
        json(response, 200, { files: [{ id: 'file-1', name: 'file.bin' }] });
      }
    };

  it('authenticates with the access token and reads binary bytes intact', async () => {
    const content = Buffer.from([0, 255, 128, 10, 13, 195, 40]);
    handler = serveFile(content);

    const result = await provider().read('file.bin', { raw: true });

    expect(Buffer.isBuffer(result)).toBe(true);
    expect(result).toEqual(content);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests)
      expect(request.authorization).toBe('Bearer loopback-token');
  });

  it('exports native documents as text', async () => {
    handler = serveFile(
      Buffer.from('exported ✓'),
      'application/vnd.google-apps.document',
    );

    expect(await provider().read('file.bin')).toBe('exported ✓');
    const exported = requests.find((r) => r.url.pathname.endsWith('/export'));
    expect(exported?.url.searchParams.get('mimeType')).toBe('text/plain');
  });

  it('streams a bounded acquisition', async () => {
    const content = Buffer.alloc(200_000, 7);
    handler = serveFile(content);

    const result = await provider().acquireById('file-1', {
      maxBytes: content.byteLength,
    });

    expect(result.bytes.equals(content)).toBe(true);
    expect(result.metadata.revisionId).toBe('rev-1');
  });

  it('aborts an acquisition whose stream exceeds the byte limit', async () => {
    let closed: Promise<unknown> | undefined;
    const base = serveFile(Buffer.alloc(0));
    handler = (request, response) => {
      if (request.url.searchParams.get('alt') !== 'media')
        return base(request, response);
      closed = new Promise((resolve) => response.once('close', resolve));
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      // Never ends: only a client-side abort can finish this response.
      response.write(Buffer.alloc(64 * 1024));
    };

    await expect(
      provider().acquireById('file-1', { maxBytes: 1024 }),
    ).rejects.toBeInstanceOf(DriveAcquisitionLimitError);
    await closed;
  });

  it.each([
    ['new', Buffer.from('uploaded ✓')],
    ['new empty', Buffer.alloc(0)],
  ])('uploads a %s file as multipart media', async (_label, content) => {
    handler = (request, response) =>
      request.method === 'POST'
        ? json(response, 200, { id: 'new-1' })
        : json(response, 200, { files: [] });

    await provider().write('note.txt', content);

    const upload = requests.find((r) => r.method === 'POST');
    expect(upload?.url.pathname).toBe('/upload/drive/v3/files');
    expect(upload?.url.searchParams.get('uploadType')).toBe('multipart');
    expect(upload?.body.includes(content)).toBe(true);
    expect(upload?.body.toString()).toContain('"parents":["folder-1"]');
  });

  it('replaces the content of an existing file', async () => {
    const content = Buffer.from([0, 255, 128, 10]);
    const base = serveFile(Buffer.alloc(0));
    handler = (request, response) =>
      request.method === 'PATCH'
        ? json(response, 200, { id: 'file-1' })
        : base(request, response);

    await provider().write('file.bin', content);

    const upload = requests.find((r) => r.method === 'PATCH');
    expect(upload?.url.pathname).toBe('/upload/drive/v3/files/file-1');
    expect(upload?.body).toEqual(content);
  });

  it.each([
    [404, 'notFound', FileNotFoundError, 'ENOENT'],
    [403, 'insufficientFilePermissions', PermissionError, 'EACCES'],
  ])('maps HTTP %i to its typed error', async (status, reason, type, code) => {
    handler = (_request, response) =>
      json(response, status, apiError(status, reason));

    const error = await provider()
      .exists('file.bin')
      .catch((e) => e);

    expect(error).toBeInstanceOf(type);
    expect(error.code).toBe(code);
    expect(requests).toHaveLength(1);
  });

  it('maps HTTP 401 to an authentication error', async () => {
    handler = (_request, response) =>
      json(response, 401, apiError(401, 'authError'));

    await expect(provider().exists('file.bin')).rejects.toMatchObject({
      code: 'EACCES',
      message: expect.stringContaining('Authentication failed'),
    });
  });

  it.each([
    'arraybuffer',
    'stream',
  ] as const)('maps a 404 on a %s download, whose error body is not parsed JSON', async (kind) => {
    const base = serveFile(Buffer.alloc(0));
    handler = (request, response) =>
      request.url.searchParams.get('alt') === 'media'
        ? json(response, 404, apiError(404, 'notFound'))
        : base(request, response);

    await expect(
      kind === 'stream'
        ? provider().acquireById('file-1', { maxBytes: 10 })
        : provider().read('file.bin'),
    ).rejects.toBeInstanceOf(FileNotFoundError);
  });

  it('retries a rate-limited read, then reports EAGAIN', async () => {
    handler = (_request, response) =>
      json(response, 429, apiError(429, 'rateLimitExceeded'));

    await expect(provider().exists('file.bin')).rejects.toMatchObject({
      code: 'EAGAIN',
    });
    expect(requests).toHaveLength(4);
  }, 30_000);

  it('recovers from a transient 503 but never replays an upload', async () => {
    let reads = 0;
    handler = (request, response) => {
      if (request.method === 'POST')
        return json(response, 503, apiError(503, 'backendError'));
      reads += 1;
      return reads === 1
        ? json(response, 503, apiError(503, 'backendError'))
        : json(response, 200, { files: [] });
    };

    await expect(provider().write('note.txt', 'x')).rejects.toMatchObject({
      code: '503',
    });
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(reads).toBe(2);
  }, 30_000);
});
