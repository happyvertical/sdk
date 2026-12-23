import { describe, expect, it, vi } from 'vitest';
import { ForgejoTransport } from './forgejo/transport.js';
import {
  GitHubTransport,
  resolveGitHubGraphqlUrl,
} from './github/transport.js';

const transports = { GitHubTransport, ForgejoTransport };

describe.each(Object.entries(transports))('%s base URL', (_name, Transport) => {
  it('ignores trailing slashes', async () => {
    const fetch = vi.fn(
      async (_input: string | URL | Request) => new Response('{}'),
    );
    await new Transport({
      token: 'token',
      baseUrl: 'https://git.example.com/api/v1//',
      fetch,
    }).request({ method: 'GET', path: '/user' });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'https://git.example.com/api/v1/user',
    );
  });

  it('accepts a long run of slashes quickly', () => {
    const baseUrl = `https://git.example.com${'/'.repeat(100_000)}v1`;
    const started = performance.now();
    new Transport({ token: 'token', baseUrl });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('resolveGitHubGraphqlUrl', () => {
  it.each([
    [undefined, 'https://api.github.com/graphql'],
    ['https://api.github.com//', 'https://api.github.com/graphql'],
    ['https://git.example.com/api/v3/', 'https://git.example.com/api/graphql'],
  ])('maps %s to %s', (baseUrl, expected) => {
    expect(resolveGitHubGraphqlUrl(baseUrl)).toBe(expected);
  });

  it('accepts a long run of slashes quickly', () => {
    const baseUrl = `https://git.example.com${'/'.repeat(100_000)}v1`;
    const started = performance.now();
    expect(resolveGitHubGraphqlUrl(baseUrl)).toBe(`${baseUrl}/graphql`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
