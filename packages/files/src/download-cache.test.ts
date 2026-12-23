import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { getTempDirectory } from '@happyvertical/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadFileWithCache } from './index';
import { LocalFilesystemProvider } from './node/local';

const implementations = {
  downloadFileWithCache: {
    get: (url: string) => downloadFileWithCache(url),
    previousRoot: join(getTempDirectory('kissd'), 'downloads'),
  },
  'LocalFilesystemProvider.downloadFileWithCache': {
    get: (url: string) =>
      new LocalFilesystemProvider({ basePath: '/' }).downloadFileWithCache(url),
    previousRoot: getTempDirectory('downloads'),
  },
};

describe.each(Object.entries(implementations))('%s', (_name, subject) => {
  let servers: Server[];
  let requests: string[];
  const created: string[] = [];

  const url = (index: number, path: string) =>
    `http://127.0.0.1:${(servers[index].address() as AddressInfo).port}${path}`;
  const read = async (from: string) => {
    const path = await subject.get(from);
    created.push(path);
    return readFileSync(path, 'utf8');
  };

  beforeEach(async () => {
    requests = [];
    servers = [0, 1].map(() =>
      createServer((req, res) => {
        const body = `${req.headers.host}${req.url}`;
        requests.push(body);
        res.setHeader('content-type', 'text/plain');
        res.end(body);
      }),
    );
    for (const server of servers) {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    }
  });

  afterEach(async () => {
    for (const path of created.splice(0)) rmSync(path, { force: true });
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });

  it('keeps a separate file for each port, query and path', async () => {
    const urls = [
      url(0, '/cache/a.txt'),
      url(1, '/cache/a.txt'),
      url(0, '/cache/a.txt?id=1'),
      url(0, '/cache/a.txt?id=2'),
      url(0, '/cache/A.txt'),
      url(0, '/cache/a.txt/b.txt'),
    ];
    // The second round is served from the cache
    for (const entry of [...urls, ...urls]) {
      expect(await read(entry)).toBe(entry.replace('http://', ''));
    }
    expect(requests).toHaveLength(urls.length);
  });

  it('shares one file between fragments of the same URL', async () => {
    await read(url(0, '/cache/doc.txt#one'));
    await read(url(0, '/cache/doc.txt#two'));
    expect(requests).toHaveLength(1);
  });

  it('does not reuse files cached by earlier releases', async () => {
    const previous = join(subject.previousRoot, '127.0.0.1/cache/old.txt');
    mkdirSync(dirname(previous), { recursive: true });
    writeFileSync(previous, 'content of another URL');
    try {
      const wanted = url(0, '/cache/old.txt');
      expect(await read(wanted)).toBe(wanted.replace('http://', ''));
      expect(existsSync(previous)).toBe(true);
    } finally {
      rmSync(previous, { force: true });
    }
  });
});
