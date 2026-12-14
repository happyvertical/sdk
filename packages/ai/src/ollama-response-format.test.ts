import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAI } from './index';
import type { AIMessage, ChatOptions } from './shared/types';

const schema = {
  type: 'object',
  properties: {
    selection: { enum: ['alpha', 'beta'] },
    reasons: { type: 'array', items: { type: 'string' } },
  },
  required: ['selection', 'reasons'],
  additionalProperties: false,
};

const schemaFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'choose',
    description: 'Return a selection and reasons',
    schema,
    strict: true,
  },
} satisfies ChatOptions['responseFormat'];

const messages: AIMessage[] = [{ role: 'user', content: 'Choose an option.' }];
const content = '{"selection":"alpha","reasons":["first"]}';

describe('native Ollama response formats', () => {
  let server: Server;
  let baseUrl: string;
  let requests: Record<string, unknown>[];
  let rejectSchema: boolean;

  beforeEach(async () => {
    requests = [];
    rejectSchema = false;
    server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/api/chat') {
        response.writeHead(404).end();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);

      if (rejectSchema && typeof body.format === 'object') {
        response
          .writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'unsupported schema' }));
        return;
      }

      const result = {
        message: { role: 'assistant', content },
        done: true,
        done_reason: 'stop',
      };
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(
          [
            JSON.stringify({
              message: { role: 'assistant', content: content.slice(0, 10) },
              done: false,
            }),
            JSON.stringify({
              ...result,
              message: { ...result.message, content: content.slice(10) },
            }),
            '',
          ].join('\n'),
        );
      } else {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(result));
      }
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a loopback TCP server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  async function send(stream: boolean, options?: ChatOptions) {
    const ai = await getAI({
      type: 'ollama',
      baseUrl,
      defaultModel: 'fixture-model',
    });

    if (!stream) return (await ai.chat(messages, options)).content;
    let result = '';
    for await (const chunk of ai.stream(messages, options)) result += chunk;
    return result;
  }

  for (const stream of [false, true]) {
    describe(stream ? 'stream' : 'chat', () => {
      it.each<{
        label: string;
        responseFormat?: ChatOptions['responseFormat'];
        expectedFormat?: 'json' | typeof schema;
      }>([
        { label: 'omitted format' },
        { label: 'explicit text', responseFormat: { type: 'text' } },
        {
          label: 'JSON object',
          responseFormat: { type: 'json_object' },
          expectedFormat: 'json',
        },
        {
          label: 'JSON schema',
          responseFormat: schemaFormat,
          expectedFormat: schema,
        },
      ])('serializes $label on the native request', async ({
        responseFormat,
        expectedFormat,
      }) => {
        expect(
          await send(stream, responseFormat ? { responseFormat } : undefined),
        ).toBe(content);
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ stream, model: 'fixture-model' });
        if (expectedFormat === undefined) {
          expect(requests[0]).not.toHaveProperty('format');
        } else {
          expect(requests[0]?.format).toEqual(expectedFormat);
        }
      });

      it('surfaces rejection without retrying without the schema', async () => {
        rejectSchema = true;
        await expect(
          send(stream, { responseFormat: schemaFormat }),
        ).rejects.toMatchObject({ code: 'API_ERROR', provider: 'ollama' });
        expect(requests).toHaveLength(1);
        expect(requests[0]?.format).toEqual(schema);
      });
    });
  }

  it('advertises JSON schema transport for the native provider', async () => {
    const ai = await getAI({ type: 'ollama', baseUrl });
    await expect(ai.getCapabilities()).resolves.toMatchObject({
      jsonSchema: true,
    });
    expect(requests).toHaveLength(0);
  });

  it('reports that Ollama Cloud lacks native JSON schema output', async () => {
    const ai = await getAI({
      type: 'ollama',
      baseUrl: 'https://ollama.com/api',
    });
    await expect(ai.getCapabilities()).resolves.toMatchObject({
      jsonSchema: false,
    });
  });
});
