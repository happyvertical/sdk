import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_PROVIDER_TYPES,
  type ComfyUIOptions,
  type ComfyUISettings,
  GenerationSubmitError,
  getAI,
} from './index';

function graph(kind: 'video' | 'image' = 'image'): ComfyUISettings {
  return {
    kind,
    workflow: {
      src: {
        class_type: 'Source',
        inputs: { text: '', seed: 0, picture: '', sound: '', model: 'small' },
      },
      out: { class_type: 'Save', inputs: { media: ['src', 0] } },
    },
    outputNode: 'out',
    bindings: [
      { node: 'src', input: 'text', source: 'prompt' },
      { node: 'src', input: 'seed', source: 'seed' },
    ],
    requiredChoices: [{ node: 'src', input: 'model', value: 'small' }],
  };
}
const baseUrl = 'http://localhost:8188/comfy';
const make = (options: Partial<ComfyUIOptions> = {}) =>
  getAI({
    type: 'comfyui',
    baseUrl,
    pollIntervalMs: 1,
    providerOptions: graph(),
    ...options,
  });
const accepted = { prompt_id: 'job-1', number: 2, node_errors: {} };
const pending = { queue_pending: [[1, 'job-1']], queue_running: [] };
const running = { queue_pending: [], queue_running: [[1, 'job-1']] };
const empty = { queue_pending: [], queue_running: [] };
const completed = { completed: true, status_str: 'success', messages: [] };
const history = (outputs: object, status: object = completed) => ({
  'job-1': { outputs, status },
});
const image = history({
  out: {
    images: [{ type: 'output', subfolder: 'set', filename: 'result.png' }],
  },
});
const video = history({
  out: { images: [{ type: 'output', filename: 'result.mp4' }] },
});
function replies(...items: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const item = items.shift();
    if (item instanceof Error) throw item;
    if (item === undefined) throw new Error('Unexpected fetch');
    return item instanceof Response ? item : Response.json(item);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
afterEach(() => vi.unstubAllGlobals());

describe('ComfyUI via getAI', () => {
  it('executes a real HTTP edit through the standalone client with named uploads and exact output selection', async () => {
    const paths: string[] = [];
    const auth: string[] = [];
    let prompt: unknown;
    let form = '';
    let download: Record<string, string> | undefined;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = Buffer.concat(chunks).toString();
      const url = new URL(req.url ?? '/', 'http://local');
      paths.push(url.pathname);
      auth.push(req.headers.authorization ?? '');
      switch (url.pathname) {
        case '/comfy/upload/image':
          form = data;
          return res.end(
            JSON.stringify({
              type: 'input',
              name: 'actual.png',
              subfolder: 'project',
            }),
          );
        case '/comfy/prompt':
          prompt = JSON.parse(data).prompt;
          return res.end(JSON.stringify(accepted));
        case '/comfy/history/job-1':
          return res.end(JSON.stringify(image));
        case '/comfy/view':
          download = Object.fromEntries(url.searchParams);
          res.setHeader('Content-Type', 'image/png');
          return res.end(Buffer.from('rendered'));
        default:
          res.writeHead(404);
          res.end();
      }
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const addr = server.address();
      if (!addr || typeof addr === 'string')
        throw new Error('Missing server address');
      const settings = graph();
      settings.bindings?.push({
        node: 'src',
        input: 'picture',
        source: 'imageInput',
        filename: 'start.png',
      });
      const ai = await make({
        baseUrl: 'http://127.0.0.1:' + addr.port + '/comfy/',
        username: 'test',
        password: 'test',
        providerOptions: settings,
      });
      const result = await ai.generateImage('hello', {
        imageInput: Buffer.from('sample'),
        seed: 7,
      });
      expect(result).toMatchObject({
        provider: 'comfyui',
        jobId: 'job-1',
        images: [{ mimeType: 'image/png', data: Buffer.from('rendered') }],
      });
      expect(download).toEqual({
        filename: 'result.png',
        subfolder: 'set',
        type: 'output',
      });
      expect(paths).toEqual([
        '/comfy/upload/image',
        '/comfy/prompt',
        '/comfy/history/job-1',
        '/comfy/view',
      ]);
      expect(form).toContain('filename="start.png"');
      expect(
        auth.every(
          (v) => v === 'Basic ' + Buffer.from('test:test').toString('base64'),
        ),
      ).toBe(true);
      expect(prompt).toMatchObject({
        src: {
          inputs: { text: 'hello', seed: 7, picture: 'project/actual.png' },
        },
      });
      expect(settings.workflow.src.inputs).toMatchObject({
        text: '',
        seed: 0,
        picture: '',
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
  it('offers only a fully available configured graph', async () => {
    expect(AI_PROVIDER_TYPES).toContain('comfyui');
    const catalog = {
      Source: { input: { required: { model: [['small']] } } },
      Save: { input: {} },
    };
    const mock = replies(
      catalog,
      {},
      { Source: catalog.Source },
      { ...catalog, Source: { input: { required: { model: [['large']] } } } },
      catalog,
    );
    const ai = await make();
    expect(await ai.getCapabilities()).toMatchObject({
      imageGeneration: true,
      videoGeneration: false,
    });
    for (let i = 0; i < 3; i++)
      expect((await ai.getCapabilities()).imageGeneration).toBe(false);
    const movie = await make({ providerOptions: graph('video') });
    expect(await movie.validateVideoGenerationAccess()).toBe(true);
    expect(
      mock.mock.calls.every(([url]) => String(url).endsWith('/object_info')),
    ).toBe(true);
    expect(
      (await (await make({ providerOptions: undefined })).getCapabilities())
        .imageGeneration,
    ).toBe(false);
    await expect(ai.chat([])).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
    });
  });
  it('uploads bytes and local audio, and resumes a serialized video handle with no graph or credentials', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'comfy-'));
    try {
      const path = join(dir, 'clip.wav');
      await writeFile(path, 'clip');
      const settings = graph('video');
      settings.bindings?.push(
        {
          source: 'referenceImages',
          index: 0,
          node: 'src',
          input: 'picture',
          filename: 'p.png',
        },
        {
          source: 'referenceMedia',
          index: 0,
          node: 'src',
          input: 'sound',
          filename: 's.wav',
        },
      );
      const mock = replies(
        { name: 'face.png', type: 'input' },
        { name: 'voice.wav', type: 'input' },
        accepted,
        {},
        pending,
        {},
        running,
        {},
        empty,
        video,
        new Response('clip'),
      );
      const ai = await make({ password: 'test-only', username: 'operator' });
      const job = await ai.submitVideoGenerationJob({
        providerOptions: settings,
        prompt: 'private prompt',
        referenceImages: [{ image: Buffer.from('png') }],
        referenceMedia: [{ type: 'audio', filePath: path }],
      });
      expect(
        JSON.parse(String(mock.mock.calls[2][1]?.body)).prompt.src.inputs,
      ).toMatchObject({ picture: 'face.png', sound: 'voice.wav' });
      expect(JSON.stringify(job)).not.toMatch(
        /private prompt|test-only|workflow":|voice.wav/,
      );
      const resumed = await make({ providerOptions: undefined });
      const copy = JSON.parse(JSON.stringify(job));
      expect((await resumed.getVideoGenerationJob(copy)).status).toBe('queued');
      expect((await resumed.getVideoGenerationJob(copy)).status).toBe(
        'running',
      );
      expect(await resumed.fetchVideoGenerationResult(copy)).toMatchObject({
        data: Buffer.from('clip'),
        mimeType: 'video/mp4',
        provider: 'comfyui',
      });
      await expect(
        resumed.cancelVideoGenerationJob({ ...copy, provider: 'other' }),
      ).rejects.toThrow('Invalid');
      await expect(
        (await make({ baseUrl: 'http://other.test' })).getVideoGenerationJob(
          copy,
        ),
      ).rejects.toThrow('Invalid');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('recovers from a failed read and reports progress without repeating the submit', async () => {
    const mock = replies(
      accepted,
      new Response(null, { status: 502 }),
      {},
      pending,
      {},
      running,
      image,
      new Response('png'),
    );
    const progress = vi.fn();
    const ai = await make();
    const result = await ai.generateImage('go', {
      outputFormat: 'base64',
      onProgress: progress,
    });
    expect(result.images[0].data).toBe(Buffer.from('png').toString('base64'));
    expect(progress.mock.calls.map(([p]) => p.status)).toEqual([
      'queued',
      'running',
    ]);
    expect(
      mock.mock.calls.filter(([url]) => String(url).endsWith('/prompt')),
    ).toHaveLength(1);
  });
  it.each([
    [400, 'GENERATION_REFUSED'],
    [429, 'GENERATION_REFUSED'],
    [408, 'GENERATION_UNCERTAIN'],
    [502, 'GENERATION_UNCERTAIN'],
    [200, 'GENERATION_UNCERTAIN'],
  ])('classifies HTTP %s without retry', async (status, code) => {
    const mock = replies(
      Response.json({ node_errors: { x: 'bad' } }, { status: Number(status) }),
    );
    const ai = await make();
    await expect(ai.generateImage('hello')).rejects.toMatchObject({ code });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('does not turn an uncertain network failure into a refusal', async () => {
    const mock = replies(new TypeError('lost'));
    const ai = await make({ providerOptions: graph('video') });
    await expect(
      ai.submitVideoGenerationJob({ prompt: 'go' }),
    ).rejects.toMatchObject({ code: 'GENERATION_UNCERTAIN' });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('fails closed on bad bindings, missing references and an untrusted URL loader', async () => {
    const mock = replies();
    const ai = await make();
    await expect(ai.generateImage('go', { steps: 9 })).rejects.toMatchObject({
      code: 'GENERATION_REFUSED',
    });
    const settings = graph();
    settings.bindings?.push({
      source: 'imageInput',
      node: 'src',
      input: 'picture',
      filename: 'x.png',
    });
    await expect(
      ai.generateImage('go', { providerOptions: settings }),
    ).rejects.toThrow('Missing');
    await expect(
      ai.generateImage('go', {
        providerOptions: settings,
        imageInput: 'http://outside.test/img',
      }),
    ).rejects.toThrow('loadReferenceUrl');
    await expect(
      ai.generateImage('go', {
        providerOptions: { ...settings, outputNode: 'bad' },
      }),
    ).rejects.toThrow('output node');
    expect(mock).not.toHaveBeenCalled();
  });
  it('keeps the accepted job distinct from a failed progress callback and only deletes that ID', async () => {
    const mock = replies(
      accepted,
      {},
      pending,
      pending,
      new Response(null),
      empty,
      {},
    );
    const ai = await make();
    await expect(
      ai.generateImage('go', {
        onProgress: () => {
          throw new GenerationSubmitError(
            'other',
            'GENERATION_REFUSED',
            'other',
          );
        },
      }),
    ).rejects.toMatchObject({ code: 'COMFYUI_PROGRESS_ERROR' });
    expect(JSON.parse(String(mock.mock.calls[4][1]?.body))).toEqual({
      delete: ['job-1'],
    });
  });
  it('aborting mid-submit reads the late job ID and removes only that prompt', async () => {
    const controller = new AbortController();
    const mock = replies(pending, new Response(null), empty, {});
    mock.mockImplementationOnce(async (_, init) => {
      controller.abort();
      expect(init?.signal?.aborted).toBe(false);
      return Response.json(accepted);
    });
    const ai = await make();
    await expect(
      ai.generateImage('go', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mock.mock.calls[2][1]?.body).toBe(
      JSON.stringify({ delete: ['job-1'] }),
    );
  });
  it('keeps a lost submit acknowledgement uncertain even after abort', async () => {
    const controller = new AbortController();
    const mock = replies();
    mock.mockImplementationOnce(async () => {
      controller.abort();
      throw new TypeError('connection closed');
    });
    const ai = await make();
    await expect(
      ai.generateImage('go', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'GENERATION_UNCERTAIN' });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('rejects cancellation if the prompt finished during queue deletion', async () => {
    replies(
      accepted,
      pending,
      new Response(null),
      empty,
      video,
      video,
      new Response('clip'),
    );
    const ai = await make({ providerOptions: graph('video') });
    const job = await ai.submitVideoGenerationJob({});
    await expect(ai.cancelVideoGenerationJob(job)).rejects.toMatchObject({
      code: 'COMFYUI_CANCEL_FAILED',
    });
    expect((await ai.getVideoGenerationJob(job)).status).toBe('succeeded');
  });
  it('records a confirmed removal on the resumable handle, but never infers cancellation from a missing job', async () => {
    const mock = replies(
      accepted,
      pending,
      new Response(null),
      empty,
      {},
      {},
      empty,
      {},
    );
    const ai = await make({ providerOptions: graph('video') });
    const job = await ai.submitVideoGenerationJob({});
    const stale = structuredClone(job);
    await ai.cancelVideoGenerationJob(job);
    const resumed = await make();
    const saved = JSON.parse(JSON.stringify(job));
    await expect(resumed.getVideoGenerationJob(saved)).resolves.toEqual({
      status: 'cancelled',
    });
    expect(mock).toHaveBeenCalledTimes(5);
    await expect(resumed.getVideoGenerationJob(stale)).rejects.toMatchObject({
      code: 'COMFYUI_MISSING',
    });
  });
  it('rejects immutable handles before attempting queue removal', async () => {
    const mock = replies(accepted, pending, new Response(null), empty, {});
    const ai = await make({ providerOptions: graph('video') });
    const job = Object.freeze(await ai.submitVideoGenerationJob({}));
    await expect(ai.cancelVideoGenerationJob(job)).rejects.toMatchObject({
      code: 'COMFYUI_CANCEL_FAILED',
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });
  it('exposes the acknowledged video job if abort arrives after rendering starts', async () => {
    const controller = new AbortController();
    const mock = replies(running, video, new Response('clip'));
    mock.mockImplementationOnce(async () => {
      controller.abort();
      return Response.json(accepted);
    });
    const ai = await make({ providerOptions: graph('video') });
    const error = await ai
      .submitVideoGenerationJob({ signal: controller.signal })
      .catch((e) => e);
    expect(error).toMatchObject({
      name: 'ComfyUICancellationError',
      code: 'COMFYUI_CANCEL_FAILED',
      job: { jobId: 'job-1' },
    });
    const resumed = await make();
    await expect(
      resumed.getVideoGenerationJob(JSON.parse(JSON.stringify(error.job))),
    ).resolves.toMatchObject({ status: 'succeeded' });
  });
  it('honors the request timeout over the client default for upload, submit, poll and download', async () => {
    const settings = graph();
    settings.bindings?.push({
      source: 'imageInput',
      node: 'src',
      input: 'picture',
      filename: 'input.png',
    });
    const mock = replies(
      { name: 'input.png', type: 'input' },
      accepted,
      image,
      new Response('png'),
    );
    const ai = await make({ timeout: 5, providerOptions: settings });
    await ai.generateImage('go', {
      timeout: 2000,
      imageInput: Buffer.from('png'),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mock.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
  it('never sends a global interrupt when a queued prompt has already started', async () => {
    const mock = replies(accepted, pending, new Response(null), running);
    const ai = await make({ providerOptions: graph('video') });
    const job = await ai.submitVideoGenerationJob({});
    await expect(ai.cancelVideoGenerationJob(job)).rejects.toMatchObject({
      code: 'COMFYUI_CANCEL_FAILED',
    });
    expect(mock.mock.calls.map(([url]) => url)).toEqual([
      baseUrl + '/prompt',
      baseUrl + '/queue',
      baseUrl + '/queue',
      baseUrl + '/queue',
    ]);
  });
  it('distinguishes execution errors and interruptions from missing output', async () => {
    replies(
      accepted,
      history({}, { messages: [['execution_error', {}]] }),
      history({}, { messages: [['execution_interrupted', {}]] }),
      image,
    );
    const ai = await make({ providerOptions: graph('video') });
    const job = await ai.submitVideoGenerationJob({});
    expect((await ai.getVideoGenerationJob(job)).status).toBe('failed');
    expect((await ai.getVideoGenerationJob(job)).status).toBe('cancelled');
    await expect(ai.getVideoGenerationJob(job)).rejects.toMatchObject({
      code: 'COMFYUI_NO_RESULT',
    });
  });
  it('bounds a stalled progress callback with the request deadline', async () => {
    const mock = replies(accepted, {}, running, running);
    const ai = await make();
    await expect(
      ai.generateImage('go', {
        timeout: 100,
        onProgress: () => new Promise(() => {}),
      }),
    ).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    expect(mock).toHaveBeenCalledTimes(4);
  });

  it('keeps output provenance and refuses to use a partial history as success', async () => {
    const mock = replies(accepted, image, new Response('out'), accepted, {
      'job-1': {
        ...image['job-1'],
        prompt: [0, 'job-1', {}, { node_errors: { bad: ['failed'] } }],
      },
    });
    const ai = await make();
    const result = await ai.generateImage('first');
    expect(result.images[0].raw).toEqual({
      filename: 'result.png',
      subfolder: 'set',
      type: 'output',
    });
    await expect(ai.generateImage('second')).rejects.toMatchObject({
      code: 'COMFYUI_NODE_ERROR',
    });
    expect(mock).toHaveBeenCalledTimes(5);
  });

  it('does not report an accepted partial graph as a refusal', async () => {
    const mock = replies(
      { ...accepted, node_errors: { x: ['bad'] } },
      pending,
      new Response(null),
      empty,
      {},
    );
    const ai = await make();
    await expect(ai.generateImage('test')).rejects.toMatchObject({
      code: 'COMFYUI_PARTIAL',
    });
    expect(mock.mock.calls[2][1]?.body).toBe(
      JSON.stringify({ delete: ['job-1'] }),
    );
  });

  it('uses a persisted video deadline and never fetches the output of an expired job', async () => {
    const mock = replies(accepted, pending, new Response(null), empty, {});
    const ai = await make({ providerOptions: graph('video') });
    const job = await ai.submitVideoGenerationJob({ jobTimeoutMs: 5000 });
    const expired = { ...job, raw: { ...job.raw, deadline: Date.now() - 1 } };
    await expect(ai.getVideoGenerationJob(expired)).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
    });
    expect(mock.mock.calls.map(([url]) => url)).toEqual([
      baseUrl + '/prompt',
      baseUrl + '/queue',
      baseUrl + '/queue',
      baseUrl + '/queue',
      baseUrl + '/history/job-1',
    ]);
  });
});
