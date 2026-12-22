import { describe, expect, it } from 'vitest';
import { ByteplusModelArkProvider } from './shared/providers/byteplus-modelark';
import { LayaProvider } from './shared/providers/laya';
import { OllamaProvider } from './shared/providers/ollama';
import { OpenAICompatVideoProvider } from './shared/providers/openai-compat-video';
import { SeevioProvider } from './shared/providers/seevio';
import { TypeSafeProvider } from './shared/providers/typesafe';

/** The base URL each provider uses for its requests */
const baseUrls: Record<string, (baseUrl: string) => string | undefined> = {
  byteplus: (baseUrl) =>
    new ByteplusModelArkProvider({ type: 'byteplus-modelark', baseUrl })[
      'baseUrl'
    ],
  laya: (baseUrl) => new LayaProvider({ type: 'laya', baseUrl })['root'],
  ollama: (baseUrl) => new OllamaProvider({ type: 'ollama', baseUrl })['host'],
  openaiCompatVideo: (baseUrl) =>
    new OpenAICompatVideoProvider({ type: 'openai-compat-video', baseUrl })[
      'options'
    ].baseUrl,
  seevio: (baseUrl) =>
    new SeevioProvider({ type: 'seevio', baseUrl })['options'].baseUrl,
  typesafe: (baseUrl) =>
    new TypeSafeProvider({ type: 'typesafe', baseUrl })['options'].baseUrl,
};

describe.each(Object.entries(baseUrls))('%s base URL', (_name, resolve) => {
  it.each([
    ['https://models.example.com', 'https://models.example.com'],
    ['https://models.example.com/', 'https://models.example.com'],
    ['https://models.example.com///', 'https://models.example.com'],
    ['https://models.example.com/a/b//', 'https://models.example.com/a/b'],
  ])('reads %s as %s', (input, expected) => {
    expect(resolve(input)).toBe(expected);
  });

  it('accepts a long run of slashes quickly', () => {
    const input = `https://models.example.com${'/'.repeat(100_000)}x`;
    const started = performance.now();
    expect(resolve(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('seevio result origins', () => {
  it('ignores trailing slashes and rejects paths', () => {
    const resolve = (origin: string) =>
      new SeevioProvider({ type: 'seevio', resultUrlOrigins: [origin] })[
        'options'
      ].resultUrlOrigins;
    expect(resolve('https://cdn.example.com//')).toEqual([
      'https://cdn.example.com',
    ]);
    const started = performance.now();
    expect(() =>
      resolve(`https://cdn.example.com${'/'.repeat(100_000)}x`),
    ).toThrow('HTTPS origins only');
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
