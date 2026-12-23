import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Document } from './document';

describe('download cache', () => {
  let cacheDir: string;
  let requests: string[];

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), 'documents-cache-'));
    requests = [];
    vi.stubGlobal('fetch', async (input: string) => {
      requests.push(input);
      return new Response(`body of ${input}`);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const open = (url: string, type = 'text/plain') =>
    Document.create(url, { cacheDir, type });
  const read = async (url: string) =>
    readFileSync((await open(url)).localPath, 'utf8');

  it.each([
    [
      'host punctuation',
      'https://docs.example.com/a.txt',
      'https://docs-example.com/a.txt',
    ],
    [
      'query',
      'https://example.com/a.txt?id=1',
      'https://example.com/a.txt?id=2',
    ],
    ['port', 'https://example.com/a.txt', 'https://example.com:8443/a.txt'],
    ['scheme', 'https://example.com/a.txt', 'http://example.com/a.txt'],
    ['path case', 'https://example.com/a.txt', 'https://example.com/A.txt'],
    ['trailing slash', 'https://example.com/a', 'https://example.com/a/'],
    ['nesting', 'https://example.com/a', 'https://example.com/a/b'],
    ['empty path', 'https://example.com/', 'https://example.com/a'],
  ])('keeps URLs apart that differ in %s', async (_name, first, second) => {
    for (const url of [first, second, first, second]) {
      expect(await read(url)).toBe(`body of ${url}`);
    }
    // The second round came from the cache
    expect(requests).toEqual([first, second]);
  });

  it('opens one URL under two types', async () => {
    const url = 'https://example.com/';
    const text = await open(url);
    const pdf = await open(url, 'application/pdf');
    expect(readFileSync(text.localPath, 'utf8')).toBe(`body of ${url}`);
    expect(readFileSync(pdf.localPath, 'utf8')).toBe(`body of ${url}`);
  });

  it('shares one entry between fragments of a URL', async () => {
    await open('https://example.com/a.txt#one');
    await open('https://example.com/a.txt#two');
    expect(requests).toHaveLength(1);
  });

  it('does not reuse entries written by earlier releases', async () => {
    const url = 'https://docs.example.com/a.txt';
    const doc = new Document(url, { cacheDir });
    const layouts = [
      join(cacheDir, 'docs-example-com', 'a.txt'),
      // The new relative path, requested as a path from the older layout
      join(cacheDir, 'docs-example-com', relative(cacheDir, doc.localPath)),
    ];
    for (const path of layouts) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'content of another URL');
    }
    expect(await read(url)).toBe(`body of ${url}`);
  });

  it('keeps the file name and extension of the URL', () => {
    const doc = new Document('https://example.com/dir/report.docx?v=2', {
      cacheDir,
    });
    expect(doc.localPath.endsWith(join('dir', 'report.docx'))).toBe(true);
    expect(extname(doc.localPath)).toBe('.docx');
  });

  it('accepts very long host names', async () => {
    const url = `https://${Array(4).fill('a'.repeat(60)).join('.')}.com/a.txt`;
    expect(await read(url)).toBe(`body of ${url}`);
  });
});
