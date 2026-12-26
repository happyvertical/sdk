import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_PROVIDER_TYPES,
  AIError,
  AuthenticationError,
  getAI,
  RateLimitError,
  SmrtDualProvider,
} from './index';
import type { DecisionRequest, SmrtDualOptions } from './shared/types';

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

const SAMPLE_ARBITRATED_CHAT = {
  id: 'chatcmpl-test-arb',
  object: 'chat.completion',
  created: 1700000000,
  model: 'mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content:
          'Arbitrated resolution: honor both constraints via phased rollout.',
      },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 140,
    completion_tokens: 32,
    total_tokens: 172,
  },
  stereotax: {
    quorum_hex: '0xE9E',
    probs: [0.93, 0.61, 0.91],
    arbitrated: true,
    cascade_trace: {
      exited_early: false,
      bouncer_layer: 12,
      bouncer_probs: [0.88, 0.55, 0.85],
      bouncer_arbitrate: true,
      borderline_escalated: false,
      verifier_layer: 24,
      verifier_probs: [0.93, 0.61, 0.91],
      verifier_arbitrate: true,
      false_alarm_cancelled: false,
      stage1_ms: 4.2,
      stage2_ms: 7.8,
    },
    clerk_docket: 'Rule A conflicts with Rule B on latency SLA.',
  },
};

const SAMPLE_RAW_CHAT = {
  id: 'chatcmpl-test-raw',
  object: 'chat.completion',
  created: 1700000001,
  model: 'mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: 'Direct raw answer.',
      },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 45,
    completion_tokens: 10,
    total_tokens: 55,
  },
  stereotax: {
    quorum_hex: '0x101',
    probs: [0.08, 0.02, 0.07],
    arbitrated: false,
    cascade_trace: {
      exited_early: true,
      bouncer_layer: 12,
      bouncer_probs: [0.08, 0.02, 0.07],
      bouncer_arbitrate: false,
      borderline_escalated: false,
      verifier_layer: 24,
      verifier_probs: null,
      verifier_arbitrate: null,
      false_alarm_cancelled: false,
      stage1_ms: 3.1,
      stage2_ms: 0.0,
    },
    clerk_docket: null,
  },
};

const SAMPLE_CASCADE_DECIDE = {
  source: 'cascade',
  probs: [0.92, 0.74, 0.89],
  nibbles: [14, 11, 13],
  quorum_hex: '0xEBD',
  arbitrate: true,
  latency_ms: 11.4,
  cascade_trace: {
    exited_early: false,
    bouncer_layer: 12,
    bouncer_probs: [0.85, 0.62, 0.81],
    bouncer_arbitrate: true,
    borderline_escalated: false,
    verifier_layer: 24,
    verifier_probs: [0.92, 0.74, 0.89],
    verifier_arbitrate: true,
    false_alarm_cancelled: false,
    stage1_ms: 4.1,
    stage2_ms: 7.3,
  },
};

