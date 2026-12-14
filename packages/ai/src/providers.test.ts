/**
 * Real-world tests for AI providers
 * Tests actual functionality without complex mocks
 */

import { ValidationError } from '@happyvertical/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIClient } from './shared/client';
import { AnthropicProvider } from './shared/providers/anthropic';
import { BedrockProvider } from './shared/providers/bedrock';
import { BifrostProvider } from './shared/providers/bifrost';
import { ClaudeCliProvider } from './shared/providers/claude-cli';
import { GeminiProvider } from './shared/providers/gemini';
import { HuggingFaceProvider } from './shared/providers/huggingface';
import { LiteLLMProvider } from './shared/providers/litellm';
import { OllamaProvider } from './shared/providers/ollama';
import {
  buildTokenLimitRequestFields,
  OpenAIProvider,
  usesCompletionTokenLimit,
} from './shared/providers/openai';
import { AIError } from './shared/types';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  });
}

function chatCompletionResponse(overrides: Record<string, unknown> = {}) {
  return {
    choices: [
      {
        message: { content: 'ok' },
        finish_reason: 'stop',
      },
    ],
    model: 'gpt-5-mini',
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    },
    ...overrides,
  };
}

async function* asyncChunks(chunks: unknown[]) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

function ndjsonResponse(lines: unknown[]): Response {
  return new Response(lines.map((line) => JSON.stringify(line)).join('\n'), {
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

describe('OpenAI Provider', () => {
  it('should initialize with valid options', () => {
    const provider = new OpenAIProvider({
      apiKey: 'test-key',
      defaultModel: 'gpt-4o',
    });

    expect(provider).toBeInstanceOf(OpenAIProvider);
    expect((provider as any).options.apiKey).toBe('test-key');
    expect((provider as any).options.defaultModel).toBe('gpt-4o');
  });

  it('should have all required interface methods', () => {
    const provider = new OpenAIProvider({ apiKey: 'test-key' });

    expect(typeof provider.chat).toBe('function');
    expect(typeof provider.complete).toBe('function');
    expect(typeof provider.embed).toBe('function');
    expect(typeof provider.stream).toBe('function');
    expect(typeof provider.countTokens).toBe('function');
    expect(typeof provider.getModels).toBe('function');
    expect(typeof provider.getCapabilities).toBe('function');
  });

  it('should return correct capabilities', async () => {
    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: true,
      imageEmbeddings: true,
      imageGeneration: true,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 128000,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
      ],
    });
  });

  describe('usesCompletionTokenLimit', () => {
    it('matches gpt-5 and gpt-6 family models', () => {
      expect(usesCompletionTokenLimit('gpt-5')).toBe(true);
      expect(usesCompletionTokenLimit('gpt-5-mini')).toBe(true);
      expect(usesCompletionTokenLimit('gpt-5-nano')).toBe(true);
      expect(usesCompletionTokenLimit('gpt-5.1-preview')).toBe(true);
      expect(usesCompletionTokenLimit('GPT-5-MINI')).toBe(true);
      expect(usesCompletionTokenLimit('gpt-6-astra')).toBe(true);
      expect(usesCompletionTokenLimit('gpt-6.1-preview')).toBe(true);
    });

    it('matches o1/o3/o4 reasoning families', () => {
      expect(usesCompletionTokenLimit('o1')).toBe(true);
      expect(usesCompletionTokenLimit('o1-mini')).toBe(true);
      expect(usesCompletionTokenLimit('o3')).toBe(true);
      expect(usesCompletionTokenLimit('o3-mini')).toBe(true);
      expect(usesCompletionTokenLimit('o4-mini')).toBe(true);
    });

    it('does not match gpt-4.x, gpt-3.5, or unrelated models', () => {
      expect(usesCompletionTokenLimit('gpt-4.1-mini')).toBe(false);
      expect(usesCompletionTokenLimit('gpt-4o')).toBe(false);
      expect(usesCompletionTokenLimit('gpt-3.5-turbo')).toBe(false);
      expect(usesCompletionTokenLimit('o200k-harmony')).toBe(false);
      expect(usesCompletionTokenLimit(undefined)).toBe(false);
    });

    it('matches vendor-prefixed gateway model ids by their final path segment', () => {
      expect(usesCompletionTokenLimit('openai/gpt-5-mini')).toBe(true);
      expect(usesCompletionTokenLimit('openai/gpt-6-astra')).toBe(true);
      expect(usesCompletionTokenLimit('openai/o3-mini')).toBe(true);
      expect(usesCompletionTokenLimit('openai/gpt-4o-mini')).toBe(false);
      expect(usesCompletionTokenLimit('openai/gpt-4.1-mini')).toBe(false);
    });

    it('treats openai-vendor gateway aliases as reasoning models', () => {
      expect(usesCompletionTokenLimit('openai/terra')).toBe(true);
      expect(usesCompletionTokenLimit('openai/luna')).toBe(true);
      expect(usesCompletionTokenLimit('openai/sol')).toBe(true);
      expect(usesCompletionTokenLimit('OpenAI/Astra')).toBe(true);
      expect(usesCompletionTokenLimit('bifrost/openai/terra')).toBe(true);
    });

    it('keeps legacy families on openai-vendor ids in the legacy shape', () => {
      expect(usesCompletionTokenLimit('openai/gpt-3.5-turbo')).toBe(false);
      expect(usesCompletionTokenLimit('openai/gpt-4-turbo')).toBe(false);
      expect(usesCompletionTokenLimit('openai/chatgpt-4o-latest')).toBe(false);
      expect(
        usesCompletionTokenLimit('openai/ft:gpt-4o-mini:acme::abc123'),
      ).toBe(false);
      expect(usesCompletionTokenLimit('openai/gpt-oss-120b')).toBe(false);
      expect(usesCompletionTokenLimit('openai/gpt-oss-20b')).toBe(false);
      expect(usesCompletionTokenLimit('openai/')).toBe(false);
    });

    it('does not infer reasoning from bare ids or other vendors', () => {
      expect(usesCompletionTokenLimit('terra')).toBe(false);
      expect(usesCompletionTokenLimit('anthropic/claude-sonnet-4-6')).toBe(
        false,
      );
      expect(usesCompletionTokenLimit('gemini/gemini-2.5-flash')).toBe(false);
      expect(usesCompletionTokenLimit('ollama/mistral:latest')).toBe(false);
      expect(usesCompletionTokenLimit('mistral:latest')).toBe(false);
    });
  });

  describe('buildTokenLimitRequestFields', () => {
    it('sends max_completion_tokens and omits temperature for gpt-5 models', () => {
      expect(buildTokenLimitRequestFields('gpt-5-mini', 500, 0.9)).toEqual({
        max_completion_tokens: 500,
      });
    });

    it('sends max_completion_tokens and omits temperature for gpt-6 models', () => {
      expect(buildTokenLimitRequestFields('gpt-6-astra', 500, 0.9)).toEqual({
        max_completion_tokens: 500,
      });
    });

    it('sends max_tokens and temperature unchanged for gpt-4.x models', () => {
      expect(buildTokenLimitRequestFields('gpt-4.1-mini', 500, 0.9)).toEqual({
        max_tokens: 500,
        temperature: 0.9,
      });
    });

    it('omits top_p for reasoning models and keeps it for legacy models', () => {
      expect(
        buildTokenLimitRequestFields('openai/terra', 500, 0.9, 0.8),
      ).toEqual({ max_completion_tokens: 500 });
      expect(
        buildTokenLimitRequestFields('gpt-4.1-mini', 500, 0.9, 0.8),
      ).toEqual({ max_tokens: 500, temperature: 0.9, top_p: 0.8 });
    });

    it('omits undefined fields rather than sending undefined keys', () => {
      expect(
        buildTokenLimitRequestFields('gpt-5-mini', undefined, 0.9),
      ).toEqual({});
      expect(
        buildTokenLimitRequestFields('gpt-4.1-mini', undefined, undefined),
      ).toEqual({});
    });
  });

  it('should send max_completion_tokens and no temperature for a gpt-5-mini chat request', async () => {
    const createChatCompletion = vi
      .fn()
      .mockResolvedValue(chatCompletionResponse());

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createChatCompletion } },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      model: 'gpt-5-mini',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('should send max_completion_tokens and no temperature for a gpt-6-astra chat request', async () => {
    const createChatCompletion = vi
      .fn()
      .mockResolvedValue(chatCompletionResponse({ model: 'gpt-6-astra' }));

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createChatCompletion } },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      model: 'gpt-6-astra',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('should send the reasoning shape for a Bifrost openai/terra alias chat request', async () => {
    const createChatCompletion = vi
      .fn()
      .mockResolvedValue(chatCompletionResponse({ model: 'gpt-6.1-terra' }));

    const provider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'test',
      baseUrl: 'https://bifrost.example.com/v1',
      defaultModel: 'openai/terra',
    });
    (provider as any).client = {
      chat: { completions: { create: createChatCompletion } },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      maxTokens: 500,
      temperature: 0.9,
      topP: 0.8,
      responseFormat: { type: 'json_object' },
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.model).toBe('openai/terra');
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('should drop top_p when streaming an openai/terra alias request', async () => {
    const createStream = vi
      .fn()
      .mockResolvedValue(
        asyncChunks([{ choices: [{ delta: { content: 'hi' } }] }]),
      );

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createStream } },
    };

    for await (const _chunk of provider.stream(
      [{ role: 'user', content: 'Hello' }],
      { model: 'openai/terra', maxTokens: 500, temperature: 0.9, topP: 0.8 },
    )) {
      // drain
    }

    const body = createStream.mock.calls[0][0];
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
  });

  it('should keep max_tokens and temperature unchanged for a gpt-4.1-mini chat request', async () => {
    const createChatCompletion = vi
      .fn()
      .mockResolvedValue(chatCompletionResponse({ model: 'gpt-4.1-mini' }));

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createChatCompletion } },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      model: 'gpt-4.1-mini',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.max_tokens).toBe(500);
    expect(body.temperature).toBe(0.9);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('should send max_completion_tokens and no temperature when streaming a gpt-5-mini request', async () => {
    const createStream = vi
      .fn()
      .mockResolvedValue(
        asyncChunks([
          { choices: [{ delta: { content: 'hi' } }] },
          { choices: [{ delta: { content: ' there' } }] },
        ]),
      );

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createStream } },
    };

    const chunks: string[] = [];
    for await (const chunk of provider.stream(
      [{ role: 'user', content: 'Hello' }],
      { model: 'gpt-5-mini', maxTokens: 500, temperature: 0.9 },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.join('')).toBe('hi there');
    const body = createStream.mock.calls[0][0];
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('should keep max_tokens and temperature unchanged when streaming a gpt-4.1-mini request', async () => {
    const createStream = vi
      .fn()
      .mockResolvedValue(
        asyncChunks([{ choices: [{ delta: { content: 'hi' } }] }]),
      );

    const provider = new OpenAIProvider({ apiKey: 'test-key' });
    (provider as any).client = {
      chat: { completions: { create: createStream } },
    };

    for await (const _chunk of provider.stream(
      [{ role: 'user', content: 'Hello' }],
      { model: 'gpt-4.1-mini', maxTokens: 500, temperature: 0.9 },
    )) {
      // drain
    }

    const body = createStream.mock.calls[0][0];
    expect(body.max_tokens).toBe(500);
    expect(body.temperature).toBe(0.9);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

describe('OpenAIClient (legacy)', () => {
  it('should send max_completion_tokens and no temperature for a gpt-5-mini textCompletion', async () => {
    const createChatCompletion = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'ok' } }],
    });

    const client = await OpenAIClient.create({ apiKey: 'test-key' });
    (client as any).openai = {
      chat: { completions: { create: createChatCompletion } },
    };

    await client.textCompletion('Hello', {
      model: 'gpt-5-mini',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });

  it('should keep max_tokens and temperature unchanged for a gpt-4o textCompletion', async () => {
    const createChatCompletion = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'ok' } }],
    });

    const client = await OpenAIClient.create({ apiKey: 'test-key' });
    (client as any).openai = {
      chat: { completions: { create: createChatCompletion } },
    };

    await client.textCompletion('Hello', {
      model: 'gpt-4o',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.max_tokens).toBe(500);
    expect(body.temperature).toBe(0.9);
    expect(body).not.toHaveProperty('max_completion_tokens');
  });
});

