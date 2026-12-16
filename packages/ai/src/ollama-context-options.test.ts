// biome-ignore-all lint/style/useNamingConvention: Native Ollama wire fields use snake_case.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AIMessage,
  type AITool,
  getAI,
  type OllamaOptions,
} from './index';

const defaults = {
  type: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  defaultModel: 'test-model',
} as const satisfies OllamaOptions;
const messages: AIMessage[] = [
  { role: 'system', content: 'Use authorized test tools.' },
  { role: 'user', content: 'Count test locations.' },
];
const tools: AITool[] = [
  {
    type: 'function',
    function: {
      name: 'list_locations',
      description: 'List test locations.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

function mockOllama() {
  const requests: Array<{
    path: string;
    redirect?: RequestRedirect;
    body: Record<string, unknown>;
  }> = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const text = String(init?.body);
    const body = JSON.parse(text) as Record<string, unknown>;
    requests.push({
      path,
      redirect: init?.redirect,
      body,
    });

    const response = {
      model: defaults.defaultModel,
      done: true,
      done_reason: 'stop',
      prompt_eval_count: 12,
      eval_count: 2,
    };
    if (path === '/api/generate') {
      return Response.json({ ...response, response: 'Done' });
    }
    expect(path).toBe('/api/chat');
    const chat = {
      ...response,
      message: { role: 'assistant', content: 'Done' },
    };
    return body.stream
      ? new Response(`${JSON.stringify(chat)}\n`, {
          headers: { 'content-type': 'application/x-ndjson' },
        })
      : Response.json(chat);
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, requests };
}

afterEach(() => vi.unstubAllGlobals());

describe('native Ollama context controls', () => {
  it('keeps the default wire free of context controls and exposes the client capability', async () => {
    const { requests } = mockOllama();
    const ai = await getAI(defaults);

    expect(ai).toHaveProperty('supportsStrictContext', true);
    expect((await ai.chat(messages, { maxTokens: 29 })).content).toBe('Done');
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.body.options).toEqual({ num_predict: 29 });
    expect(request.body).not.toHaveProperty('shift');
    expect(request.body).not.toHaveProperty('truncate');
    expect(request.redirect).toBeUndefined();
  });

  it('preserves the model, tools and lower output while sending strict chat JSON', async () => {
    const { requests } = mockOllama();
    const ai = await getAI({
      ...defaults,
      contextLength: 32768,
      strictContext: true,
      rejectRedirects: true,
    });

    const result = await ai.chat(messages, { tools, maxTokens: 37 });
    expect(result.content).toBe('Done');
    expect(result.usage?.promptTokens).toBe(12);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      path: '/api/chat',
      redirect: 'error',
      body: {
        model: defaults.defaultModel,
        messages,
        tools,
        stream: false,
        truncate: false,
        shift: false,
        options: { num_ctx: 32768, num_predict: 37 },
      },
    });
  });

  it('uses the explicit lower stream context and can restore server truncation behavior', async () => {
    const { requests } = mockOllama();
    const ai = await getAI({
      ...defaults,
      contextLength: 32768,
      strictContext: true,
      rejectRedirects: true,
    });
    const text: string[] = [];
    for await (const chunk of ai.stream(messages, {
      contextLength: 4096,
      maxTokens: 24,
      strictContext: false,
    })) {
      text.push(chunk);
    }
    expect(text.join('')).toBe('Done');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: '/api/chat',
      redirect: 'error',
      body: {
        stream: true,
        options: { num_ctx: 4096, num_predict: 24 },
      },
    });
    expect(requests[0].body).not.toHaveProperty('truncate');
    expect(requests[0].body).not.toHaveProperty('shift');
  });

  it('emits explicit strict false values in streaming and native generate', async () => {
    const { requests } = mockOllama();
    const ai = await getAI(defaults);
    for await (const _chunk of ai.stream(messages, {
      contextLength: 2048,
      strictContext: true,
    })) {
      // Consume the synthetic NDJSON response.
    }
    expect(
      (
        await ai.complete('Complete a synthetic phrase.', {
          contextLength: 1024,
          strictContext: true,
          maxTokens: 15,
        })
      ).content,
    ).toBe('Done');

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      path: '/api/chat',
      body: { truncate: false, shift: false, options: { num_ctx: 2048 } },
    });
    expect(requests[1]).toMatchObject({
      path: '/api/generate',
      body: {
        truncate: false,
        shift: false,
        options: { num_ctx: 1024, num_predict: 15 },
      },
    });
  });

  it('keeps per-call controls in message and continuation-backed completion', async () => {
    const { requests } = mockOllama();
    const ai = await getAI({ ...defaults, contextLength: 16384 });

    expect(
      await ai.message('Synthetic message.', {
        contextLength: 4096,
        strictContext: true,
      }),
    ).toBe('Done');
    expect(
      (
        await ai.complete('Synthetic completion.', {
          contextLength: 8192,
          strictContext: true,
          continueOnLength: true,
        })
      ).content,
    ).toBe('Done');

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      path: '/api/chat',
      body: { truncate: false, shift: false, options: { num_ctx: 4096 } },
    });
    expect(requests[1]).toMatchObject({
      path: '/api/chat',
      body: { truncate: false, shift: false, options: { num_ctx: 8192 } },
    });
  });

  it.each([
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '4096',
    null,
  ])('rejects invalid context %j at configuration and call time before fetch', async (invalid) => {
    const { fetch } = mockOllama();
    const contextLength = invalid as number;
    await expect(getAI({ ...defaults, contextLength })).rejects.toMatchObject({
      code: 'AI_LIMIT_INVALID',
    });

    const ai = await getAI({ ...defaults, contextLength: 4096 });
    await expect(ai.chat(messages, { contextLength })).rejects.toMatchObject({
      code: 'AI_LIMIT_INVALID',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects malformed strict context and redirect settings before fetch', async () => {
    const { fetch } = mockOllama();
    const invalid = 'true' as unknown as boolean;
    await expect(
      getAI({ ...defaults, rejectRedirects: invalid }),
    ).rejects.toMatchObject({ code: 'AI_LIMIT_INVALID' });
    await expect(
      getAI({ ...defaults, strictContext: invalid }),
    ).rejects.toMatchObject({ code: 'AI_LIMIT_INVALID' });

    const ai = await getAI(defaults);
    await expect(
      ai.complete('Synthetic completion.', { strictContext: invalid }),
    ).rejects.toMatchObject({ code: 'AI_LIMIT_INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'length',
    'content_filter',
    'stop',
  ] as const)('preserves a strict %s finish and exposes only usable tool calls', async (reason) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json({
          done: true,
          done_reason: reason,
          message: {
            role: 'assistant',
            tool_calls: [
              { function: { name: 'list_locations', arguments: {} } },
            ],
          },
        }),
      );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({
      ...defaults,
      contextLength: 4096,
      strictContext: true,
    });

    const strict = await ai.chat(messages, { tools });
    const ordinary = await ai.chat(messages, { tools, strictContext: false });
    if (reason === 'stop') {
      expect(strict).toMatchObject({
        finishReason: 'tool_calls',
        toolCalls: [{ function: { name: 'list_locations' } }],
      });
    } else {
      expect(strict.finishReason).toBe(reason);
      expect(strict.toolCalls).toBeUndefined();
    }
    expect(ordinary).toMatchObject({
      finishReason: 'tool_calls',
      toolCalls: [{ function: { name: 'list_locations' } }],
    });
  });

  it('preserves a strict stream length finish after a tool frame', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        [
          {
            message: {
              tool_calls: [{ function: { name: 'list_locations' } }],
            },
          },
          {
            done: true,
            done_reason: 'length',
            prompt_eval_count: 12,
            eval_count: 2,
          },
        ]
          .map((frame) => JSON.stringify(frame))
          .join('\n') + '\n',
        { headers: { 'content-type': 'application/x-ndjson' } },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const onUsage = vi.fn();
    const ai = await getAI({
      ...defaults,
      contextLength: 4096,
      strictContext: true,
      onUsage,
    });
    const onFinishReason = vi.fn();
    const chunks: string[] = [];
    for await (const chunk of ai.stream(messages, { tools, onFinishReason })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([]);
    expect(onFinishReason).toHaveBeenCalledExactlyOnceWith('length');
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        usage: { promptTokens: 12, completionTokens: 2, totalTokens: 14 },
      }),
    );
  });

  it.each([
    { done: false, done_reason: 'stop' },
    { done: true, done_reason: 'unknown' },
    { done: true },
  ])('withholds strict tool calls without a normal stop (%o)', async (frame) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        ...frame,
        message: { tool_calls: [{ function: { name: 'list_locations' } }] },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({ ...defaults, strictContext: true });

    expect((await ai.chat(messages, { tools })).toolCalls).toBeUndefined();
  });

  it('fails a strict stream that closes before its terminal frame', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        `${JSON.stringify({
          message: { tool_calls: [{ function: { name: 'list_locations' } }] },
        })}\n`,
        { headers: { 'content-type': 'application/x-ndjson' } },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({ ...defaults, strictContext: true });
    const onFinishReason = vi.fn();

    await expect(
      ai
        .stream(messages, { tools, onFinishReason })
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(onFinishReason).not.toHaveBeenCalled();
  });

  it('refuses a native strict error finish even if the frame has a tool call', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        done: true,
        done_reason: 'error',
        message: { tool_calls: [{ function: { name: 'list_locations' } }] },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({
      ...defaults,
      contextLength: 4096,
      strictContext: true,
    });

    await expect(ai.chat(messages, { tools })).rejects.toMatchObject({
      code: 'API_ERROR',
    });
  });

  it('fails a strict stream carrying a runner error instead of reporting success', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        `${JSON.stringify({ error: 'Context limit reached', status: 413 })}\n`,
        {
          headers: { 'content-type': 'application/x-ndjson' },
        },
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({
      ...defaults,
      contextLength: 4096,
      strictContext: true,
    });
    const onFinishReason = vi.fn();

    await expect(
      ai.stream(messages, { onFinishReason })[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({ code: 'CONTEXT_LENGTH_EXCEEDED' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(onFinishReason).not.toHaveBeenCalled();
  });

  it('preserves the typed rejection when a compatible server refuses an oversized prompt', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json(
          { error: 'Input exceeds maximum context length' },
          { status: 413 },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const ai = await getAI({
      ...defaults,
      contextLength: 4096,
      strictContext: true,
    });

    await expect(ai.chat(messages)).rejects.toMatchObject({
      name: 'ContextLengthError',
      code: 'CONTEXT_LENGTH_EXCEEDED',
    });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
