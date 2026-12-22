import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TwitterAdapter } from '../src/adapters/twitter.js';

const credentials = {
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  accessToken: 'test-token',
  accessSecret: 'test-token-secret',
};

const encode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

function parseHeader(header: string): Record<string, string> {
  return Object.fromEntries(
    [...header.matchAll(/(\w+)="([^"]*)"/g)].map(([, key, value]) => [
      key,
      decodeURIComponent(value),
    ]),
  );
}

/** Recompute the OAuth 1.0a signature the way the receiving server does */
function expectedSignature(
  method: string,
  url: URL,
  header: Record<string, string>,
): string {
  const { oauth_signature: _signature, ...protocol } = header;
  const base = Object.entries({
    ...Object.fromEntries(url.searchParams),
    ...protocol,
  })
    .map(([key, value]) => `${encode(key)}=${encode(value)}`)
    .sort()
    .join('&');
  return createHmac(
    'sha1',
    `${credentials.apiSecret}&${credentials.accessSecret}`,
  )
    .update([method, encode(url.origin + url.pathname), encode(base)].join('&'))
    .digest('base64');
}

const invalidIds = [
  '../users/1/following/2',
  '1/retweeted_by',
  '1?oauth_nonce=x&',
  '1#',
  '%2e%2e',
  '1 OR from:someone',
  '1\n',
  '-1',
  '١٢',
  '',
  '9'.repeat(20),
];

describe('TwitterAdapter requests', () => {
  let adapter: TwitterAdapter;
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify({ data: { id: '20', text: 'hello' } })),
  );

  beforeEach(() => {
    adapter = new TwitterAdapter({ type: 'twitter', ...credentials });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockClear();
  });

  it.each(invalidIds)('rejects the id %j without a request', async (id) => {
    await expect(adapter.getMessage(id)).rejects.toThrow('must be numeric');
    await expect(adapter.getThread(id)).rejects.toThrow('must be numeric');
    if (id) {
      await expect(
        adapter.send({ from: {}, content: 'hello' }, { replyTo: id }),
      ).rejects.toThrow('must be numeric');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts numeric ids and signs the request', async () => {
    const id = '1234567890123456789';
    await expect(adapter.getMessage(id)).resolves.toMatchObject({ id: '20' });
    await adapter.send({ from: {}, content: 'hello' }, { replyTo: id });

    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).pathname).toBe(`/2/tweets/${id}`);
    const header = parseHeader(
      (init.headers as Record<string, string>).Authorization,
    );
    expect(header.oauth_signature).toBe(
      expectedSignature('GET', new URL(url), header),
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      text: 'hello',
      reply: { in_reply_to_tweet_id: id },
    });
  });

  it('never takes OAuth values from request parameters', () => {
    const header = parseHeader(
      // biome-ignore lint/complexity/useLiteralKeys: private method
      adapter['generateOAuthSignature']('GET', 'https://example.com/', {
        oauth_nonce: 'chosen',
        oauth_token: 'chosen',
        oauth_other: 'chosen',
      }),
    );
    expect(Object.values(header)).not.toContain('chosen');
    expect(header.oauth_token).toBe(credentials.accessToken);
    expect(Object.keys(header)).not.toContain('oauth_other');
  });
});
