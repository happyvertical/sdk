import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_PROVIDER_TYPES,
  GenerationSubmitError,
  getAI,
  type ImageGenerationOptions,
  type SdServerOptions,
  type SdServerSettings,
} from './index';

const root = 'http://localhost:8368/prefix/sdcpp/v1';
const fetchMock = vi.fn<typeof fetch>();
const client = (options: Partial<SdServerOptions> = {}) =>
  getAI({
    type: 'sd-server',
    baseUrl: 'http://localhost:8368/prefix/',
    pollIntervalMs: 1,
    ...options,
  });
const accepted = { id: 'j/1', status: 'queued' };
const bytes = Buffer.from('output');
const encoded = bytes.toString('base64');
function reply(data: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(Response.json(data, { status }));
}
function body() {
  return JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
}
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sd-server via getAI', () => {
  it('probes live modes, exposes catalog IDs, and uses only advertised LoRA paths', async () => {
    expect(AI_PROVIDER_TYPES).toContain('sd-server');
    const ai = await client({ apiKey: 'test-key' });
    reply({
      files: [
        { id: 'u', name: 'base', category: 'diffusion_models' },
        {
          id: 'unused',
          name: 'style',
          category: 'loras',
          path: '/models/style',
        },
        {
          id: 'unused2',
          name: 'style',
          category: 'loras',
          path: '/other/style',
        },
        { id: 'hidden', name: 'hidden', category: 'loras' },
      ],
    });
    reply({ loras: [{ path: 'style' }, { path: 'external' }] });
    expect(await ai.getModels()).toMatchObject([
      { id: 'u', category: 'diffusion_models' },
      { id: 'style', path: '/models/style' },
      { id: 'external' },
    ]);
    reply({ supported_modes: ['img_gen'] });
    expect(await ai.getCapabilities()).toMatchObject({
      imageGeneration: true,
      videoGeneration: false,
    });
    reply({ supported_modes: ['vid_gen'] });
    expect(await ai.validateVideoGenerationAccess()).toBe(true);
    reply({});
    expect(await ai.validateVideoGenerationAccess()).toBe(false);
    reply({}, 401);
    await expect(ai.getModels()).rejects.toThrow('401');
    expect(fetchMock.mock.calls[0][0]).toBe(root + '/model-files');
    for (const [, init] of fetchMock.mock.calls)
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { Authorization: 'Bearer test-key' },
      });
    await expect(ai.chat([])).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED',
    });
  });

  it('probes a selectable recipe even when the current model is empty or different', async () => {
    const recipes = [
      { id: 'photo', defaults: { steps: 8 } },
      { id: 'movie', defaults: { video_frames: 24 } },
    ];
    for (const [defaultModel, imageGeneration, videoGeneration] of [
      ['photo', true, false],
      ['movie', false, true],
      ['missing', false, false],
    ] as const) {
      const ai = await client({ defaultModel });
      reply({
        generation_model_selection: true,
        supported_modes: defaultModel === 'movie' ? ['img_gen'] : [],
      });
      reply({ recipes });
      expect(await ai.getCapabilities()).toMatchObject({
        imageGeneration,
        videoGeneration,
      });
      expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/recipes');
    }
    const fixed = await client({ defaultModel: 'photo' });
    reply({ supported_modes: ['img_gen'] });
    expect((await fixed.getCapabilities()).imageGeneration).toBe(false);
    reply({ generation_model_selection: true });
    reply({ recipes: null });
    await expect(fixed.getCapabilities()).rejects.toThrow('recipe catalog');
  });

  it('uses the current model without submitting a synthetic recipe ID', async () => {
    const ai = await client({ defaultModel: '@current' });
    reply({ supported_modes: ['img_gen'] });
    expect((await ai.getCapabilities()).imageGeneration).toBe(true);
    reply(accepted);
    reply({
      ...accepted,
      status: 'completed',
      result: { images: [{ b64_json: encoded }] },
    });
    await ai.generateImage('x');
    reply(accepted);
    await ai.submitVideoGenerationJob({ model: '@current' });
    for (const index of [1, 3]) {
      expect(
        JSON.parse(String(fetchMock.mock.calls[index][1]?.body)),
      ).not.toHaveProperty('model');
    }
  });

  it('preserves a caller abort when the image ID arrives after the deadline', async () => {
    vi.useFakeTimers();
    const ai = await client();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return Response.json(accepted, { status: 202 });
    });
    reply({});
    const outcome = expect(
      ai.generateImage('x', { signal: controller.signal, timeout: 50 }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(101);
    await outcome;
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('waits for an in-flight image ID on abort and cancels without polling', async () => {
    const ai = await client();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      controller.abort();
      await Promise.resolve();
      init?.signal?.throwIfAborted();
      return Response.json(accepted, { status: 202 });
    });
    reply({});
    await expect(
      ai.generateImage('x', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      root + '/img_gen',
      root + '/jobs/j%2F1/cancel',
    ]);
  });

  it('does not authorize fallback on a refusal received after caller abort', async () => {
    const ai = await client();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async () => {
      controller.abort();
      return Response.json({}, { status: 400 });
    });
    await expect(
      ai.generateImage('x', { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds the wait for a lost submit response and keeps the outcome uncertain', async () => {
    vi.useFakeTimers();
    const ai = await client();
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      controller.abort();
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('lost response')),
          { once: true },
        );
      });
    });
    const result = expect(
      ai.generateImage('x', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'GENERATION_UNCERTAIN' });
    await vi.advanceTimersByTimeAsync(5001);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries transient image polls on the same handle without resubmitting', async () => {
    const ai = await client();
    reply(accepted);
    reply({}, 502);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    reply({
      ...accepted,
      status: 'completed',
      result: { images: [{ b64_json: encoded }] },
    });
    await expect(ai.generateImage('x')).resolves.toMatchObject({
      jobId: accepted.id,
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      root + '/img_gen',
      ...Array(3).fill(root + '/jobs/j%2F1'),
    ]);
  });

  it.each([
    [404, 1],
    [502, 8],
  ])('bounds status failures for HTTP %i', async (status, polls) => {
    const ai = await client();
    reply(accepted);
    for (let i = 0; i < polls; i++) reply({}, status);
    reply({});
    await expect(ai.generateImage('x')).rejects.toMatchObject({
      code: 'SD_SERVER_HTTP_' + status,
    });
    expect(fetchMock).toHaveBeenCalledTimes(polls + 2);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('keeps ordered edit references, settings and zero values and reports progress and usage', async () => {
    const onUsage = vi.fn();
    const onProgress = vi.fn();
    const ai = await client({
      onUsage,
      providerOptions: { models: { diffusion_model: 'u' } },
    });
    reply(accepted, 202);
    reply(accepted);
    reply({
      ...accepted,
      status: 'generating',
      progress: { stage: 'sampling', completed: 2, total: 8 },
    });
    reply({
      ...accepted,
      status: 'completed',
      result: { images: [{ b64_json: encoded }], output_format: 'png' },
    });
    const options: ImageGenerationOptions<SdServerSettings> = {
      model: 'recipe',
      size: '640x480',
      imageInput: Buffer.from('x'),
      seed: 0,
      negativePrompt: 'blur',
      steps: 8,
      editStrength: 0,
      referenceImages: [
        { image: Buffer.from('y') },
        { image: Buffer.from('z') },
      ],
      providerOptions: {
        sampleParams: { sample_method: 'euler', sample_steps: 5 },
        lora: [{ path: 'style', multiplier: 0.5, is_high_noise: true }],
      },
      onProgress,
    };
    expect(await ai.generateImage('scene', options)).toMatchObject({
      images: [{ data: bytes, mimeType: 'image/png' }],
      jobId: 'j/1',
      provider: 'sd-server',
      model: 'recipe',
    });
    expect(fetchMock.mock.calls[0][0]).toBe(root + '/img_gen');
    expect(fetchMock.mock.calls[0][1]?.headers).not.toHaveProperty(
      'Authorization',
    );
    expect(body()).toEqual({
      model: { recipe: 'recipe', models: { diffusion_model: 'u' } },
      width: 640,
      height: 480,
      prompt: 'scene',
      seed: 0,
      negative_prompt: 'blur',
      batch_count: 1,
      strength: 0,
      init_image: 'eA==',
      ref_images: ['eQ==', 'eg=='],
      sample_params: { sample_method: 'euler', sample_steps: 8 },
      lora: [{ path: 'style', multiplier: 0.5, is_high_noise: true }],
    });
    expect(onProgress.mock.calls).toMatchObject([
      [{ status: 'queued', jobId: 'j/1' }],
      [{ status: 'running', stage: 'sampling', progress: 25 }],
    ]);
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'sd-server',
        operation: 'generateImage',
      }),
    );
  });

  it('round trips a video handle and combines local files, bytes, URL references and frame roles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sdk-sd-'));
    try {
      const filePath = join(dir, 'sound.wav');
      await writeFile(filePath, 'a');
      const ai = await client({
        loadReferenceUrl: async () => Buffer.from('b'),
        apiKey: 'test-key',
      });
      reply(accepted, 202);
      const handle = await ai.submitVideoGenerationJob({
        prompt: 'p',
        width: 960,
        height: 544,
        fps: 24,
        frames: 49,
        seed: 1,
        steps: 5,
        negativePrompt: 'n',
        referenceImages: [
          { role: 'first_frame', image: bytes },
          { image: 'data:image/png;base64,eA==' },
        ],
        referenceMedia: [
          { type: 'audio', filePath },
          { type: 'video', data: new Uint8Array([99]) },
          { type: 'audio', url: 'https://example.com/audio' },
        ],
        providerOptions: { outputFormat: 'avi' },
      });
      expect(fetchMock.mock.calls[0][0]).toBe(root + '/vid_gen');
      expect(body()).toEqual({
        prompt: 'p',
        width: 960,
        height: 544,
        fps: 24,
        video_frames: 49,
        seed: 1,
        sample_params: { sample_steps: 5 },
        negative_prompt: 'n',
        init_image: encoded,
        ref_images: ['data:image/png;base64,eA=='],
        ref_audios: ['YQ==', 'Yg=='],
        ref_videos: ['Yw=='],
        output_format: 'avi',
      });
      expect(JSON.stringify(handle)).not.toContain('test-key');
      const resumed = JSON.parse(JSON.stringify(handle));
      const second = await client();
      reply({ ...accepted, status: 'loading_weights' });
      expect(await second.getVideoGenerationJob(resumed)).toMatchObject({
        status: 'running',
        rawStatus: 'loading_weights',
      });
      reply({
        ...accepted,
        status: 'generating',
        progress: { stage: 'decode' },
      });
      expect(await second.getVideoGenerationJob(resumed)).toMatchObject({
        status: 'running',
        stage: 'decode',
      });
      reply({
        ...accepted,
        status: 'completed',
        result: {
          b64_json: encoded,
          mime_type: 'video/x-msvideo',
          fps: 24,
          frame_count: 48,
        },
      });
      expect(await second.fetchVideoGenerationResult(resumed)).toEqual({
        provider: 'sd-server',
        data: bytes,
        mimeType: 'video/x-msvideo',
        durationSeconds: 2,
      });
      expect(fetchMock.mock.calls[1][0]).toBe(root + '/jobs/j%2F1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('submits caller-supplied scripts and reads inline video media', async () => {
    const ai = await client();
    reply(accepted);
    const dgl = {
      source: 'fixture',
      inputs: { ref: { type: 'bytes', value: encoded } },
    };
    const job = await ai.submitVideoGenerationJob({
      prompt: 'p',
      providerOptions: { dgl },
    });
    expect(fetchMock.mock.calls[0][0]).toBe(root + '/dgl/jobs');
    expect(body()).toEqual({
      source: dgl.source,
      inputs: { ...dgl.inputs, prompt: { type: 'string', value: 'p' } },
    });
    reply({
      ...accepted,
      status: 'completed',
      result: { media: [{ mime_type: 'video/webm', b64_json: encoded }] },
    });
    expect(await ai.getVideoGenerationJob(job)).toMatchObject({
      status: 'succeeded',
      result: { data: bytes, mimeType: 'video/webm' },
    });
  });

  it.each([
    [400, {}, 'GENERATION_REFUSED'],
    [401, {}, 'GENERATION_REFUSED'],
    [503, { code: 'model_not_loaded' }, 'GENERATION_REFUSED'],
    [503, {}, 'GENERATION_UNCERTAIN'],
    [504, {}, 'GENERATION_UNCERTAIN'],
    [408, {}, 'GENERATION_UNCERTAIN'],
    [202, {}, 'GENERATION_UNCERTAIN'],
  ] as const)('classifies submit HTTP %i with %j for both methods', async (status, data, code) => {
    const ai = await client({ maxRetries: 3 });
    reply(data, status);
    reply(data, status);
    await expect(ai.generateImage('x')).rejects.toMatchObject({ code });
    await expect(
      ai.submitVideoGenerationJob({ prompt: 'x' }),
    ).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ECONNREFUSED', 'GENERATION_REFUSED'],
    ['ECONNRESET', 'GENERATION_UNCERTAIN'],
  ])('never resubmits after %s', async (cause, code) => {
    const ai = await client({ rateLimit: { requestsPerMinute: 60 } });
    fetchMock.mockRejectedValueOnce(
      new Error('network', { cause: { code: cause } }),
    );
    await expect(ai.generateImage('p')).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects unsupported inputs before the POST and keeps Seevio HTTPS-only', async () => {
    const ai = await client();
    await expect(ai.generateImage('p', { width: 1 })).rejects.toMatchObject({
      code: 'GENERATION_REFUSED',
    });
    await expect(
      ai.generateImage('p', { editStrength: 2 }),
    ).rejects.toMatchObject({ code: 'GENERATION_REFUSED' });
    await expect(
      ai.submitVideoGenerationJob({
        referenceMedia: [{ type: 'audio', filePath: '/missing/file' }],
      }),
    ).rejects.toMatchObject({ code: 'GENERATION_REFUSED' });
    const seevio = await getAI({ type: 'seevio', apiKey: 'test-key' });
    await expect(
      seevio.submitVideoGenerationJob({
        prompt: 'hello',
        referenceMedia: [{ type: 'audio', data: bytes }],
      }),
    ).rejects.toThrow('HTTPS');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('distinguishes execution failure, cancellation and invalid results from submit failures', async () => {
    const ai = await client();
    reply(accepted);
    reply({
      ...accepted,
      status: 'failed',
      error: { message: 'execution error' },
    });
    await expect(ai.generateImage('p')).rejects.toMatchObject({
      code: 'SD_SERVER_JOB_FAILED',
    });
    reply(accepted);
    const job = await ai.submitVideoGenerationJob({});
    reply({
      ...accepted,
      status: 'failed',
      error: { message: 'execution error' },
    });
    expect(await ai.getVideoGenerationJob(job)).toEqual({
      status: 'failed',
      error: 'execution error',
    });
    reply({ ...accepted, status: 'cancelled' });
    expect(await ai.getVideoGenerationJob(job)).toEqual({
      status: 'cancelled',
    });
    reply({ ...accepted, status: 'completed', result: {} });
    await expect(ai.fetchVideoGenerationResult(job)).rejects.toMatchObject({
      code: 'SD_SERVER_INVALID_RESULT',
    });
    await expect(
      ai.cancelVideoGenerationJob({ ...job, provider: 'other' }),
    ).rejects.toThrow('Wrong provider');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('cancels an accepted image on timeout using a fresh signal', async () => {
    const ai = await client({ pollIntervalMs: 10000 });
    reply(accepted);
    reply(accepted);
    reply({});
    await expect(ai.generateImage('p', { timeout: 40 })).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
    });
    expect(fetchMock.mock.calls[2][0]).toBe(root + '/jobs/j%2F1/cancel');
    expect(fetchMock.mock.calls[2][1]?.signal?.aborted).toBe(false);
  });

  it('cancels even if a progress observer stops responding', async () => {
    const ai = await client();
    reply(accepted);
    reply(accepted);
    reply({});
    await expect(
      ai.generateImage('x', {
        timeout: 50,
        onProgress: () => new Promise<void>(() => {}),
      }),
    ).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('honors abort both before submit and while observing an accepted job', async () => {
    const ai = await client();
    await expect(
      ai.submitVideoGenerationJob({ signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
    const controller = new AbortController();
    reply(accepted);
    reply(accepted);
    reply({});
    await expect(
      ai.generateImage('x', {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('never reports a nested progress failure as a refusal of the accepted image', async () => {
    const ai = await client();
    reply(accepted);
    reply(accepted);
    reply({});
    await expect(
      ai.generateImage('image', {
        onProgress: async () => {
          throw new GenerationSubmitError(
            'nested',
            'GENERATION_REFUSED',
            'other',
          );
        },
      }),
    ).rejects.toMatchObject({ code: 'SD_SERVER_PROGRESS_ERROR' });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('pins playback FPS for duration and retrieves a completed clip after its deadline', async () => {
    const ai = await client();
    reply(accepted);
    const job = await ai.submitVideoGenerationJob({
      durationSeconds: 5,
      jobTimeoutMs: 1000,
    });
    expect(body()).toMatchObject({ fps: 16, video_frames: 80 });
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 2000);
    reply({
      ...accepted,
      status: 'completed',
      result: { b64_json: encoded, mime_type: 'video/webm' },
    });
    expect(
      await ai.fetchVideoGenerationResult(JSON.parse(JSON.stringify(job))),
    ).toMatchObject({ data: bytes });
    expect(fetchMock.mock.calls).toHaveLength(2);
  });

  it('skips oversized clips and never returns a cover image as a video', async () => {
    const ai = await client();
    reply(accepted);
    const job = await ai.submitVideoGenerationJob({
      providerOptions: { dgl: { source: 'fixture', inputs: {} } },
    });
    const cover = { mime_type: 'image/png', b64_json: encoded };
    const large = { mime_type: 'video/webm', error: { message: 'too large' } };
    reply({
      ...accepted,
      status: 'completed',
      result: {
        media: [cover, large, { mime_type: 'video/mp4', b64_json: encoded }],
      },
    });
    expect(await ai.fetchVideoGenerationResult(job)).toMatchObject({
      mimeType: 'video/mp4',
      data: bytes,
    });
    reply({ ...accepted, status: 'completed', result: { media: [cover] } });
    expect(await ai.getVideoGenerationJob(job)).toMatchObject({
      status: 'failed',
      error: 'No video returned',
    });
    reply({
      ...accepted,
      status: 'completed',
      result: { media: [cover, large] },
    });
    expect(await ai.getVideoGenerationJob(job)).toMatchObject({
      status: 'failed',
      error: 'too large',
    });
  });

  it('does not propagate nested submit errors used as an abort reason after acceptance', async () => {
    const ai = await client();
    const controller = new AbortController();
    reply(accepted);
    reply(accepted);
    reply({});
    await expect(
      ai.generateImage('image', {
        signal: controller.signal,
        onProgress: () =>
          controller.abort(
            new GenerationSubmitError('nested', 'GENERATION_REFUSED', 'other'),
          ),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('attempts cancellation on a failed final status read and keeps the deadline error', async () => {
    const ai = await client();
    reply(accepted);
    const job = await ai.submitVideoGenerationJob({ jobTimeoutMs: 1000 });
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 2000);
    reply({}, 502);
    reply({}, 503);
    await expect(ai.getVideoGenerationJob(job)).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
    });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(root + '/jobs/j%2F1/cancel');
  });

  it('enforces a video deadline after serialization and supports explicit cancellation', async () => {
    const ai = await client();
    reply(accepted);
    const job = await ai.submitVideoGenerationJob({ jobTimeoutMs: 5000 });
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 6000);
    reply(accepted);
    reply({});
    reply({});
    await expect(
      ai.getVideoGenerationJob(JSON.parse(JSON.stringify(job))),
    ).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    await ai.cancelVideoGenerationJob(job);
    expect(fetchMock.mock.calls).toHaveLength(4);
    for (const [url, init] of fetchMock.mock.calls.slice(2)) {
      expect(url).toBe(root + '/jobs/j%2F1/cancel');
      expect(init?.method).toBe('POST');
    }
  });
});