describe('LiteLLM Provider', () => {
  it('should initialize with valid options', () => {
    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
      defaultModel: 'claude-3-5-sonnet',
    });

    expect(provider).toBeInstanceOf(LiteLLMProvider);
    expect((provider as any).options.baseUrl).toBe(
      'https://llm.example.com/v1',
    );
    expect((provider as any).options.defaultModel).toBe('claude-3-5-sonnet');
  });

  it('should require a baseUrl', () => {
    expect(
      () =>
        new LiteLLMProvider({
          type: 'litellm',
          apiKey: 'test-key',
        }),
    ).toThrow(ValidationError);
  });

  it('should return LiteLLM-specific capabilities', async () => {
    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
    });

    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: false,
      imageEmbeddings: true,
      imageGeneration: true,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 128000,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
      ],
    });
  });

  it('should not filter non-OpenAI chat models from getModels()', async () => {
    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
    });

    (provider as any).client = {
      models: {
        list: vi.fn().mockResolvedValue({
          data: [
            { id: 'claude-3-5-sonnet' },
            { id: 'gemini-2.5-flash' },
            { id: 'text-embedding-3-small' },
          ],
        }),
      },
    };

    const models = await provider.getModels();

    expect(models.map((model) => model.id)).toEqual([
      'claude-3-5-sonnet',
      'gemini-2.5-flash',
      'text-embedding-3-small',
    ]);
  });

  it('should auto-resolve a chat model from the gateway when no defaultModel is configured', async () => {
    const createChatCompletion = vi.fn().mockResolvedValue({
      choices: [
        {
          message: { content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      model: 'claude-3-5-sonnet',
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    });

    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
    });

    (provider as any).client = {
      models: {
        list: vi.fn().mockResolvedValue({
          data: [{ id: 'claude-3-5-sonnet' }, { id: 'text-embedding-3-small' }],
        }),
      },
      chat: {
        completions: {
          create: createChatCompletion,
        },
      },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }]);

    expect(createChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-3-5-sonnet',
        max_tokens: 4096,
      }),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeout: 120_000,
      }),
    );
    expect(createChatCompletion.mock.calls[0][0]).not.toHaveProperty(
      'reasoning',
    );
  });

  it('should reject an unsupported LiteLLM reasoning cap before transport', async () => {
    const createChatCompletion = vi.fn().mockResolvedValue({
      choices: [
        {
          message: { content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      model: 'gpt-5-mini',
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
    });

    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
      defaultModel: 'gpt-5-mini',
    });

    (provider as any).client = {
      chat: {
        completions: {
          create: createChatCompletion,
        },
      },
    };

    await expect(
      provider.chat([{ role: 'user', content: 'Hello' }], {
        model: 'gpt-5-mini',
        maxTokens: 500,
        temperature: 0.9,
        reasoning: { maxTokens: 200, effort: 'high' },
      }),
    ).rejects.toThrow('LiteLLM Chat Completions does not support');
    expect(createChatCompletion).not.toHaveBeenCalled();
  });

  it('should auto-resolve an embedding model from the gateway when none is provided', async () => {
    const createEmbedding = vi.fn().mockResolvedValue({
      data: [{ embedding: [0.1, 0.2, 0.3] }],
      model: 'text-embedding-3-small',
      usage: {
        prompt_tokens: 5,
        total_tokens: 5,
      },
    });

    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
    });

    (provider as any).client = {
      models: {
        list: vi.fn().mockResolvedValue({
          data: [{ id: 'claude-3-5-sonnet' }, { id: 'text-embedding-3-small' }],
        }),
      },
      embeddings: {
        create: createEmbedding,
      },
    };

    await provider.embed('Hello');

    expect(createEmbedding).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'text-embedding-3-small' }),
    );
  });

  it('should emit usage events tagged as litellm', async () => {
    const onUsage = vi.fn();
    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
      defaultModel: 'claude-3-5-sonnet',
      onUsage,
    });

    (provider as any).client = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [
              {
                message: { content: 'ok' },
                finish_reason: 'stop',
              },
            ],
            model: 'claude-3-5-sonnet',
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          }),
        },
      },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }]);

    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage.mock.calls[0][0].provider).toBe('litellm');
    expect(onUsage.mock.calls[0][0].model).toBe('claude-3-5-sonnet');
  });

  it('should auto-resolve an image generation model from the gateway', async () => {
    const generateImage = vi.fn().mockResolvedValue({
      data: [
        {
          b64_json: Buffer.from('image-bytes').toString('base64'),
        },
      ],
    });

    const provider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-key',
      baseUrl: 'https://llm.example.com/v1',
    });

    (provider as any).client = {
      models: {
        list: vi.fn().mockResolvedValue({
          data: [{ id: 'claude-3-5-sonnet' }, { id: 'gpt-image-1' }],
        }),
      },
      images: {
        generate: generateImage,
      },
    };

    await provider.generateImage('A lighthouse on a cliff');

    expect(generateImage).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-image-1' }),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        timeout: 120_000,
      }),
    );
  });

  it('should create projects and virtual keys through the LiteLLM admin API', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body || '{}'));

        expect(headers.get('Authorization')).toBe('Bearer admin-key');

        if (url === 'https://llm.example.com/team/new') {
          expect(body).toEqual({
            team_id: 'tenant-a-project-one',
            team_alias: 'Project One',
            models: ['gpt-4o'],
            max_budget: 100,
            budget_duration: '30d',
            tpm_limit: 10000,
            rpm_limit: 100,
            metadata: {
              tenant_id: 'tenant-a',
              environment: 'test',
            },
          });

          return jsonResponse({
            team_id: 'tenant-a-project-one',
            team_alias: 'Project One',
          });
        }

        if (url === 'https://llm.example.com/key/generate') {
          expect(body).toEqual({
            key_alias: 'Project One Production',
            team_id: 'tenant-a-project-one',
            models: ['gpt-4o'],
            duration: '30d',
            max_budget: 25,
            tpm_limit: 1000,
            rpm_limit: 20,
            metadata: {
              tenant_id: 'tenant-a',
              description: 'Production tenant key',
            },
          });

          return jsonResponse({
            key: 'sk-litellm-generated',
            key_alias: 'Project One Production',
            key_name: 'sk-...rated',
            token_id: 'token-123',
            team_id: 'tenant-a-project-one',
            expires: '2026-05-25T00:00:00Z',
          });
        }

        throw new Error(`Unexpected fetch call: ${url}`);
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new LiteLLMProvider({
        type: 'litellm',
        apiKey: 'runtime-key',
        adminApiKey: 'admin-key',
        baseUrl: 'https://llm.example.com/v1',
      });

      const project = await provider.admin.createProject({
        name: 'Project One',
        tenantId: 'tenant-a',
        models: ['gpt-4o'],
        budget: { maxLimit: 100, resetDuration: '30d' },
        rateLimit: { tokenMaxLimit: 10000, requestMaxLimit: 100 },
        metadata: { environment: 'test' },
      });

      const key = await provider.admin.createVirtualKey({
        name: 'Project One Production',
        description: 'Production tenant key',
        tenantId: 'tenant-a',
        projectId: project.id,
        models: ['gpt-4o'],
        duration: '30d',
        budget: { maxLimit: 25 },
        rateLimit: { tpmLimit: 1000, rpmLimit: 20 },
      });

      expect(project).toEqual(
        expect.objectContaining({
          id: 'tenant-a-project-one',
          name: 'Project One',
          tenantId: 'tenant-a',
          provider: 'litellm',
        }),
      );
      expect(key).toEqual(
        expect.objectContaining({
          id: 'token-123',
          key: 'sk-litellm-generated',
          projectId: 'tenant-a-project-one',
          tenantId: 'tenant-a',
          provider: 'litellm',
        }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('Bifrost Provider', () => {
  it('should initialize with valid options', () => {
    const provider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'runtime-key',
      adminApiKey: 'admin-key',
      baseUrl: 'http://localhost:8080/openai',
      defaultModel: 'openai/gpt-4o-mini',
    });

    expect(provider).toBeInstanceOf(BifrostProvider);
    expect((provider as any).options.baseUrl).toBe(
      'http://localhost:8080/openai',
    );
    expect((provider as any).options.defaultModel).toBe('openai/gpt-4o-mini');
    expect(provider.admin).toBeDefined();
  });

  it('should normalize a bare Bifrost gateway root to the OpenAI-compatible endpoint', () => {
    const provider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'runtime-key',
      baseUrl: 'http://localhost:8080/',
    });

    expect((provider as any).options.baseUrl).toBe(
      'http://localhost:8080/openai',
    );
    expect((provider as any).options.headers).toEqual({
      'x-bf-vk': 'runtime-key',
      'x-api-key': 'runtime-key',
    });
  });

  it('should require a baseUrl', () => {
    expect(
      () =>
        new BifrostProvider({
          type: 'bifrost',
          apiKey: 'test-key',
        }),
    ).toThrow(ValidationError);
  });

  it('should return Bifrost-specific capabilities', async () => {
    const provider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'test-key',
      baseUrl: 'http://localhost:8080/openai',
    });

    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: false,
      imageEmbeddings: true,
      imageGeneration: true,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 128000,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
      ],
    });
  });

  it('should create projects and virtual keys through the Bifrost governance API', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body || '{}'));

        expect(headers.get('Authorization')).toBe('Basic YWRtaW46c2VjcmV0');

        if (url === 'http://bifrost.local/api/governance/teams') {
          expect(body).toEqual({
            name: 'Project One',
            customer_id: 'tenant-a',
            budget: {
              max_limit: 100,
              reset_duration: '1M',
            },
          });

          return jsonResponse({
            id: 'team-project-one',
            name: 'Project One',
            customer_id: 'tenant-a',
            budget_id: 'budget-team-project-one',
          });
        }

        if (url === 'http://bifrost.local/api/governance/virtual-keys') {
          expect(body).toEqual({
            name: 'Project One Production',
            description: 'Production tenant key',
            provider_configs: [
              {
                provider: 'openai',
                weight: 1,
                allowed_models: ['gpt-4o-mini'],
              },
            ],
            team_id: 'team-project-one',
            budget: {
              max_limit: 25,
              reset_duration: '1M',
            },
            rate_limit: {
              token_max_limit: 1000,
              token_reset_duration: '1h',
              request_max_limit: 20,
              request_reset_duration: '1m',
            },
            key_ids: ['*'],
            is_active: true,
          });

          return jsonResponse({
            virtual_key: {
              id: 'vk-project-one',
              name: 'Project One Production',
              value: 'sk-bf-generated',
              team_id: 'team-project-one',
            },
          });
        }

        throw new Error(`Unexpected fetch call: ${url}`);
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new BifrostProvider({
        type: 'bifrost',
        apiKey: 'runtime-key',
        adminUser: 'admin',
        adminPassword: 'secret',
        baseUrl: 'http://bifrost.local/openai',
      });

      const project = await provider.admin.createProject({
        name: 'Project One',
        tenantId: 'tenant-a',
        budget: { maxLimit: 100, resetDuration: '1M' },
      });

      const key = await provider.admin.createVirtualKey({
        name: 'Project One Production',
        description: 'Production tenant key',
        projectId: project.id,
        providerConfigs: [
          {
            provider: 'openai',
            weight: 1,
            allowedModels: ['gpt-4o-mini'],
          },
        ],
        budget: { maxLimit: 25, resetDuration: '1M' },
        rateLimit: {
          tokenMaxLimit: 1000,
          tokenResetDuration: '1h',
          requestMaxLimit: 20,
          requestResetDuration: '1m',
        },
        keyIds: ['*'],
      });

      expect(project).toEqual(
        expect.objectContaining({
          id: 'team-project-one',
          name: 'Project One',
          tenantId: 'tenant-a',
          budgetId: 'budget-team-project-one',
          provider: 'bifrost',
        }),
      );
      expect(key).toEqual(
        expect.objectContaining({
          id: 'vk-project-one',
          key: 'sk-bf-generated',
          projectId: 'team-project-one',
          provider: 'bifrost',
        }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should derive the gateway admin root from a baseUrl with stacked inference suffixes', async () => {
    const { deriveGatewayAdminBaseUrl } = await import(
      './shared/providers/gateway-admin'
    );

    expect(
      deriveGatewayAdminBaseUrl('https://gateway.example.com/openai'),
    ).toBe('https://gateway.example.com');
    expect(
      deriveGatewayAdminBaseUrl('https://gateway.example.com/openai/v1'),
    ).toBe('https://gateway.example.com');
    expect(deriveGatewayAdminBaseUrl('https://gateway.example.com/v1')).toBe(
      'https://gateway.example.com',
    );
    expect(
      deriveGatewayAdminBaseUrl('https://gateway.example.com/pydanticai/v1'),
    ).toBe('https://gateway.example.com');
  });

  it('should send max_completion_tokens and no temperature for a vendor-prefixed gpt-5 model routed through Bifrost', async () => {
    const createChatCompletion = vi
      .fn()
      .mockResolvedValue(
        chatCompletionResponse({ model: 'openai/gpt-5-mini' }),
      );

    const provider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'runtime-key',
      baseUrl: 'http://localhost:8080/openai',
    });

    (provider as any).client = {
      chat: { completions: { create: createChatCompletion } },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      model: 'openai/gpt-5-mini',
      maxTokens: 500,
      temperature: 0.9,
    });

    const body = createChatCompletion.mock.calls[0][0];
    expect(body.model).toBe('openai/gpt-5-mini');
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
  });
});