const SAMPLE_JEV_DECIDE = {
  source: 'shared_kv_jev',
  probs: [0.9412, 0.1204],
  nibbles: null,
  quorum_hex: null,
  arbitrate: null,
  latency_ms: 38.5,
  breakdown: [
    {
      question: 'Does the message request a refund?',
      p_yes_when_A: 0.95,
      p_yes_when_B: 0.93,
      debiased_p_yes: 0.9412,
      bias_swing: 0.02,
      flip1_logits: { A: 4.1, B: 1.1 },
      flip2_logits: { A: 1.2, B: 3.9 },
    },
    {
      question: 'Is there a legal threat?',
      p_yes_when_A: 0.14,
      p_yes_when_B: 0.1,
      debiased_p_yes: 0.1204,
      bias_swing: 0.04,
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SmrtDualProvider unit tests', () => {
  it('registers smrt-dual in AI_PROVIDER_TYPES and instantiates via getAI()', async () => {
    expect(AI_PROVIDER_TYPES).toContain('smrt-dual');
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(SAMPLE_RAW_CHAT));
    const ai = await getAI({
      type: 'smrt-dual',
      baseUrl: 'http://127.0.0.1:8787',
      fetch: fetchMock,
    } satisfies SmrtDualOptions);

    const caps = await ai.getCapabilities();
    expect(caps.chat).toBe(true);
    expect(caps.completion).toBe(true);
    expect(caps.streaming).toBe(true);
    expect(caps.functions).toBe(true);
    expect(caps.decisions).toBe(true);
    expect(caps.embeddings).toBe(false);
    expect(await ai.countTokens('12345678')).toBe(2);

    const reply = await ai.chat([{ role: 'user', content: 'hi' }]);
    expect(reply.content).toBe('Direct raw answer.');
    expect(reply.stereotax?.quorumHex).toBe('0x101');
  });

  it('sends stereotax mode for auto_clerk_arbitrator vs raw and maps response.stereotax', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(SAMPLE_ARBITRATED_CHAT))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_RAW_CHAT));

    const provider = new SmrtDualProvider({
      type: 'smrt-dual',
      baseUrl: 'http://127.0.0.1:8787/v1/',
      apiKey: 'local-token',
      defaultSensorMode: 'auto_clerk_arbitrator',
      fetch: fetchMock,
    });

    const arb = await provider.chat([
      {
        role: 'user',
        content: 'Must ship today AND pass 100% security audit.',
      },
    ]);
    const [url1, init1] = fetchMock.mock.calls[0];
    expect(url1).toBe('http://127.0.0.1:8787/v1/chat/completions');
    expect((init1.headers as Record<string, string>).Authorization).toBe(
      'Bearer local-token',
    );
    expect(JSON.parse(init1.body as string).stereotax).toEqual({
      mode: 'auto_clerk_arbitrator',
    });
    expect(arb.content).toContain('Arbitrated resolution');
    expect(arb.usage).toEqual({
      promptTokens: 140,
      completionTokens: 32,
      totalTokens: 172,
    });
    expect(arb.stereotax).toEqual({
      quorumHex: '0xE9E',
      probs: [0.93, 0.61, 0.91],
      arbitrated: true,
      clerkDocket: 'Rule A conflicts with Rule B on latency SLA.',
      cascadeTrace: {
        exitedEarly: false,
        bouncerLayer: 12,
        bouncerProbs: [0.88, 0.55, 0.85],
        bouncerArbitrate: true,
        borderlineEscalated: false,
        verifierLayer: 24,
        verifierProbs: [0.93, 0.61, 0.91],
        verifierArbitrate: true,
        falseAlarmCancelled: false,
        stage1Ms: 4.2,
        stage2Ms: 7.8,
      },
    });

    const raw = await provider.chat([{ role: 'user', content: '2+2?' }], {
      stereotax: { mode: 'raw' },
    });
    const [, init2] = fetchMock.mock.calls[1];
    expect(JSON.parse(init2.body as string).stereotax).toEqual({ mode: 'raw' });
    expect(raw.stereotax?.arbitrated).toBe(false);
    expect(raw.stereotax?.quorumHex).toBe('0x101');
    expect(raw.stereotax?.cascadeTrace?.exitedEarly).toBe(true);
    expect(raw.stereotax?.clerkDocket).toBeNull();
  });

  it('delegates complete() and message() through chat()', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(SAMPLE_RAW_CHAT))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_RAW_CHAT));

    const provider = new SmrtDualProvider({
      type: 'smrt-dual',
      fetch: fetchMock,
    });

    const completed = await provider.complete('Complete this');
    expect(completed.content).toBe('Direct raw answer.');
    expect(
      JSON.parse(fetchMock.mock.calls[0][1].body as string).messages,
    ).toEqual([{ role: 'user', content: 'Complete this' }]);

    const msg = await provider.message('Follow up', {
      history: [{ role: 'user', content: 'First' }],
    });
    expect(msg).toBe('Direct raw answer.');
    expect(
      JSON.parse(fetchMock.mock.calls[1][1].body as string).messages,
    ).toEqual([
      { role: 'user', content: 'First' },
      { role: 'user', content: 'Follow up' },
    ]);
  });

  it('streams SSE chunks and also handles JSON fallback cleanly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          'data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
          'data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"content":"world!"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(jsonResponse(SAMPLE_RAW_CHAT));

    const provider = new SmrtDualProvider({
      type: 'smrt-dual',
      fetch: fetchMock,
    });

    const sseChunks: string[] = [];
    let finishReason: string | undefined;
    for await (const chunk of provider.stream(
      [{ role: 'user', content: 'hi' }],
      { onFinishReason: (r) => (finishReason = r) },
    )) {
      sseChunks.push(chunk);
    }
    expect(sseChunks).toEqual(['Hello ', 'world!']);
    expect(finishReason).toBe('stop');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).stream).toBe(
      true,
    );

    const fallbackChunks: string[] = [];
    for await (const chunk of provider.stream([
      { role: 'user', content: 'hi' },
    ])) {
      fallbackChunks.push(chunk);
    }
    expect(fallbackChunks).toEqual(['Direct raw answer.']);
  });

  it('supports decideQuorum() for fast cascade and live JEV', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(SAMPLE_CASCADE_DECIDE))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_JEV_DECIDE));

    const provider = new SmrtDualProvider({
      type: 'smrt-dual',
      fetch: fetchMock,
    });

    const cascade = await provider.decideQuorum(
      'Ship today or never ship, zero bugs allowed.',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      input: 'Ship today or never ship, zero bugs allowed.',
    });
    expect(cascade.source).toBe('cascade');
    expect(cascade.quorumHex).toBe('0xEBD');
    expect(cascade.nibbles).toEqual([14, 11, 13]);
    expect(cascade.arbitrate).toBe(true);
    expect(cascade.latencyMs).toBe(11.4);
    expect(cascade.cascadeTrace?.verifierLayer).toBe(24);

    const jev = await provider.decideQuorum('Please refund my order.', [
      'Does the message request a refund?',
      'Is there a legal threat?',
    ]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      input: 'Please refund my order.',
      questions: [
        'Does the message request a refund?',
        'Is there a legal threat?',
      ],
    });
    expect(jev.source).toBe('shared_kv_jev');
    expect(jev.probs).toEqual([0.9412, 0.1204]);
    expect(jev.breakdown).toHaveLength(2);
    expect(jev.breakdown?.[0].debiasedPYes).toBe(0.9412);
    expect(jev.breakdown?.[0].pYesWhenA).toBe(0.95);
  });

  it('implements standard AIInterface.decide(DecisionRequest) for predicates', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(SAMPLE_JEV_DECIDE));
    const ai = await getAI({
      type: 'smrt-dual',
      fetch: fetchMock,
    });

    const request: DecisionRequest = {
      state: { ticket: 'Please refund my duplicate charge.' },
      questions: {
        refund: {
          type: 'predicate',
          instructions: 'Does the message request a refund?',
        },
        legal: {
          type: 'predicate',
          instructions: 'Is there a legal threat?',
        },
      },
    };

    const result = await ai.decide!(request);
    expect(result.provenance.provider).toBe('smrt-dual');
    expect(result.provenance.details?.source).toBe('shared_kv_jev');
    expect(result.answers).toEqual({
      refund: { type: 'predicate', probability: 0.9412 },
      legal: { type: 'predicate', probability: 0.1204 },
    });

    await expect(
      ai.decide!({
        state: 'hello',
        questions: {
          route: {
            type: 'choice',
            instructions: 'Pick one',
            criteria: { a: 'A', b: 'B' },
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'NOT_SUPPORTED', provider: 'smrt-dual' });
  });

  it('lists models, throws NOT_SUPPORTED on unsupported ops, and maps HTTP errors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          object: 'list',
          data: [
            {
              id: 'mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit',
              object: 'model',
              owned_by: 'stereotax',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '5' },
        }),
      )
      .mockResolvedValueOnce(new Response('model not loaded', { status: 503 }));

    const provider = new SmrtDualProvider({
      type: 'smrt-dual',
      fetch: fetchMock,
    });

    const models = await provider.getModels();
    expect(models).toHaveLength(1);
    expect(models[0].id).toBe('mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit');
    expect(models[0].capabilities).toContain('decisions');

    await expect(
      provider.chat([{ role: 'user', content: 'x' }]),
    ).rejects.toBeInstanceOf(AuthenticationError);
    await expect(
      provider.chat([{ role: 'user', content: 'x' }]),
    ).rejects.toBeInstanceOf(RateLimitError);
    await expect(
      provider.chat([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({
      code: 'API_ERROR',
      provider: 'smrt-dual',
      retryable: true,
    });

    await expect(provider.embed('hello')).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
      provider: 'smrt-dual',
    });
    await expect(provider.generateImage('sunset')).rejects.toBeInstanceOf(
      AIError,
    );
  });
});

