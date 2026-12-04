import { describe, expect, it, vi } from 'vitest';
import type { ForgeTransport } from '../forge/types.js';
import { ForgejoForgeProvider } from './forge.js';
import { ForgejoTransport } from './transport.js';

const BASE_URL = 'https://forge.test/api/v1';

function transport(response: () => Response) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => response());
  return {
    fetch,
    transport: new ForgejoTransport({
      token: 'secret-token',
      baseUrl: `${BASE_URL}/`,
      fetch: fetch as unknown as typeof globalThis.fetch,
    }),
  };
}

function provider(
  handler: (method: string, path: string, body: unknown) => unknown,
) {
  const request = vi.fn(async (input) => ({
    data: handler(input.method, input.path, input.body),
    metadata: { provider: 'forgejo', status: 200 },
  }));
  return new ForgejoForgeProvider({
    owner: 'o',
    repo: 'r',
    transport: { request } as unknown as ForgeTransport,
  });
}

describe('ForgejoTransport', () => {
  it('authenticates with a token header and reports totals', async () => {
    const target = transport(
      () =>
        new Response('[]', {
          headers: { 'x-total-count': '4', 'x-request-id': 'req-1' },
        }),
    );
    const response = await target.transport.request({
      method: 'GET',
      path: '/repos/o/r',
    });
    expect(target.fetch).toHaveBeenCalledWith(
      `${BASE_URL}/repos/o/r`,
      expect.objectContaining({
        redirect: 'manual',
        headers: expect.objectContaining({
          Authorization: 'token secret-token',
        }),
      }),
    );
    expect(response.metadata).toMatchObject({
      provider: 'forgejo',
      requestId: 'req-1',
      pagination: { totalCount: 4 },
    });
  });

  it.each([
    'https://evil.test/api/v1/repos/o/r',
    'http://forge.test/api/v1/repos/o/r',
    'https://forge.test@evil.test/x',
    'https://user:pass@forge.test/x',
    '@evil.test/x',
    'repos/o/r',
  ])('never sends the token for %s', async (path) => {
    const target = transport(() => new Response('{}'));
    await expect(
      target.transport.request({ method: 'GET', path }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(target.fetch).not.toHaveBeenCalled();
  });

  it('accepts absolute paths on the configured origin', async () => {
    const target = transport(() => new Response('{}'));
    await target.transport.request({
      method: 'GET',
      path: `${BASE_URL}/version`,
    });
    expect(target.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    '',
    '/api/v1',
    'ftp://forge.test',
    'https://u:p@forge.test/api/v1',
  ])('rejects base URL %j', (baseUrl) => {
    expect(() => new ForgejoTransport({ token: 't', baseUrl })).toThrow(
      expect.objectContaining({ code: 'CONFIGURATION_ERROR' }),
    );
  });

  it.each([
    [401, {}, 'AUTHENTICATION_FAILED', false],
    [403, {}, 'PROVIDER_ERROR', false],
    [404, {}, 'NOT_FOUND', false],
    [422, {}, 'INVALID_INPUT', false],
    [429, {}, 'RATE_LIMITED', true],
    [302, { location: 'https://evil.test' }, 'PROVIDER_ERROR', false],
    [503, {}, 'PROVIDER_ERROR', true],
  ] as const)('maps status %i', async (status, headers, code, retryable) => {
    const target = transport(
      () => new Response('{"message":"bad secret-token"}', { status, headers }),
    );
    const error = await target.transport
      .request({ method: 'GET', path: '/x' })
      .catch((caught) => caught);
    expect(error).toMatchObject({ code, retryable, provider: 'forgejo' });
    expect(`${error.message}${JSON.stringify(error.details)}`).not.toContain(
      'secret-token',
    );
  });

  it('reads Retry-After seconds and dates', async () => {
    for (const value of ['30', new Date(Date.now() + 30_000).toUTCString()]) {
      const target = transport(
        () =>
          new Response('', { status: 429, headers: { 'retry-after': value } }),
      );
      const error = await target.transport
        .request({ method: 'GET', path: '/x' })
        .catch((caught) => caught);
      expect(error.rateLimit.retryAfterMs).toBeGreaterThan(25_000);
      expect(error.rateLimit.retryAfterMs).toBeLessThanOrEqual(30_000);
    }
  });

  it('wraps network failures as retryable transport errors', async () => {
    const target = transport(() => {
      throw new TypeError('offline');
    });
    await expect(
      target.transport.request({ method: 'GET', path: '/x' }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_ERROR', retryable: true });
  });
});

describe('ForgejoForgeProvider', () => {
  it('normalizes repository and pull-request parity fields', async () => {
    const target = provider((_method, path) =>
      path === '/repos/o/r'
        ? {
            id: 5,
            name: 'r',
            full_name: 'o/r',
            owner: { login: 'o' },
            default_branch: 'main',
            private: true,
          }
        : {
            id: 9,
            number: 3,
            state: 'closed',
            merged: true,
            draft: false,
            merge_commit_sha: 'm',
            head: { ref: 'refs/pull/3/head', label: 'topic', sha: 'h' },
            base: { ref: 'main', sha: 'b' },
          },
    );
    await expect(target.getRepository()).resolves.toMatchObject({
      data: { id: '5', fullName: 'o/r', defaultBranch: 'main', private: true },
    });
    await expect(target.getPullRequest(3)).resolves.toMatchObject({
      data: {
        id: '9',
        number: 3,
        state: 'closed',
        merged: true,
        headSha: 'h',
        headRef: 'topic',
        baseRef: 'main',
        mergeCommitSha: 'm',
      },
    });
  });

  it('lists commit statuses newest first from the `status` field', async () => {
    const target = provider((_method, path) =>
      path.endsWith('page=1')
        ? [
            { id: 1, status: 'pending', context: 'ci' },
            { id: 2, status: 'success', context: 'ci' },
          ]
        : [],
    );
    const response = await target.listCommitStatuses('abc');
    expect(response.data.map((s) => [s.id, s.state, s.sha])).toEqual([
      ['2', 'success', 'abc'],
      ['1', 'pending', 'abc'],
    ]);
  });

  it('fails instead of truncating a listing', async () => {
    const target = provider(() => [{ id: 1, status: 'success', context: 'c' }]);
    await expect(target.listCommitStatuses('abc')).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
    await expect(target.listPullRequestReviews(1)).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });

  it('publishes commit statuses and reads commits', async () => {
    const seen: unknown[] = [];
    const target = provider((method, path, body) => {
      seen.push([method, path, body]);
      return { id: 4, status: 'success', context: 'ci' };
    });
    await target.createCommitStatus({
      sha: 'abc',
      state: 'success',
      context: 'ci',
    });
    await target.getCommit('abc');
    expect(seen).toMatchObject([
      ['POST', '/repos/o/r/statuses/abc', { state: 'success', context: 'ci' }],
      ['GET', '/repos/o/r/git/commits/abc', undefined],
    ]);
  });

  it('rejects unsupported features without calling Forgejo', async () => {
    const target = provider(() => {
      throw new Error('must not be called');
    });
    const calls = [
      target.listCheckRuns('abc'),
      target.createCheckRun({ name: 'n', headSha: 'abc' }),
      target.updateCheckRun('1', {}),
      target.listDeployments(),
      target.getDeployment('1'),
    ];
    for (const call of calls) {
      await expect(call).rejects.toMatchObject({
        code: 'UNSUPPORTED',
        provider: 'forgejo',
      });
    }
    expect(target.capabilities).toMatchObject({
      check_runs: 'unsupported',
      deployments: 'unsupported',
      merge_queue: 'unsupported',
      commit_statuses: 'supported',
    });
    expect(target.repository).toBe('o/r');
  });
});