describe.each([
  {
    name: 'Bifrost',
    create: (defaultModel?: string) =>
      new BifrostProvider({
        type: 'bifrost',
        apiKey: 'runtime-key',
        baseUrl: 'http://localhost:8080/openai',
        defaultModel,
      }),
  },
  {
    name: 'LiteLLM',
    create: (defaultModel?: string) =>
      new LiteLLMProvider({
        type: 'litellm',
        apiKey: 'test-key',
        baseUrl: 'https://llm.example.com/v1',
        defaultModel,
      }),
  },
])('$name gateway audio model listing', ({ create }) => {
  // Audio models are listed first so a naive "first model" pick would select
  // them; resolution must skip them for every non-audio capability.
  const gatewayModelIds = [
    'openai/gpt-4o-transcribe',
    'openai/gpt-4o-mini-tts',
    'openai/whisper-1',
    'openai/tts-1-hd',
    'elevenlabs/speech-to-text-v1',
    'openai/text-moderation-latest',
    'cohere/rerank-v3.5',
    'openai/gpt-4o-mini',
    'openai/text-embedding-3-small',
    'openai/gpt-image-1',
  ];

  function withModels(
    provider: BifrostProvider | LiteLLMProvider,
    ids: string[],
  ): ReturnType<typeof vi.fn> {
    const list = vi.fn().mockResolvedValue({ data: ids.map((id) => ({ id })) });
    (provider as any).client = { models: { list } };
    return list;
  }

  it('lists transcription and speech models with distinct capabilities and still filters moderation and rerank', async () => {
    const provider = create();
    withModels(provider, gatewayModelIds);

    const models = await provider.getModels();
    const byId = new Map(models.map((model) => [model.id, model]));

    expect(models.map((model) => model.id)).toEqual([
      'openai/gpt-4o-transcribe',
      'openai/gpt-4o-mini-tts',
      'openai/whisper-1',
      'openai/tts-1-hd',
      'elevenlabs/speech-to-text-v1',
      'openai/gpt-4o-mini',
      'openai/text-embedding-3-small',
      'openai/gpt-image-1',
    ]);

    for (const id of [
      'openai/gpt-4o-transcribe',
      'openai/whisper-1',
      'elevenlabs/speech-to-text-v1',
    ]) {
      expect(byId.get(id)).toMatchObject({
        capabilities: ['transcription'],
        supportsFunctions: false,
        supportsVision: false,
      });
    }

    for (const id of ['openai/gpt-4o-mini-tts', 'openai/tts-1-hd']) {
      expect(byId.get(id)).toMatchObject({
        capabilities: ['speech'],
        supportsFunctions: false,
        supportsVision: false,
      });
    }

    expect(byId.get('openai/gpt-4o-mini')?.capabilities).toEqual([
      'text',
      'chat',
      'functions',
      'vision',
    ]);
  });

  it.each([
    ['chat', 'openai/gpt-4o-mini'],
    ['vision', 'openai/gpt-4o-mini'],
    ['embeddings', 'openai/text-embedding-3-small'],
    ['image_generation', 'openai/gpt-image-1'],
  ])('never resolves %s to a transcription or speech model', async (capability, expected) => {
    const provider = create();
    withModels(provider, gatewayModelIds);

    await expect((provider as any).resolveModel(capability)).resolves.toBe(
      expected,
    );
  });

  it.each([
    'chat',
    'vision',
    'embeddings',
    'image_generation',
  ])('fails %s resolution when the gateway only lists audio models', async (capability) => {
    const provider = create();
    withModels(provider, [
      'openai/gpt-4o-transcribe',
      'openai/gpt-4o-mini-tts',
      'openai/whisper-1',
      'openai/tts-1',
    ]);

    await expect((provider as any).resolveModel(capability)).rejects.toThrow(
      ValidationError,
    );
  });

  it('matches audio markers as delimited model-ID tokens, not substrings', async () => {
    const provider = create();
    withModels(provider, [
      'huggingface/mattshumer/Reflection-Llama-3.1-70B',
      'freespeech-labs/llama-3-8b',
      'tts-1',
      'gpt-4o-mini-tts',
      'whisper-1',
      'gpt-4o-transcribe',
      'openai/whisper-large-v3',
      'voxtral-mini-4b-realtime',
      'mistral/voxtral-mini-latest',
    ]);

    const capabilities = Object.fromEntries(
      (await provider.getModels()).map((model) => [
        model.id,
        model.capabilities,
      ]),
    );

    expect(capabilities).toMatchObject({
      'huggingface/mattshumer/Reflection-Llama-3.1-70B': expect.arrayContaining(
        ['chat'],
      ),
      'freespeech-labs/llama-3-8b': expect.arrayContaining(['chat']),
      'tts-1': ['speech'],
      'gpt-4o-mini-tts': ['speech'],
      'whisper-1': ['transcription'],
      'gpt-4o-transcribe': ['transcription'],
      'openai/whisper-large-v3': ['transcription'],
      'voxtral-mini-4b-realtime': ['transcription'],
      'mistral/voxtral-mini-latest': expect.arrayContaining(['chat']),
    });
    await expect((provider as any).resolveModel('chat')).resolves.toBe(
      'huggingface/mattshumer/Reflection-Llama-3.1-70B',
    );
  });

  it('routes default chat to a chat model when audio models are listed first', async () => {
    const provider = create();
    const createCompletion = vi
      .fn()
      .mockResolvedValue(
        chatCompletionResponse({ model: 'openai/gpt-4o-mini' }),
      );
    withModels(provider, gatewayModelIds);
    (provider as any).client.chat = {
      completions: { create: createCompletion },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }]);

    expect(createCompletion.mock.calls[0][0].model).toBe('openai/gpt-4o-mini');
  });
});