describe('SmrtDualProvider in-process node:http integration', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it('round-trips chat, stream, decide, decideQuorum, and models against a real HTTP server', async () => {
    const receivedPaths: string[] = [];
    server = createServer(async (req, res) => {
      receivedPaths.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'smrt-dual-local', object: 'model', owned_by: 'stereotax' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const body = await readBody(req);
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'data: {"model":"smrt-dual-local","choices":[{"index":0,"delta":{"content":"chunk-1 "}}]}\n\n',
          );
          res.write(
            'data: {"model":"smrt-dual-local","choices":[{"index":0,"delta":{"content":"chunk-2"},"finish_reason":"stop"}]}\n\n',
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        const payload =
          body.stereotax?.mode === 'raw'
            ? SAMPLE_RAW_CHAT
            : SAMPLE_ARBITRATED_CHAT;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/decide') {
        const body = await readBody(req);
        const payload =
          Array.isArray(body.questions) && body.questions.length > 0
            ? SAMPLE_JEV_DECIDE
            : SAMPLE_CASCADE_DECIDE;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'not found' }));
    });

    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP address');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const ai = await getAI({
      type: 'smrt-dual',
      baseUrl,
      defaultSensorMode: 'auto_clerk_arbitrator',
    });

    const models = await ai.getModels();
    expect(models[0].id).toBe('smrt-dual-local');

    const chatRes = await ai.chat([
      { role: 'user', content: 'Conflicting deadlines!' },
    ]);
    expect(chatRes.stereotax?.arbitrated).toBe(true);
    expect(chatRes.stereotax?.quorumHex).toBe('0xE9E');

    const rawRes = await ai.chat([{ role: 'user', content: 'Simple query' }], {
      stereotax: { mode: 'raw' },
    });
    expect(rawRes.stereotax?.arbitrated).toBe(false);

    const streamed: string[] = [];
    for await (const chunk of ai.stream([
      { role: 'user', content: 'stream' },
    ])) {
      streamed.push(chunk);
    }
    expect(streamed.join('')).toBe('chunk-1 chunk-2');

    const direct = new SmrtDualProvider({ type: 'smrt-dual', baseUrl });
    const fast = await direct.decideQuorum('Conflict prompt');
    expect(fast.source).toBe('cascade');
    expect(fast.arbitrate).toBe(true);

    const standard = await ai.decide!({
      state: 'Please refund my duplicate charge.',
      questions: {
        refund: { type: 'predicate', instructions: 'Refund requested?' },
        legal: { type: 'predicate', instructions: 'Legal threat?' },
      },
    });
    expect(standard.answers.refund).toEqual({
      type: 'predicate',
      probability: 0.9412,
    });

    expect(receivedPaths).toEqual([
      'GET /v1/models',
      'POST /v1/chat/completions',
      'POST /v1/chat/completions',
      'POST /v1/chat/completions',
      'POST /v1/decide',
      'POST /v1/decide',
    ]);
  });
});
