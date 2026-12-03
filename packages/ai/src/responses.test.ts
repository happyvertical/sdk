import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIClient, OpenAIClient } from './shared/client';
import { getAI } from './shared/factory';
import { OpenAIProvider } from './shared/providers/openai';
import type { AIMessage, ChatOptions } from './shared/types';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.restoreAllMocks();
});
async function server(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, any>,
  ) => void,
) {
  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    handler(req, res, JSON.parse(body || '{}'));
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        http.closeAllConnections();
        http.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = http.address();
  if (!address || typeof address === 'string') throw Error('No server address');
  return `http://127.0.0.1:${address.port}/v1`;
}
function text(text = 'hello') {
  return {
    type: 'message',
    id: 'msg1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}
function response(output: unknown[] = [text()]) {
  return {
    id: 'resp1',
    object: 'response',
    status: 'completed',
    model: 'gpt-test',
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 2 },
    },
  };
}
const messages: AIMessage[] = [{ role: 'user', content: 'hi' }];
function json(res: ServerResponse, body: unknown) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}
function sse(res: ServerResponse, events: unknown[]) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
}

function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, entry]) => [key, reordered(entry)]),
    );
  return value;
}

describe('Responses transport', () => {
  it('accepts reordered object keys in done items and duplicate completed responses', async () => {
    const item = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'call1',
      name: 'lookup',
      arguments: '{"a":1,"b":2}',
      status: 'completed',
    };
    const terminal = response([item, text()]);
    const usage = vi.fn();
    const baseUrl = await server((_req, res) =>
      sse(res, [
        { type: 'response.output_item.done', item: reordered(item) },
        { type: 'response.output_item.done', item },
        { type: 'response.output_item.done', item: reordered(text()) },
        { type: 'response.completed', response: terminal },
        { type: 'response.completed', response: reordered(terminal) },
      ]),
    );
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: usage,
    });
    const reply = await ai.chat(messages, { stream: true });
    expect(reply.content).toBe('hello');
    expect(reply.toolCalls?.[0].function.arguments).toBe(item.arguments);
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it.each([
    'argument string',
    'array order',
  ] as const)('retains exact %s comparison after reordered-key normalization', async (changed) => {
    const item = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'call1',
      name: 'lookup',
      arguments: '{"a":1,"b":2}',
      status: 'completed',
    };
    const terminal = response([item, text()]);
    const duplicate =
      changed === 'array order'
        ? { ...terminal, output: [...terminal.output].reverse() }
        : {
            ...terminal,
            output: [{ ...item, arguments: '{"b":2,"a":1}' }, text()],
          };
    const baseUrl = await server((_req, res) =>
      sse(res, [
        { type: 'response.completed', response: terminal },
        { type: 'response.completed', response: duplicate },
      ]),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages, { stream: true })).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
    });
  });

  it.each([
    'openai',
    'bifrost',
  ] as const)('%s preserves describeImage Chat Completions with Responses selected', async (type) => {
    const paths: string[] = [];
    const baseUrl = await server((req, res, body) => {
      paths.push(req.url!);
      if (req.url === '/v1/chat/completions') {
        expect(body.messages[0].content).toEqual([
          { type: 'text', text: 'Describe' },
          {
            type: 'image_url',
            image_url: {
              url: 'data:image/png;base64,aGVsbG8=',
              detail: 'auto',
            },
          },
        ]);
        json(res, {
          id: 'chat1',
          model: 'gpt-test',
          choices: [
            {
              message: { role: 'assistant', content: 'an image' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      } else json(res, response());
    });
    const ai = await getAI({
      type,
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      defaultModel: 'gpt-test',
    });
    expect(
      await ai.describeImage('data:image/png;base64,aGVsbG8=', 'Describe'),
    ).toBe('an image');
    expect((await ai.chat(messages)).content).toBe('hello');
    expect(await ai.message('hi')).toBe('hello');
    expect((await ai.complete('hi')).content).toBe('hello');
    expect(paths).toEqual([
      '/v1/chat/completions',
      '/v1/responses',
      '/v1/responses',
      '/v1/responses',
    ]);
  });

  describe.each([
    'openai',
    'bifrost',
  ] as const)('%s Responses continuation', (type) => {
    it.each([
      { provider: undefined, call: true },
      { provider: undefined, call: { maxContinuations: 2 } },
      { provider: true, call: undefined },
      { provider: { maxContinuations: 2 }, call: undefined },
      { provider: false, call: true },
    ])('rejects enabled continueOnLength before inference: %j', async (setting) => {
      const hit = vi.fn();
      const baseUrl = await server((_req, res) => {
        hit();
        json(res, response());
      });
      const ai = await getAI({
        type,
        api: 'responses',
        apiKey: 'key',
        baseUrl,
        defaultModel: 'gpt-test',
        continueOnLength: setting.provider,
      });
      const options = { continueOnLength: setting.call };
      await expect(ai.chat(messages, options)).rejects.toMatchObject({
        code: 'AI_UNSUPPORTED_OPTION',
      });
      await expect(ai.message('hi', options)).rejects.toMatchObject({
        code: 'AI_UNSUPPORTED_OPTION',
      });
      await expect(ai.complete('hi', options)).rejects.toMatchObject({
        code: 'AI_UNSUPPORTED_OPTION',
      });
      await expect(
        (async () => {
          for await (const _ of ai.stream(messages, options)) {
            /* consume */
          }
        })(),
      ).rejects.toMatchObject({ code: 'AI_UNSUPPORTED_OPTION' });
      expect(hit).not.toHaveBeenCalled();
    });
    it.each<ChatOptions>([
      {
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      },
      { responseFormat: { type: 'json_object' } },
      {
        responseFormat: {
          type: 'json_schema',
          json_schema: {
            name: 'answer',
            schema: { type: 'object', properties: {} },
          },
        },
      },
      { continueOnLength: { maxContinuations: 0 } },
    ])('allows resolved no-op continuation: %j', async (options) => {
      const hit = vi.fn();
      const baseUrl = await server((_req, res) => {
        hit();
        json(res, response());
      });
      const ai = await getAI({
        type,
        api: 'responses',
        apiKey: 'key',
        baseUrl,
        defaultModel: 'gpt-test',
        continueOnLength: true,
      });
      expect((await ai.chat(messages, options)).content).toBe('hello');
      expect(hit).toHaveBeenCalledTimes(1);
    });

    it('retains unsupported responseSchema with a no-op continuation default', async () => {
      const hit = vi.fn();
      const baseUrl = await server((_req, res) => {
        hit();
        json(res, response());
      });
      const ai = await getAI({
        type,
        api: 'responses',
        apiKey: 'key',
        baseUrl,
        defaultModel: 'gpt-test',
        continueOnLength: true,
      });
      await expect(
        ai.chat(messages, { responseSchema: '{}' }),
      ).rejects.toMatchObject({ code: 'AI_UNSUPPORTED_OPTION' });
      expect(hit).not.toHaveBeenCalled();
    });

    it.each([
      true,
      { maxContinuations: 2 },
    ])('allows false to override provider continuation %j', async (setting) => {
      const paths: string[] = [];
      const baseUrl = await server((req, res, body) => {
        paths.push(req.url!);
        if (body.stream)
          sse(res, [{ type: 'response.completed', response: response() }]);
        else json(res, response());
      });
      const ai = await getAI({
        type,
        api: 'responses',
        apiKey: 'key',
        baseUrl,
        defaultModel: 'gpt-test',
        continueOnLength: setting,
      });
      const options = { continueOnLength: false };
      expect((await ai.chat(messages, options)).content).toBe('hello');
      expect(await ai.message('hi', options)).toBe('hello');
      expect((await ai.complete('hi', options)).content).toBe('hello');
      const chunks: string[] = [];
      for await (const chunk of ai.stream(messages, options))
        chunks.push(chunk);
      expect(chunks.join('')).toBe('hello');
      expect(paths).toEqual(Array(4).fill('/v1/responses'));
    });
  });

  it.each([
    -1,
    Number.POSITIVE_INFINITY,
    Number.NaN,
  ])('retains invalid continuation limit errors before inference: %s', async (maxContinuations) => {
    const hit = vi.fn();
    const baseUrl = await server((_req, res) => {
      hit();
      json(res, response());
    });
    // Direct adapter also preserves the contract without the factory's continuation wrapper.
    for (const providerDefault of [false, true]) {
      const setting = { maxContinuations };
      const ai = new OpenAIProvider({
        api: 'responses',
        apiKey: 'key',
        baseUrl,
        continueOnLength: providerDefault ? setting : undefined,
      });
      const options = providerDefault ? {} : { continueOnLength: setting };
      await expect(ai.chat(messages, options)).rejects.toMatchObject({
        code: 'AI_LIMIT_INVALID',
      });
      await expect(
        (async () => {
          for await (const _ of ai.stream(messages, options)) {
            /* consume */
          }
        })(),
      ).rejects.toMatchObject({ code: 'AI_LIMIT_INVALID' });
    }
    expect(hit).not.toHaveBeenCalled();
  });

  it('explicitly selects /responses through the public factory', async () => {
    let path: string | undefined;
    const baseUrl = await server((req, res) => {
      path = req.url;
      json(res, response());
    });
    const ai = await getAI({
      type: 'openai',
      api: 'responses',
      apiKey: 'test-key',
      baseUrl,
    });
    const reply = await ai.chat(messages);
    expect(path).toBe('/v1/responses');
    expect(reply.content).toBe('hello');
  });
  it('keeps default Chat Completions unchanged', async () => {
    let path: string | undefined;
    let payload: unknown;
    const baseUrl = await server((req, res, body) => {
      path = req.url;
      payload = body;
      json(res, {
        choices: [{ message: { content: 'old' }, finish_reason: 'stop' }],
        model: 'gpt-test',
      });
    });
    const ai = await getAI({ type: 'openai', apiKey: 'test-key', baseUrl });
    expect((await ai.chat(messages)).content).toBe('old');
    expect(path).toBe('/v1/chat/completions');
    expect(payload).toHaveProperty('messages');
  });

  it('replays a two-request tool loop with stable IDs and preserves Bifrost auth/tenant attribution', async () => {
    const bodies: Record<string, any>[] = [];
    const headers: IncomingMessage['headers'][] = [];
    const usage = vi.fn();
    const call = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'call-stable',
      name: 'search',
      arguments: '{"term":"snow"}',
      status: 'completed',
    };
    const baseUrl = await server((req, res, body) => {
      expect(req.url).toBe('/v1/responses');
      bodies.push(body);
      headers.push(req.headers);
      json(res, response(bodies.length === 1 ? [call] : [text('done')]));
    });
    const ai = await getAI({
      type: 'bifrost',
      api: 'responses',
      apiKey: 'virtual-key',
      baseUrl,
      defaultModel: 'openai/gpt-test',
      headers: { 'x-tenant': 'tenant-a' },
      onUsage: usage,
      usageTags: { tenant: 'tenant-a', component: 'assistant' },
    });
    const history: AIMessage[] = [
      { role: 'system', content: 'system' },
      ...messages,
    ];
    const first = await ai.chat(history, {
      tools: [
        {
          type: 'function',
          function: { name: 'search', parameters: { type: 'object' } },
        },
      ],
      usageTags: { turn: 'one' },
    });
    expect(first.finishReason).toBe('tool_calls');
    expect(first.toolCalls?.[0].id).toBe('call-stable');
    const second = await ai.chat(
      [
        ...history,
        {
          role: 'assistant',
          content: first.content,
          tool_calls: first.toolCalls,
        },
        { role: 'tool', content: 'result', tool_call_id: 'call-stable' },
      ],
      { toolChoice: 'none', usageTags: { tenant: 'tenant-b' } },
    );
    expect(second.content).toBe('done');
    expect(bodies[1].input).toContainEqual({
      type: 'function_call',
      call_id: 'call-stable',
      name: 'search',
      arguments: '{"term":"snow"}',
    });
    expect(bodies[1].input).toContainEqual({
      type: 'function_call_output',
      call_id: 'call-stable',
      output: 'result',
    });
    for (const body of bodies) {
      expect(body.store).toBe(false);
      expect(body).not.toHaveProperty('previous_response_id');
      expect(body).not.toHaveProperty('messages');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('reasoning');
    }
    expect(headers[0]).toMatchObject({
      authorization: 'Bearer virtual-key',
      'x-bf-vk': 'virtual-key',
      'x-api-key': 'virtual-key',
      'x-tenant': 'tenant-a',
    });
    expect(usage).toHaveBeenCalledTimes(2);
    expect(usage.mock.calls[0][0].tags).toEqual({
      tenant: 'tenant-a',
      component: 'assistant',
      turn: 'one',
    });
    expect(usage.mock.calls[1][0].tags.tenant).toBe('tenant-b');
    expect(first.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadInputTokens: 3,
    });
    expect(first.usageParts).toBeDefined();
  });

  it('sends only supported explicit options using Responses field names', async () => {
    let payload: Record<string, any> = {};
    const baseUrl = await server((_req, res, body) => {
      payload = body;
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await ai.chat(messages, {
      maxTokens: 32,
      temperature: 0.4,
      topP: 0.8,
      responseFormat: {
        type: 'json_schema',
        json_schema: {
          name: 'answer',
          schema: { type: 'object' },
          strict: true,
        },
      },
      tools: [
        {
          type: 'function',
          function: { name: 'f', parameters: { type: 'object' } },
        },
      ],
      toolChoice: { type: 'function', function: { name: 'f' } },
    });
    expect(payload).toMatchObject({
      max_output_tokens: 32,
      temperature: 0.4,
      top_p: 0.8,
      text: { format: { type: 'json_schema', name: 'answer', strict: true } },
      tool_choice: { type: 'function', name: 'f' },
      tools: [{ type: 'function', name: 'f', strict: false }],
    });
    expect(payload).not.toHaveProperty('max_tokens');
    expect(payload).not.toHaveProperty('response_format');
  });

  it('supports fragmented/interleaved calls and deduplicates done and completed events', async () => {
    const one = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'call1',
      name: 'one',
      arguments: '{"a":1}',
      status: 'completed',
    };
    const two = {
      type: 'function_call',
      id: 'fc2',
      call_id: 'call2',
      name: 'two',
      arguments: '{"b":2}',
      status: 'completed',
    };
    const terminal = {
      type: 'response.completed',
      response: response([one, two]),
    };
    const usage = vi.fn();
    const baseUrl = await server((_req, res) =>
      sse(res, [
        { type: 'response.created' },
        { type: 'response.in_progress' },
        {
          type: 'response.output_item.added',
          item: { ...one, arguments: '', status: 'in_progress' },
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc1',
          delta: '{"a":',
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc2',
          delta: '{"b":',
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc2',
          delta: '2}',
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc1',
          delta: '1}',
        },
        {
          type: 'response.function_call_arguments.done',
          item_id: 'fc1',
          arguments: one.arguments,
        },
        {
          type: 'response.function_call_arguments.done',
          item_id: 'fc1',
          arguments: one.arguments,
        },
        { type: 'response.output_item.done', item: one },
        { type: 'response.output_item.done', item: one },
        { type: 'response.output_item.done', item: two },
        terminal,
        terminal,
      ]),
    );
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: usage,
    });
    const reply = await ai.chat(messages, { stream: true });
    expect(
      reply.toolCalls?.map((call) => [call.id, call.function.arguments]),
    ).toEqual([
      ['call1', '{"a":1}'],
      ['call2', '{"b":2}'],
    ]);
    expect(usage).toHaveBeenCalledTimes(1);
    expect(reply.usageParts).toBeDefined();
  });

  it('streams text once with delta/done/terminal repeats and calls finish after usage', async () => {
    const item = text('hello');
    const terminal = { type: 'response.completed', response: response([item]) };
    const order: string[] = [];
    const baseUrl = await server((_req, res) =>
      sse(res, [
        {
          type: 'response.output_item.added',
          item: { ...item, status: 'in_progress', content: [] },
        },
        {
          type: 'response.content_part.added',
          item_id: 'msg1',
          content_index: 0,
          part: { type: 'output_text', text: '' },
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg1',
          content_index: 0,
          delta: 'hel',
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg1',
          content_index: 0,
          delta: 'lo',
        },
        {
          type: 'response.output_text.done',
          item_id: 'msg1',
          content_index: 0,
          text: 'hello',
        },
        {
          type: 'response.output_text.done',
          item_id: 'msg1',
          content_index: 0,
          text: 'hello',
        },
        {
          type: 'response.content_part.done',
          item_id: 'msg1',
          content_index: 0,
          part: item.content[0],
        },
        { type: 'response.output_item.done', item },
        terminal,
        terminal,
      ]),
    );
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: () => order.push('usage'),
    });
    let content = '';
    for await (const part of ai.stream(messages, {
      onProgress: (part) => order.push(part),
      onFinishReason: (reason) => order.push(reason),
    }))
      content += part;
    expect(content).toBe('hello');
    expect(order).toEqual(['hel', 'lo', 'usage', 'stop']);
  });

  it('delivers canonical text if no text deltas arrive and streams chat onProgress', async () => {
    const baseUrl = await server((_req, res) =>
      sse(res, [{ type: 'response.completed', response: response() }]),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const progress = vi.fn();
    expect((await ai.chat(messages, { onProgress: progress })).content).toBe(
      'hello',
    );
    expect(progress).toHaveBeenCalledExactlyOnceWith('hello');
  });

  it.each([
    false,
    true,
  ])('normalizes refusal without success text (stream=%s)', async (stream) => {
    const refusal = {
      ...text(),
      content: [{ type: 'refusal', refusal: 'cannot help' }],
    };
    const finish = vi.fn();
    const onRefusal = vi.fn();
    const baseUrl = await server((_req, res) =>
      stream
        ? sse(res, [
            {
              type: 'response.refusal.delta',
              item_id: 'msg1',
              content_index: 0,
              delta: 'cannot help',
            },
            {
              type: 'response.refusal.done',
              item_id: 'msg1',
              content_index: 0,
              refusal: 'cannot help',
            },
            { type: 'response.completed', response: response([refusal]) },
          ])
        : json(res, response([refusal])),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const reply = await ai.chat(messages, {
      stream,
      onFinishReason: finish,
      onRefusal,
    });
    expect(reply).toMatchObject({
      content: '',
      finishReason: 'refusal',
      refusal: { explanation: 'cannot help' },
    });
    expect(onRefusal).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledExactlyOnceWith('refusal');
  });

  it.each([
    [{ type: 'response.incomplete', response: { status: 'incomplete' } }],
    [
      {
        type: 'response.failed',
        response: { error: { message: 'secret raw failure' } },
      },
    ],
    [{ type: 'error', message: 'secret raw failure' }],
    [{ type: 'response.future_semantic_event', value: 'secret raw failure' }],
    [
      {
        type: 'response.output_text.delta',
        item_id: 'msg1',
        content_index: 0,
        delta: 'partial',
      },
    ],
    [{ type: 'response.completed', response: { status: 'completed' } }],
    [
      {
        type: 'response.completed',
        response: response([
          { type: 'function_call', id: 'fc1', name: 'f', arguments: '{}' },
        ]),
      },
    ],
    [
      {
        type: 'response.completed',
        response: response([
          {
            type: 'function_call',
            id: 'fc1',
            call_id: 'c',
            name: 'f',
            arguments: '{"partial":',
          },
        ]),
      },
    ],
    [
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'fc1',
        delta: '{"partial":',
      },
      { type: 'response.completed', response: response() },
    ],
    [
      {
        type: 'response.output_text.delta',
        item_id: 'msg1',
        content_index: 0,
        delta: 'bad',
      },
      { type: 'response.completed', response: response() },
    ],
    [
      {
        type: 'response.output_text.done',
        item_id: 'msg1',
        content_index: 0,
        text: 'hello',
      },
      {
        type: 'response.output_text.done',
        item_id: 'msg1',
        content_index: 0,
        text: 'changed',
      },
    ],
    [
      { type: 'response.completed', response: response() },
      { type: 'response.completed', response: response([text('changed')]) },
    ],
    [{ type: 'response.output_text.delta', delta: 'missing-id' }],
    [
      {
        type: 'response.completed',
        response: response([{ type: 'unknown_tool', id: 'unknown' }]),
      },
    ],
  ])('fails closed for malformed, failed, unknown, truncated or conflicting streams %#', async (...args) => {
    const events = args.flat();
    const usage = vi.fn();
    const baseUrl = await server((_req, res) => sse(res, events));
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: usage,
    });
    await expect(ai.chat(messages, { stream: true })).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
    });
    expect(usage).not.toHaveBeenCalled();
  });

  it.each([
    { stop: ['end'] },
    { n: 1 },
    { seed: 3 },
    { frequencyPenalty: 0 },
    { presencePenalty: 0 },
    { responseSchema: '{}' },
    { chatTemplateKwargs: { enable_thinking: false } },
    { reasoning: { maxTokens: 10 } },
    { reasoning: { includeThoughts: true } },
    { toolChoice: 'auto' },
  ])('rejects unsupported options before send: %j', async (options) => {
    const hit = vi.fn();
    const baseUrl = await server((_req, res) => {
      hit();
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(
      ai.chat(messages, options as Parameters<typeof ai.chat>[1]),
    ).rejects.toMatchObject({ code: 'AI_UNSUPPORTED_OPTION' });
    expect(hit).not.toHaveBeenCalled();
  });

  it.each([
    [
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'secret-image' } }],
      },
    ],
    [{ role: 'user', content: 'hi', cacheHint: true }],
    [{ role: 'function', content: 'result', name: 'f' }],
    [{ role: 'tool', content: 'orphan', tool_call_id: 'missing' }],
  ])('rejects unsupported message semantics before send %#', async (...args) => {
    const hit = vi.fn();
    const baseUrl = await server((_req, res) => {
      hit();
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(args.flat() as AIMessage[])).rejects.toMatchObject({
      code: 'AI_UNSUPPORTED_OPTION',
    });
    expect(hit).not.toHaveBeenCalled();
  });

  it('rejects invalid mode/provider selections at runtime', async () => {
    await expect(
      getAI({ type: 'openai', api: 'invalid' } as Parameters<typeof getAI>[0]),
    ).rejects.toMatchObject({ code: 'AI_UNSUPPORTED_OPTION' });
    await expect(
      getAI({ type: 'ollama', api: 'responses' }),
    ).rejects.toMatchObject({ code: 'AI_UNSUPPORTED_OPTION' });
    expect(() => new OpenAIProvider({ api: 'invalid' as 'responses' })).toThrow(
      'Unsupported inference API',
    );
  });

  it('does not retain history across independent requests', async () => {
    const bodies: Record<string, any>[] = [];
    const baseUrl = await server((_req, res, body) => {
      bodies.push(body);
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await ai.chat([{ role: 'user', content: 'tenant A secret' }]);
    await ai.chat([{ role: 'user', content: 'tenant B' }]);
    expect(JSON.stringify(bodies[1])).not.toContain('tenant A');
    expect(bodies[1].input).toEqual([{ role: 'user', content: 'tenant B' }]);
  });

  it.each([
    undefined,
    { input_tokens: 'bad', output_tokens: 3 },
    {
      input_tokens: 2,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: 8 },
    },
  ])('emits exactly one usage part for absent/malformed usage %#', async (usage) => {
    const onUsage = vi.fn();
    const baseUrl = await server((_req, res) =>
      json(res, { ...response(), usage }),
    );
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage,
    });
    const reply = await ai.chat(messages);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(reply.usageParts).toBeDefined();
    if (!usage) expect(reply.usage).toBeUndefined();
    else expect(onUsage.mock.calls[0][0].part.uncounted).toBe(true);
  });

  it('sanitizes upstream errors and never logs prompts/provider payloads', async () => {
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    const baseUrl = await server((_req, res) => {
      res.statusCode = 500;
      json(res, {
        error: { message: 'secret-provider-payload secret-key secret-prompt' },
      });
    });
    const ai = await getAI({ api: 'responses', apiKey: 'secret-key', baseUrl });
    await expect(
      ai.chat([{ role: 'user', content: 'secret-prompt' }]),
    ).rejects.toMatchObject({
      code: 'API_ERROR',
      message: 'Responses request failed',
    });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it.each([
    401, 429, 413,
  ])('preserves typed HTTP failure %s with sanitized errors', async (status) => {
    const baseUrl = await server((_req, res) => {
      res.statusCode = status;
      res.setHeader('retry-after', '1');
      json(res, { error: { message: 'private raw payload' } });
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages)).rejects.toMatchObject({
      code:
        status === 401
          ? 'AUTH_ERROR'
          : status === 429
            ? 'RATE_LIMIT'
            : 'CONTEXT_LENGTH_EXCEEDED',
    });
  });

  it('rejects tools on the text-only stream interface', async () => {
    const hit = vi.fn();
    const baseUrl = await server((_req, res) => {
      hit();
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const consume = async () => {
      for await (const _ of ai.stream(messages, {
        tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
      })) {
      }
    };
    await expect(consume()).rejects.toMatchObject({
      code: 'AI_UNSUPPORTED_OPTION',
    });
    expect(hit).not.toHaveBeenCalled();
  });

  it('forwards cancellation and rejects an aborted partial reply', async () => {
    const controller = new AbortController();
    let hit!: () => void;
    const received = new Promise<void>((resolve) => {
      hit = resolve;
    });
    const baseUrl = await server((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg1', content_index: 0, delta: 'partial' })}\n\n`,
      );
      hit();
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const pending = ai.chat(messages, {
      stream: true,
      signal: controller.signal,
    });
    await received;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'AI_ABORTED' });
  });

  it('closes the HTTP stream when the consumer returns early without emitting success usage', async () => {
    const usage = vi.fn();
    let close!: () => void;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const baseUrl = await server((_req, res) => {
      res.on('close', close);
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg1', content_index: 0, delta: 'partial' })}\n\n`,
      );
    });
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: usage,
    });
    for await (const _ of ai.stream(messages)) break;
    await closed;
    expect(usage).not.toHaveBeenCalled();
  });
  it('completes two streamed tool requests with stable IDs', async () => {
    let rounds = 0;
    const bodies: Record<string, any>[] = [];
    const call = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'stable',
      name: 'lookup',
      arguments: '{"q":"x"}',
      status: 'completed',
    };
    const baseUrl = await server((_req, res, body) => {
      bodies.push(body);
      rounds++;
      sse(res, [
        {
          type: 'response.completed',
          response: response(rounds === 1 ? [call] : [text('answer')]),
        },
      ]);
    });
    const ai = await getAI({
      type: 'bifrost',
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      defaultModel: 'openai/model',
    });
    const first = await ai.chat(messages, {
      stream: true,
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', parameters: { type: 'object' } },
        },
      ],
    });
    const second = await ai.chat(
      [
        ...messages,
        {
          role: 'assistant',
          content: first.content,
          tool_calls: first.toolCalls,
        },
        { role: 'tool', tool_call_id: 'stable', content: 'found' },
      ],
      { stream: true },
    );
    expect(second.content).toBe('answer');
    expect(bodies[1].input).toContainEqual({
      type: 'function_call_output',
      call_id: 'stable',
      output: 'found',
    });
  });

  it('maps validated reasoning summary events without leaking them into visible text', async () => {
    const item = {
      type: 'reasoning',
      id: 'reason1',
      status: 'completed',
      summary: [{ type: 'summary_text', text: 'considered' }],
    };
    const onReasoning = vi.fn();
    const baseUrl = await server((_req, res) =>
      sse(res, [
        {
          type: 'response.reasoning_summary_part.added',
          item_id: 'reason1',
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        },
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'reason1',
          summary_index: 0,
          delta: 'considered',
        },
        {
          type: 'response.reasoning_summary_text.done',
          item_id: 'reason1',
          summary_index: 0,
          text: 'considered',
        },
        {
          type: 'response.reasoning_summary_part.done',
          item_id: 'reason1',
          summary_index: 0,
          part: item.summary[0],
        },
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: response([item, text()]) },
      ]),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const reply = await ai.chat(messages, { stream: true, onReasoning });
    expect(reply).toMatchObject({ content: 'hello', reasoning: 'considered' });
    expect(onReasoning).toHaveBeenCalledExactlyOnceWith('considered');
  });

  it('reports partial reasoning diagnostically on failure', async () => {
    const onReasoning = vi.fn();
    const baseUrl = await server((_req, res) =>
      sse(res, [
        {
          type: 'response.reasoning_summary_text.delta',
          item_id: 'r',
          summary_index: 0,
          delta: 'partial thought',
        },
      ]),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(
      ai.chat(messages, { stream: true, onReasoning }),
    ).rejects.toMatchObject({ code: 'AI_INVALID_RESPONSE' });
    expect(onReasoning).toHaveBeenCalledExactlyOnceWith('partial thought');
  });

  it('rejects changed call identity from added to completed', async () => {
    const call = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'first',
      name: 'f',
      arguments: '{}',
      status: 'completed',
    };
    const baseUrl = await server((_req, res) =>
      sse(res, [
        {
          type: 'response.output_item.added',
          item: { ...call, status: 'in_progress' },
        },
        {
          type: 'response.completed',
          response: response([{ ...call, call_id: 'changed' }]),
        },
      ]),
    );
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages, { stream: true })).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
    });
  });

  it.each([
    {
      status: 'incomplete',
      output: [text()],
      incomplete_details: { reason: 'max_output_tokens' },
    },
    { status: 'incomplete', output: [text()] },
    { status: 'failed', output: [text()] },
    {
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'unknown', text: 'x' }],
        },
      ],
    },
    {
      status: 'completed',
      output: [
        { type: 'function_call', call_id: 'c', name: 'f', arguments: '[]' },
      ],
    },
  ])('fails closed for invalid nonstream responses %#', async (raw) => {
    const baseUrl = await server((_req, res) => json(res, raw));
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages)).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
    });
  });

  it('rejects malformed SSE JSON without exposing it', async () => {
    const logged = vi.spyOn(console, 'error');
    const baseUrl = await server((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: secret-invalid-json\n\n');
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages, { stream: true })).rejects.toMatchObject({
      message: 'Invalid or incomplete Responses reply',
      code: 'AI_INVALID_RESPONSE',
    });
    expect(logged).not.toHaveBeenCalled();
  });

  it('times out a response before headers with no success usage', async () => {
    const usage = vi.fn();
    const baseUrl = await server(() => {});
    const ai = await getAI({
      api: 'responses',
      apiKey: 'key',
      baseUrl,
      onUsage: usage,
    });
    await expect(ai.chat(messages, { timeout: 30 })).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
    });
    expect(usage).not.toHaveBeenCalled();
  });

  it('honors an already-aborted caller without sending', async () => {
    const hit = vi.fn();
    const baseUrl = await server((_req, res) => {
      hit();
      json(res, response());
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    const controller = new AbortController();
    controller.abort();
    await expect(
      ai.chat(messages, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'AI_ABORTED' });
    expect(hit).not.toHaveBeenCalled();
  });
  it('rejects an unknown named SSE event with a static error and no provider payload logging', async () => {
    const logged = vi.spyOn(console, 'error');
    const baseUrl = await server((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('event: unknown.fixture\ndata: benign malformed fixture\n\n');
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    await expect(ai.chat(messages, { stream: true })).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
      message: 'Invalid or incomplete Responses reply',
    });
    expect(logged).not.toHaveBeenCalled();
  });
  it('validates a matching named completion event and terminal sentinel', async () => {
    const baseUrl = await server((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: response() })}\n\ndata: [DONE]\n\n`,
      );
    });
    const ai = await getAI({ api: 'responses', apiKey: 'key', baseUrl });
    expect((await ai.chat(messages, { stream: true })).content).toBe('hello');
  });
  it('fails explicitly when Responses is requested on the legacy OpenAI client', () => {
    expect(() => new AIClient({ api: 'responses' })).toThrow('Use getAI()');
    expect(() => new OpenAIClient({ api: 'responses', apiKey: 'key' })).toThrow(
      'Use getAI()',
    );
  });
  it('preserves Bifrost root URL normalization through its supported /openai/responses alias', async () => {
    let path: string | undefined;
    const baseUrl = await server((req, res) => {
      path = req.url;
      json(res, response());
    });
    const ai = await getAI({
      type: 'bifrost',
      api: 'responses',
      apiKey: 'key',
      baseUrl: baseUrl.replace(/\/v1$/, ''),
      defaultModel: 'test',
    });
    expect((await ai.chat(messages)).content).toBe('hello');
    expect(path).toBe('/openai/responses');
  });
});