describe('Ollama Provider', () => {
  it('should initialize with sensible defaults', () => {
    const provider = new OllamaProvider({
      type: 'ollama',
    });

    expect(provider).toBeInstanceOf(OllamaProvider);
    expect((provider as any).options.baseUrl).toBe('http://localhost:11434');
  });

  it('should normalize bare host:port values to http URLs', () => {
    const provider = new OllamaProvider({
      type: 'ollama',
      baseUrl: 'warthog:11434',
    });

    expect((provider as any).options.baseUrl).toBe('http://warthog:11434');
  });

  it('should return Ollama capabilities', async () => {
    const provider = new OllamaProvider({
      type: 'ollama',
    });

    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: false,
      imageEmbeddings: true,
      imageGeneration: true,
      jsonSchema: true,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 131072,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
      ],
    });
  });

  it('should discover models from /api/tags and /api/show', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);

        if (url === 'http://localhost:11434/api/tags') {
          return jsonResponse({
            models: [
              { name: 'gemma3' },
              { name: 'mxbai-embed-large' },
              { name: 'x/z-image-turbo' },
            ],
          });
        }

        if (url === 'http://localhost:11434/api/show') {
          const body = JSON.parse(String(init?.body || '{}'));

          if (body.model === 'gemma3') {
            return jsonResponse({
              capabilities: ['completion', 'vision'],
              details: { family: 'gemma3', parameter_size: '4.3B' },
              model_info: { 'gemma3.context_length': 131072 },
            });
          }

          if (body.model === 'mxbai-embed-large') {
            return jsonResponse({
              capabilities: ['embedding'],
              details: { family: 'bert', parameter_size: '670M' },
              model_info: { 'bert.context_length': 8192 },
            });
          }

          if (body.model === 'x/z-image-turbo') {
            return jsonResponse({
              capabilities: [],
              details: { family: 'flux', parameter_size: '12B' },
            });
          }
        }

        throw new Error(`Unexpected fetch call: ${url}`);
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
        baseUrl: 'http://localhost:11434/api',
      });

      const models = await provider.getModels();

      expect(models).toEqual([
        expect.objectContaining({
          id: 'gemma3',
          contextLength: 131072,
          capabilities: expect.arrayContaining(['chat', 'vision']),
          supportsVision: true,
        }),
        expect.objectContaining({
          id: 'mxbai-embed-large',
          contextLength: 8192,
          capabilities: ['embeddings'],
          supportsFunctions: false,
          supportsVision: false,
        }),
        expect.objectContaining({
          id: 'x/z-image-turbo',
          capabilities: ['image_generation'],
        }),
      ]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should map native chat requests with multimodal content and tools', async () => {
    const originalFetch = global.fetch;
    const onUsage = vi.fn();
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).toBe('http://localhost:11434/api/chat');

        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.keep_alive).toBe('5m');
        expect(body.format).toBe('json');
        expect(body.messages).toEqual([
          {
            role: 'user',
            content: 'What is in this image?',
            images: [Buffer.from('hello-image').toString('base64')],
          },
        ]);
        expect(body.tools).toEqual([
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather',
              parameters: { type: 'object' },
            },
          },
        ]);

        return jsonResponse({
          model: 'gemma3',
          message: {
            content: '{"ok":true}',
            tool_calls: [
              {
                type: 'function',
                function: {
                  name: 'get_weather',
                  arguments: { city: 'Tokyo' },
                },
              },
            ],
          },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 12,
          eval_count: 6,
        });
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
        keepAlive: '5m',
        onUsage,
      });

      const response = await provider.chat(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this image?' },
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${Buffer.from('hello-image').toString('base64')}`,
                },
              },
            ],
          },
        ],
        {
          model: 'gemma3',
          responseFormat: { type: 'json_object' },
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Get weather',
                parameters: { type: 'object' },
              },
            },
          ],
          toolChoice: 'auto',
        },
      );

      expect(response.content).toBe('{"ok":true}');
      expect(response.finishReason).toBe('tool_calls');
      expect(response.toolCalls?.[0]?.function.name).toBe('get_weather');
      expect(response.toolCalls?.[0]?.function.arguments).toBe(
        JSON.stringify({ city: 'Tokyo' }),
      );
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage.mock.calls[0][0].provider).toBe('ollama');
      expect(onUsage.mock.calls[0][0].usage.totalTokens).toBe(18);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should disable thinking for describeImage so short vision replies stay visible', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).toBe('http://localhost:11434/api/chat');

        const body = JSON.parse(String(init?.body || '{}'));
        expect(body.model).toBe('gemma4');
        expect(body.think).toBe(false);
        expect(body.options).toEqual({ num_predict: 32 });
        expect(body.messages).toEqual([
          {
            role: 'user',
            content: 'Reply with one word.',
            images: [Buffer.from('red-square').toString('base64')],
          },
        ]);

        return jsonResponse({
          model: 'gemma4',
          message: { content: 'red' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 20,
          eval_count: 1,
        });
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
      });

      const description = await provider.describeImage(
        Buffer.from('red-square'),
        'Reply with one word.',
        {
          model: 'gemma4',
          maxTokens: 32,
        },
      );

      expect(description).toBe('red');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should stream ndjson chat responses', async () => {
    const originalFetch = global.fetch;
    const onUsage = vi.fn();
    const onProgress = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('http://localhost:11434/api/chat');
      return ndjsonResponse([
        {
          model: 'qwen3',
          message: { content: 'Hello' },
          done: false,
        },
        {
          model: 'qwen3',
          message: { content: ' world' },
          done: false,
        },
        {
          model: 'qwen3',
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 4,
          eval_count: 2,
        },
      ]);
    });

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
        onUsage,
      });

      const chunks: string[] = [];
      for await (const chunk of provider.stream(
        [{ role: 'user', content: 'Say hello' }],
        {
          model: 'qwen3',
          onProgress,
        },
      )) {
        chunks.push(chunk);
      }

      expect(chunks.join('')).toBe('Hello world');
      expect(onProgress).toHaveBeenCalledTimes(2);
      expect(onUsage).toHaveBeenCalledTimes(1);
      expect(onUsage.mock.calls[0][0].provider).toBe('ollama');
      expect(onUsage.mock.calls[0][0].usage.totalTokens).toBe(6);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should use the OpenAI-compatible image generation endpoint when requested', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).toBe('http://localhost:11434/v1/images/generations');

        const body = JSON.parse(String(init?.body || '{}'));
        expect(body).toEqual({
          model: 'x/z-image-turbo',
          prompt: 'A lighthouse on a cliff',
          n: 1,
          size: '1024x1024',
          response_format: 'b64_json',
        });

        return jsonResponse({
          data: [
            {
              b64_json: Buffer.from('image-bytes').toString('base64'),
            },
          ],
        });
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
      });

      const result = await provider.generateImage('A lighthouse on a cliff', {
        model: 'x/z-image-turbo',
      });

      expect(result.images).toHaveLength(1);
      expect(Buffer.isBuffer(result.images[0]?.data)).toBe(true);
      expect((result.images[0]!.data as Buffer).toString()).toBe('image-bytes');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('should prefer stable local chat models over hf.co variants when auto-selecting', async () => {
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);

        if (url === 'http://localhost:11434/api/tags') {
          return jsonResponse({
            models: [
              {
                name: 'hf.co/DavidAU/OpenAi-GPT-oss-20b-abliterated-uncensored-NEO-Imatrix-gguf:Q5_1',
              },
              { name: 'llama3.2:latest' },
            ],
          });
        }

        if (url === 'http://localhost:11434/api/show') {
          const body = JSON.parse(String(init?.body || '{}'));

          if (
            body.model ===
            'hf.co/DavidAU/OpenAi-GPT-oss-20b-abliterated-uncensored-NEO-Imatrix-gguf:Q5_1'
          ) {
            return jsonResponse({
              capabilities: ['completion', 'thinking'],
              details: { family: 'gpt-oss' },
            });
          }

          if (body.model === 'llama3.2:latest') {
            return jsonResponse({
              capabilities: ['completion', 'tools'],
              details: { family: 'llama' },
            });
          }
        }

        if (url === 'http://localhost:11434/api/chat') {
          const body = JSON.parse(String(init?.body || '{}'));
          expect(body.model).toBe('llama3.2:latest');
          return jsonResponse({
            model: 'llama3.2:latest',
            message: { content: 'Hello from Ollama' },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 10,
            eval_count: 4,
          });
        }

        throw new Error(`Unexpected fetch call: ${url}`);
      },
    );

    global.fetch = fetchMock as any;

    try {
      const provider = new OllamaProvider({
        type: 'ollama',
      });

      const response = await provider.chat([
        { role: 'user', content: 'Reply with exactly: Hello from Ollama' },
      ]);

      expect(response.content).toBe('Hello from Ollama');
      expect(response.model).toBe('llama3.2:latest');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('Gemini Provider', () => {
  it('should return correct capabilities', async () => {
    const provider = new GeminiProvider({
      type: 'gemini',
      apiKey: 'test-key',
    });

    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: false,
      imageEmbeddings: true,
      imageGeneration: true,
      videoGeneration: true,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 2000000,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
        'video_generation',
      ],
    });
  });

  it('should send generateContent config using the current SDK shape', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: '{"ok":true}',
      candidates: [{ content: { parts: [] } }],
      usageMetadata: {
        promptTokenCount: 5,
        candidatesTokenCount: 2,
        totalTokenCount: 7,
      },
    });

    const provider = new GeminiProvider({
      type: 'gemini',
      apiKey: 'test-key',
    });

    (provider as any).client = {
      models: {
        generateContent,
      },
    };

    await provider.chat([{ role: 'user', content: 'Hello' }], {
      maxTokens: 128,
      responseFormat: { type: 'json_object' },
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get weather',
            parameters: { type: 'object' },
          },
        },
      ],
      toolChoice: 'auto',
    });

    expect(generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-2.5-flash',
        config: expect.objectContaining({
          maxOutputTokens: 128,
          responseMimeType: 'application/json',
          tools: [expect.any(Object)],
          toolConfig: expect.any(Object),
        }),
      }),
    );
  });

  it('should stream chunks with the Gemini streaming API', async () => {
    async function* streamChunks() {
      yield { text: 'Hello', usageMetadata: { totalTokenCount: 3 } };
      yield { text: ' world' };
    }

    const onProgress = vi.fn();
    const provider = new GeminiProvider({
      type: 'gemini',
      apiKey: 'test-key',
    });

    (provider as any).client = {
      models: {
        generateContentStream: vi.fn().mockResolvedValue(streamChunks()),
      },
    };

    const chunks: string[] = [];
    for await (const chunk of provider.stream(
      [{ role: 'user', content: 'Say hello' }],
      { onProgress },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.join('')).toBe('Hello world');
    expect(onProgress).toHaveBeenCalledTimes(2);
  });

  it('should use the SDK token counting endpoint when available', async () => {
    const countTokens = vi.fn().mockResolvedValue({ totalTokens: 42 });
    const provider = new GeminiProvider({
      type: 'gemini',
      apiKey: 'test-key',
    });

    (provider as any).client = {
      models: {
        countTokens,
      },
    };

    await expect(provider.countTokens('Hello world')).resolves.toBe(42);
    expect(countTokens).toHaveBeenCalledWith({
      model: 'gemini-2.5-flash',
      contents: 'Hello world',
    });
  });
});

describe('Bedrock Provider', () => {
  it('should return correct capabilities', async () => {
    const provider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });

    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: true,
      streaming: true,
      functions: true,
      vision: true,
      fineTuning: true,
      imageEmbeddings: true,
      imageGeneration: true,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 200000,
      supportedOperations: [
        'chat',
        'completion',
        'embedding',
        'streaming',
        'functions',
        'vision',
        'image_embedding',
        'image_generation',
      ],
    });
  });

  it('should use Converse for chat requests and map tool use', async () => {
    const converse = vi.fn().mockResolvedValue({
      output: {
        message: {
          content: [
            { text: 'Working on it.' },
            {
              toolUse: {
                toolUseId: 'tool-1',
                name: 'get_weather',
                input: { location: 'Tokyo' },
              },
            },
          ],
        },
      },
      stopReason: 'tool_use',
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
      },
    });

    const provider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });

    (provider as any).client = {
      converse,
    };

    const response = await provider.chat(
      [{ role: 'user', content: 'What is the weather in Tokyo?' }],
      {
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather',
              parameters: { type: 'object' },
            },
          },
        ],
        toolChoice: 'auto',
      },
    );

    expect(converse).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
        inferenceConfig: expect.objectContaining({ maxTokens: 4096 }),
        toolConfig: expect.objectContaining({
          tools: [expect.any(Object)],
          toolChoice: { auto: {} },
        }),
      }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
    expect(converse.mock.calls[0][0]).not.toHaveProperty(
      'additionalModelRequestFields',
    );
    expect(response.finishReason).toBe('tool_calls');
    expect(response.toolCalls?.[0]).toEqual({
      id: 'tool-1',
      type: 'function',
      function: {
        name: 'get_weather',
        arguments: JSON.stringify({ location: 'Tokyo' }),
      },
    });
  });

  it('should stream chunks with ConverseStream', async () => {
    async function* streamEvents() {
      yield { contentBlockDelta: { delta: { text: 'Hello' } } };
      yield { contentBlockDelta: { delta: { text: ' world' } } };
      yield {
        metadata: {
          usage: {
            inputTokens: 2,
            outputTokens: 2,
            totalTokens: 4,
          },
        },
      };
    }

    const onProgress = vi.fn();
    const provider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });

    (provider as any).client = {
      converseStream: vi.fn().mockResolvedValue({ stream: streamEvents() }),
    };

    const chunks: string[] = [];
    for await (const chunk of provider.stream(
      [{ role: 'user', content: 'Say hello' }],
      { onProgress },
    )) {
      chunks.push(chunk);
    }

    expect(chunks.join('')).toBe('Hello world');
    expect(onProgress).toHaveBeenCalledTimes(2);
  });

  it('should use Titan embeddings for text embeddings', async () => {
    const invokeModel = vi.fn().mockResolvedValue({
      body: Buffer.from(
        JSON.stringify({
          embedding: [0.1, 0.2, 0.3],
          inputTextTokenCount: 6,
        }),
      ),
    });

    const provider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });

    (provider as any).client = {
      invokeModel,
    };

    const response = await provider.embed('Hello world');

    expect(invokeModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'amazon.titan-embed-text-v2:0',
      }),
    );
    expect(response.embeddings).toEqual([[0.1, 0.2, 0.3]]);
    expect(response.usage?.totalTokens).toBe(6);
  });

  it('should generate images with Titan image generation', async () => {
    const invokeModel = vi.fn().mockResolvedValue({
      body: Buffer.from(
        JSON.stringify({
          images: [Buffer.from('image-bytes').toString('base64')],
        }),
      ),
    });

    const provider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });

    (provider as any).client = {
      invokeModel,
    };

    const response = await provider.generateImage('A mountain cabin', {
      aspectRatio: '16:9',
      outputFormat: 'base64',
    });

    expect(invokeModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'amazon.titan-image-generator-v2:0',
      }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
    expect(response.images[0]?.data).toBeTypeOf('string');
  });
});

describe('Claude CLI Provider', () => {
  it('should initialize with valid options', () => {
    const provider = new ClaudeCliProvider({
      type: 'claude-cli',
      defaultModel: 'sonnet',
    });

    expect(provider).toBeInstanceOf(ClaudeCliProvider);
    expect((provider as any).options.defaultModel).toBe('sonnet');
  });

  it('should initialize with custom CLI path', () => {
    const provider = new ClaudeCliProvider({
      type: 'claude-cli',
      cliPath: '/custom/path/to/claude',
    });

    expect(provider).toBeInstanceOf(ClaudeCliProvider);
    expect((provider as any).options.cliPath).toBe('/custom/path/to/claude');
  });

  it('should have all required interface methods', () => {
    const provider = new ClaudeCliProvider({ type: 'claude-cli' });

    expect(typeof provider.chat).toBe('function');
    expect(typeof provider.complete).toBe('function');
    expect(typeof provider.embed).toBe('function');
    expect(typeof provider.stream).toBe('function');
    expect(typeof provider.countTokens).toBe('function');
    expect(typeof provider.getModels).toBe('function');
    expect(typeof provider.getCapabilities).toBe('function');
  });

  it('should return correct capabilities', async () => {
    const provider = new ClaudeCliProvider({ type: 'claude-cli' });
    const capabilities = await provider.getCapabilities();

    expect(capabilities).toEqual({
      chat: true,
      completion: true,
      embeddings: false, // Claude CLI doesn't support embeddings
      streaming: true,
      functions: false, // Not supported via CLI
      vision: false, // Not supported in current CLI version
      fineTuning: false,
      imageEmbeddings: false,
      imageGeneration: false,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 200000,
      supportedOperations: ['chat', 'completion', 'streaming'],
    });
  });

  it('should return static models list', async () => {
    const provider = new ClaudeCliProvider({ type: 'claude-cli' });

    const models = await provider.getModels();
    expect(Array.isArray(models)).toBe(true);
    expect(models.length).toBeGreaterThan(0);
    expect(models[0]).toHaveProperty('id');
    expect(models[0]).toHaveProperty('name');
    expect(models.map((m) => m.id)).toContain('sonnet');
  });

  it('should throw error for embeddings', async () => {
    const provider = new ClaudeCliProvider({ type: 'claude-cli' });

    await expect(provider.embed('test text')).rejects.toThrow(AIError);
    await expect(provider.embed('test text')).rejects.toThrow(
      /does not support embeddings/,
    );
  });
});

describe('HuggingFace Provider', () => {
  it('should initialize with valid options', () => {
    const provider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
      model: 'gpt2',
    });

    expect(provider).toBeInstanceOf(HuggingFaceProvider);
    expect((provider as any).options.apiToken).toBe('test-token');
    expect((provider as any).options.model).toBe('gpt2');
  });

  it('should convert messages to prompt correctly', () => {
    const provider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
    });

    const messages = [
      { role: 'system', content: 'You are helpful' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
      { role: 'user', content: 'How are you?' },
    ];

    const prompt = (provider as any).messagesToPrompt(messages);
    expect(prompt).toBe(
      'System: You are helpful\nHuman: Hello\nAssistant: Hi!\nHuman: How are you?\nAssistant:',
    );
  });

  it('should return static models list', async () => {
    const provider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
    });

    const models = await provider.getModels();
    expect(Array.isArray(models)).toBe(true);
    expect(models.length).toBeGreaterThan(0);
    expect(models[0]).toHaveProperty('id');
    expect(models[0]).toHaveProperty('name');
  });
});

describe('Provider Implementations', () => {
  it('should create all provider instances successfully', () => {
    // OpenAI should work
    const openaiProvider = new OpenAIProvider({ apiKey: 'test-key' });
    expect(openaiProvider).toBeInstanceOf(OpenAIProvider);

    const litellmProvider = new LiteLLMProvider({
      type: 'litellm',
      apiKey: 'test-token',
      baseUrl: 'https://llm.example.com/v1',
    });
    expect(litellmProvider).toBeInstanceOf(LiteLLMProvider);

    const bifrostProvider = new BifrostProvider({
      type: 'bifrost',
      apiKey: 'test-token',
      baseUrl: 'https://bifrost.example.com/openai',
    });
    expect(bifrostProvider).toBeInstanceOf(BifrostProvider);

    // HuggingFace should work
    const hfProvider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
    });
    expect(hfProvider).toBeInstanceOf(HuggingFaceProvider);

    // Gemini should work now
    const geminiProvider = new GeminiProvider({
      type: 'gemini',
      apiKey: 'test-key',
    });
    expect(geminiProvider).toBeInstanceOf(GeminiProvider);

    // Anthropic should work now
    const anthropicProvider = new AnthropicProvider({
      type: 'anthropic',
      apiKey: 'test-key',
    });
    expect(anthropicProvider).toBeInstanceOf(AnthropicProvider);

    // Bedrock should work now
    const bedrockProvider = new BedrockProvider({
      type: 'bedrock',
      region: 'us-east-1',
    });
    expect(bedrockProvider).toBeInstanceOf(BedrockProvider);

    // Claude CLI should work now
    const claudeCliProvider = new ClaudeCliProvider({
      type: 'claude-cli',
    });
    expect(claudeCliProvider).toBeInstanceOf(ClaudeCliProvider);

    const ollamaProvider = new OllamaProvider({
      type: 'ollama',
    });
    expect(ollamaProvider).toBeInstanceOf(OllamaProvider);
  });

  it('should create all providers successfully', () => {
    // All providers should work now!
    expect(() => new OpenAIProvider({ apiKey: 'test-key' })).not.toThrow();
    expect(
      () =>
        new LiteLLMProvider({
          type: 'litellm',
          apiKey: 'test-token',
          baseUrl: 'https://llm.example.com/v1',
        }),
    ).not.toThrow();
    expect(
      () =>
        new BifrostProvider({
          type: 'bifrost',
          apiKey: 'test-token',
          baseUrl: 'https://bifrost.example.com/openai',
        }),
    ).not.toThrow();
    expect(
      () =>
        new HuggingFaceProvider({
          type: 'huggingface',
          apiToken: 'test-token',
        }),
    ).not.toThrow();
    expect(
      () => new GeminiProvider({ type: 'gemini', apiKey: 'test-key' }),
    ).not.toThrow();
    expect(
      () => new AnthropicProvider({ type: 'anthropic', apiKey: 'test-key' }),
    ).not.toThrow();
    expect(
      () => new BedrockProvider({ type: 'bedrock', region: 'us-east-1' }),
    ).not.toThrow();
    expect(() => new ClaudeCliProvider({ type: 'claude-cli' })).not.toThrow();
    expect(() => new OllamaProvider({ type: 'ollama' })).not.toThrow();
  });
});

describe('Token Counting', () => {
  it('should provide reasonable token estimates', async () => {
    const openaiProvider = new OpenAIProvider({ apiKey: 'test-key' });
    const hfProvider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
    });
    const claudeCliProvider = new ClaudeCliProvider({ type: 'claude-cli' });

    const text = 'Hello, this is a test message with several words.';

    const openaiTokens = await openaiProvider.countTokens(text);
    const hfTokens = await hfProvider.countTokens(text);
    const claudeCliTokens = await claudeCliProvider.countTokens(text);

    expect(typeof openaiTokens).toBe('number');
    expect(typeof hfTokens).toBe('number');
    expect(typeof claudeCliTokens).toBe('number');
    expect(openaiTokens).toBeGreaterThan(0);
    expect(hfTokens).toBeGreaterThan(0);
    expect(claudeCliTokens).toBeGreaterThan(0);

    // Should be reasonable estimates (not wildly off)
    expect(openaiTokens).toBeLessThan(100);
    expect(hfTokens).toBeLessThan(100);
    expect(claudeCliTokens).toBeLessThan(100);
  });
});

describe('Error Mapping', () => {
  it('should handle error mapping correctly', () => {
    const hfProvider = new HuggingFaceProvider({
      type: 'huggingface',
      apiToken: 'test-token',
    });

    // Test private mapError method
    const mappedError = (hfProvider as any).mapError(new Error('Test error'));
    expect(mappedError).toBeInstanceOf(AIError);
    expect(mappedError.message).toBe('Test error');
    expect(mappedError.provider).toBe('huggingface');
  });
});

describe('Environment Variable Configuration', () => {
  // Store original env vars to restore after tests
  const originalEnv = { ...process.env };

  afterEach(() => {
    // Restore original environment variables
    process.env = { ...originalEnv };
  });

  it('should load provider type from HAVE_AI_PROVIDER', async () => {
    process.env.HAVE_AI_PROVIDER = 'claude-cli';
    process.env.HAVE_AI_MODEL = 'sonnet';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(ClaudeCliProvider);
  }, 15000); // Increased timeout for CLI process initialization

  it('should load provider type from HAVE_AI_TYPE', async () => {
    process.env.HAVE_AI_TYPE = 'claude-cli';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(ClaudeCliProvider);
  });

  it('should load timeout and maxRetries from env vars', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_API_KEY = 'test-key';
    process.env.HAVE_AI_TIMEOUT = '60000';
    process.env.HAVE_AI_MAX_RETRIES = '5';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(OpenAIProvider);
    expect((client as any).options.timeout).toBe(60000);
    expect((client as any).options.maxRetries).toBe(5);
  });

  it('should load model from HAVE_AI_MODEL', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_API_KEY = 'test-key';
    process.env.HAVE_AI_MODEL = 'gpt-3.5-turbo';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(OpenAIProvider);
    expect((client as any).options.defaultModel).toBe('gpt-3.5-turbo');
  });

  it('should load baseUrl from HAVE_AI_BASE_URL', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_API_KEY = 'test-key';
    process.env.HAVE_AI_BASE_URL = 'https://custom.openai.proxy';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(OpenAIProvider);
    expect((client as any).options.baseUrl).toBe('https://custom.openai.proxy');
  });

  it('should load LiteLLM provider from HAVE_AI_TYPE', async () => {
    process.env.HAVE_AI_TYPE = 'litellm';
    process.env.HAVE_AI_API_KEY = 'test-key';
    process.env.HAVE_AI_BASE_URL = 'https://llm.example.com/v1';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(LiteLLMProvider);
    expect((client as any).options.baseUrl).toBe('https://llm.example.com/v1');
  });

  it('should load Bifrost provider from HAVE_AI_TYPE', async () => {
    process.env.HAVE_AI_TYPE = 'bifrost';
    process.env.HAVE_AI_API_KEY = 'runtime-key';
    process.env.HAVE_AI_ADMIN_API_KEY = 'admin-key';
    process.env.HAVE_AI_BASE_URL = 'https://bifrost.example.com/openai';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(BifrostProvider);
    expect((client as any).options.baseUrl).toBe(
      'https://bifrost.example.com/openai',
    );
    expect((client as any).options.adminApiKey).toBe('admin-key');
  });

  it('should load Ollama provider from HAVE_AI_TYPE', async () => {
    process.env.HAVE_AI_TYPE = 'ollama';
    delete process.env.HAVE_AI_BASE_URL;

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(OllamaProvider);
    expect((client as any).options.baseUrl).toBe('http://localhost:11434');
  });

  it('should prioritize user options over env vars', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_MODEL = 'gpt-3.5-turbo';
    process.env.HAVE_AI_TIMEOUT = '30000';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({
      type: 'claude-cli',
      defaultModel: 'opus',
      timeout: 90000,
    });

    expect(client).toBeInstanceOf(ClaudeCliProvider);
    expect((client as any).options.defaultModel).toBe('opus');
    expect((client as any).options.timeout).toBe(90000);
  });

  it('should support HAVE_AI_API_KEY as fallback', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_API_KEY = 'fallback-key';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(OpenAIProvider);
    expect((client as any).options.apiKey).toBe('fallback-key');
  });

  it('should handle getAIAuto with HAVE_AI_PROVIDER', async () => {
    process.env.HAVE_AI_PROVIDER = 'claude-cli';
    process.env.HAVE_AI_MODEL = 'sonnet';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(ClaudeCliProvider);
  });

  it('should auto-detect LiteLLM from LITELLM_BASE_URL', async () => {
    delete process.env.BIFROST_BASE_URL;
    delete process.env.BIFROST_API_KEY;
    delete process.env.BIFROST_ADMIN_API_KEY;
    process.env.LITELLM_BASE_URL = 'https://llm.example.com/v1';
    process.env.LITELLM_API_KEY = 'litellm-key';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(LiteLLMProvider);
    expect((client as any).options.baseUrl).toBe('https://llm.example.com/v1');
    expect((client as any).options.apiKey).toBe('litellm-key');
  });

  it('should auto-detect Bifrost from BIFROST_BASE_URL', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    process.env.BIFROST_BASE_URL = 'https://bifrost.example.com/openai';
    process.env.BIFROST_API_KEY = 'runtime-key';
    process.env.BIFROST_ADMIN_API_KEY = 'admin-key';
    process.env.BIFROST_ADMIN_URL = 'https://bifrost-admin.example.com';
    process.env.BIFROST_ADMIN_USER = 'admin';
    process.env.BIFROST_ADMIN_PASSWORD = 'secret';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(BifrostProvider);
    expect((client as any).options.baseUrl).toBe(
      'https://bifrost.example.com/openai',
    );
    expect((client as any).options.apiKey).toBe('runtime-key');
    expect((client as any).options.adminApiKey).toBe('admin-key');
    expect((client as any).options.adminUrl).toBe(
      'https://bifrost-admin.example.com',
    );
    expect((client as any).options.adminUser).toBe('admin');
    expect((client as any).options.adminPassword).toBe('secret');
  });

  it('should let caller-provided adminBaseUrl win over BIFROST_ADMIN_URL env', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    process.env.BIFROST_BASE_URL = 'https://bifrost.example.com/openai';
    process.env.BIFROST_API_KEY = 'runtime-key';
    process.env.BIFROST_ADMIN_URL = 'https://env-admin.example.com';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({
      type: 'bifrost',
      adminBaseUrl: 'https://caller-admin.example.com',
    });

    expect(client).toBeInstanceOf(BifrostProvider);
    expect((client as any).options.adminBaseUrl).toBe(
      'https://caller-admin.example.com',
    );
    expect((client as any).options.adminUrl).toBe(
      'https://caller-admin.example.com',
    );
    expect((client.admin as any).transport.baseUrl).toBe(
      'https://caller-admin.example.com',
    );
  });

  it('should auto-detect Ollama from OLLAMA_HOST', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    delete process.env.BIFROST_BASE_URL;
    delete process.env.BIFROST_API_KEY;
    delete process.env.BIFROST_ADMIN_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.env.OLLAMA_HOST = 'https://ollama.example.com/api';
    process.env.OLLAMA_API_KEY = 'ollama-key';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(OllamaProvider);
    expect((client as any).options.baseUrl).toBe('https://ollama.example.com');
    expect((client as any).options.apiKey).toBe('ollama-key');
  });

  it('should not treat a custom baseUrl as LiteLLM when Ollama env signals are present', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    delete process.env.BIFROST_BASE_URL;
    delete process.env.BIFROST_API_KEY;
    delete process.env.BIFROST_ADMIN_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.env.OLLAMA_API_KEY = 'ollama-key';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({
      baseUrl: 'https://ollama.example.com/api',
    });

    expect(client).toBeInstanceOf(OllamaProvider);
    expect((client as any).options.baseUrl).toBe('https://ollama.example.com');
    expect((client as any).options.apiKey).toBe('ollama-key');
  });

  it('should auto-detect Anthropic from ANTHROPIC_API_KEY', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    delete process.env.BIFROST_BASE_URL;
    delete process.env.BIFROST_API_KEY;
    delete process.env.BIFROST_ADMIN_API_KEY;
    delete process.env.OLLAMA_HOST;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'anthropic-key';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(AnthropicProvider);
    expect((client as any).options.apiKey).toBe('anthropic-key');
  });

  it('should auto-detect Gemini from GEMINI_API_KEY', async () => {
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_KEY;
    delete process.env.BIFROST_BASE_URL;
    delete process.env.BIFROST_API_KEY;
    delete process.env.BIFROST_ADMIN_API_KEY;
    delete process.env.OLLAMA_HOST;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_API_KEY;
    process.env.GEMINI_API_KEY = 'gemini-key';

    const { getAIAuto } = await import('./node/factory');
    const client = await getAIAuto({});

    expect(client).toBeInstanceOf(GeminiProvider);
    expect((client as any).options.apiKey).toBe('gemini-key');
  });

  it('should handle numeric conversion correctly', async () => {
    process.env.HAVE_AI_TYPE = 'openai';
    process.env.HAVE_AI_API_KEY = 'test-key';
    process.env.HAVE_AI_TIMEOUT = '45000';
    process.env.HAVE_AI_MAX_RETRIES = '3';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect((client as any).options.timeout).toBe(45000);
    expect((client as any).options.timeout).not.toBe('45000');
    expect((client as any).options.maxRetries).toBe(3);
    expect((client as any).options.maxRetries).not.toBe('3');
  });

  it('should pass Issue #258 test case - claude-cli provider from env', async () => {
    // This is the exact test case from Issue #258
    process.env.HAVE_AI_PROVIDER = 'claude-cli';
    process.env.HAVE_AI_MODEL = 'sonnet';

    const { getAI } = await import('./shared/factory');
    const ai = await getAI({}); // Should use claude-cli provider, not default to OpenAI

    expect(ai).toBeInstanceOf(ClaudeCliProvider);
    expect((ai as any).options.defaultModel).toBe('sonnet');
  });

  it('should work with empty object when env vars are set', async () => {
    process.env.HAVE_AI_TYPE = 'claude-cli';
    process.env.HAVE_AI_MODEL = 'opus';

    const { getAI } = await import('./shared/factory');
    const client = await getAI({});

    expect(client).toBeInstanceOf(ClaudeCliProvider);
    expect((client as any).options.defaultModel).toBe('opus');
  });
});
