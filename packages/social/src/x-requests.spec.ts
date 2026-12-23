import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { XAdapter } from './adapters/x.js';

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

describe('XAdapter requests', () => {
  let adapter: XAdapter;
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(
        JSON.stringify({
          data: {
            id: '20',
            text: 'hello',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        }),
      ),
  );

  beforeEach(() => {
    adapter = new XAdapter({
      type: 'x',
      publishMode: 'public',
      ...credentials,
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockClear();
  });

  it.each(invalidIds)('rejects the id %j without a request', async (id) => {
    const error = { code: 'INVALID_POST_ID', platform: 'x' };
    await expect(adapter.getPost(id)).rejects.toMatchObject(error);
    await expect(adapter.getAnalytics(id)).rejects.toMatchObject(error);
    await expect(adapter.deletePost(id)).rejects.toMatchObject(error);
    if (id) {
      await expect(
        adapter.publishText({ text: 'hello', replyTo: id }),
      ).rejects.toMatchObject(error);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts numeric ids and signs the request', async () => {
    const id = '1234567890123456789';
    await adapter.getPost(id);
    await adapter.deletePost(id);
    await adapter.publishText({ text: 'hello', replyTo: id });

    for (const [url, init] of fetchMock.mock.calls) {
      const header = parseHeader(
        (init.headers as Record<string, string>).Authorization,
      );
      expect(header.oauth_signature).toBe(
        expectedSignature(init.method as string, new URL(url), header),
      );
    }
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe(
      `/2/tweets/${id}`,
    );
    expect(fetchMock.mock.calls[1]).toMatchObject([
      `https://api.twitter.com/2/tweets/${id}`,
      { method: 'DELETE' },
    ]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body as string)).toEqual({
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
