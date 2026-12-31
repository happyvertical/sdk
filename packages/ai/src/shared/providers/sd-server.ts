import {
  normalizeImageGenerationOptions,
  prepareRequestControls,
} from '../safety';
import type {
  AICapabilities,
  AIInterface,
  AIModel,
  ImageGenerationOptions,
  ImageGenerationResponse,
  SdServerOptions,
  VideoGenerationJob,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoGenerationStatusResult,
} from '../types';
import { AIError, GenerationSubmitError } from '../types';
import { buildRequest, refused } from './sd-server-request';
import { emitUsage } from './usage';

const PROVIDER = 'sd-server';
const connectionFailures = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const mimeTypes: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avi: 'video/x-msvideo',
  webm: 'video/webm',
  mp4: 'video/mp4',
};

interface Catalog {
  generation_model_selection?: boolean;
  supported_modes?: string[];
  loras?: { path: string }[];
}
interface Output {
  b64_json?: string;
  mime_type?: string;
  output_format?: string;
  images?: { b64_json?: string }[];
  media?: {
    b64_json?: string;
    mime_type?: string;
    error?: { message?: string };
  }[];
  frame_count?: number;
  fps?: number;
}
interface Snapshot {
  id: string;
  status: string;
  progress?: { stage?: string; completed?: number; total?: number };
  result?: Output;
  error?: { message?: string; code?: string };
}

function failure(message: string, code = 'SD_SERVER_ERROR') {
  return new AIError('sd-server: ' + message, code, PROVIDER);
}

function validOutput(value?: string): value is string {
  return (
    typeof value === 'string' &&
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

function decode(value?: string) {
  if (!validOutput(value))
    throw failure('Missing or malformed output', 'SD_SERVER_INVALID_RESULT');
  return Buffer.from(value, 'base64');
}

function progress(job: Snapshot) {
  const { stage, completed, total } = job.progress ?? {};
  return {
    stage,
    progress:
      typeof completed === 'number' && total && total > 0
        ? Math.min(100, Math.max(0, (100 * completed) / total))
        : undefined,
  };
}

function jobPath(id: string) {
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..')
    throw failure('Invalid job ID');
  return '/jobs/' + encodeURIComponent(id);
}

// A caller's URL loader or progress callback may never settle. Do not let it
// extend the job deadline or prevent cancellation of an accepted render.
async function interruptible<T>(work: Promise<T>, signal: AbortSignal) {
  let abort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
  });
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class SdServerProvider implements AIInterface {
  private readonly root: string;
  constructor(private readonly options: SdServerOptions) {
    const url = new URL(options.baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw failure('Invalid base URL');
    this.root = url.href.replace(/\/+$/, '') + '/sdcpp/v1';
    if (
      options.pollIntervalMs !== undefined &&
      (!Number.isSafeInteger(options.pollIntervalMs) ||
        options.pollIntervalMs <= 0)
    )
      throw failure('Invalid poll interval');
  }

  private request(path: string, signal: AbortSignal, body?: string) {
    return fetch(this.root + path, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      signal,
      redirect: 'error',
      headers: {
        ...this.options.headers,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.options.apiKey
          ? { Authorization: 'Bearer ' + this.options.apiKey }
          : {}),
      },
    });
  }

  private async read<T>(
    path: string,
    signal = AbortSignal.timeout(this.options.timeout ?? 120000),
  ): Promise<T> {
    const response = await this.request(path, signal);
    if (!response.ok)
      throw failure(
        path + ' returned HTTP ' + response.status,
        'SD_SERVER_HTTP_' + response.status,
      );
    return response.json();
  }

  async getModels(): Promise<AIModel[]> {
    const [{ files }, { loras = [] }] = await Promise.all([
      this.read<{
        files: { name: string; id: string; category: string; path?: string }[];
      }>('/model-files'),
      this.read<Catalog>('/capabilities'),
    ]);
    if (!Array.isArray(files) || !Array.isArray(loras))
      throw failure('Invalid model catalog');
    const models: AIModel[] = [];
    const paths = new Map<string, string | undefined>();
    const add = (id: string, name: string, category: string, path?: string) => {
      if (!id || !name || !category) throw failure('Incomplete model record');
      models.push({
        id,
        name,
        category,
        path,
        contextLength: 0,
        capabilities: [],
        supportsFunctions: false,
        supportsVision: false,
      });
    };
    for (const file of files) {
      if (file.category !== 'loras')
        add(file.id, file.name, file.category, file.path);
      else if (!paths.has(file.name)) paths.set(file.name, file.path);
    }
    // The queue accepts LoRA paths from capabilities, not the catalog file IDs.
    for (const { path } of loras) add(path, path, 'loras', paths.get(path));
    return models;
  }

  private async generationModes() {
    const catalog = await this.read<Catalog>('/capabilities');
    const recipe = this.options.defaultModel;
    // supported_modes describes only the currently loaded model. A model
    // directory can start empty and load a different recipe for every job.
    if (!recipe || recipe === '@current') {
      return Array.isArray(catalog.supported_modes)
        ? catalog.supported_modes
        : [];
    }
    if (catalog.generation_model_selection !== true) return [];
    const { recipes } = await this.read<{
      recipes: { id: string; defaults?: { video_frames?: number } }[];
    }>('/recipes');
    if (!Array.isArray(recipes)) throw failure('Invalid recipe catalog');
    const selected = recipes.find((entry) => entry?.id === recipe);
    if (!selected) return [];
    const frames = selected.defaults?.video_frames;
    if (frames === undefined) return ['img_gen'];
    return Number.isSafeInteger(frames) && frames > 0 ? ['vid_gen'] : [];
  }

  async getCapabilities(): Promise<AICapabilities> {
    const modes = await this.generationModes();
    const imageGeneration = modes.includes('img_gen');
    const videoGeneration = modes.includes('vid_gen');
    return {
      chat: false,
      completion: false,
      embeddings: false,
      streaming: false,
      functions: false,
      vision: false,
      fineTuning: false,
      imageEmbeddings: false,
      imageGeneration,
      videoGeneration,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 0,
      supportedOperations: [
        ...(imageGeneration ? ['generateImage'] : []),
        ...(videoGeneration
          ? [
              'submitVideoGenerationJob',
              'getVideoGenerationJob',
              'fetchVideoGenerationResult',
              'cancelVideoGenerationJob',
            ]
          : []),
      ],
    };
  }

  async validateVideoGenerationAccess() {
    return (await this.getCapabilities()).videoGeneration;
  }

  private async submit(
    input: Parameters<typeof buildRequest>[1],
    signal: AbortSignal,
  ): Promise<string> {
    let path: string;
    let payload: string;
    try {
      signal.throwIfAborted();
      const { kind, body } = await interruptible(
        buildRequest(this.options, input, signal),
        signal,
      );
      path = '/' + kind;
      payload = JSON.stringify(body);
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof GenerationSubmitError) throw error;
      refused('Could not prepare request or read reference');
    }

    if (input.kind !== 'img_gen') return this.postJob(path, payload, signal);

    // Once the image POST is in flight, allow a short grace period to get
    // the ID needed for cancellation. Preparation and polling abort immediately.
    const transport = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => transport.abort(), 5000);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.postJob(path, payload, transport.signal);
    } catch (error) {
      // A late refusal must not invite fallback after cancellation. Preserve
      // uncertain outcomes when the server never acknowledges submission.
      if (
        signal.aborted &&
        error instanceof GenerationSubmitError &&
        error.code === 'GENERATION_REFUSED'
      )
        throw new DOMException('Image job aborted', 'AbortError');
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    }
  }

  private async postJob(
    path: string,
    payload: string,
    signal: AbortSignal,
  ): Promise<string> {
    // Once the POST leaves the process, only an explicit refusal permits fallback.
    let response: Response;
    try {
      response = await this.request(path, signal, payload);
    } catch (error) {
      const cause = (error as { cause?: { code?: string } })?.cause;
      if (cause?.code && connectionFailures.has(cause.code))
        refused(cause.code);
      throw new GenerationSubmitError(
        'sd-server: no submit response',
        'GENERATION_UNCERTAIN',
        PROVIDER,
      );
    }
    const reply = await response.json().catch(() => null);
    if (!response.ok) {
      const reason = 'HTTP ' + response.status;
      if (
        (response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408) ||
        (response.status === 503 && reply?.code === 'model_not_loaded')
      )
        refused(reason);
      throw new GenerationSubmitError(
        'sd-server: ' + reason,
        'GENERATION_UNCERTAIN',
        PROVIDER,
      );
    }
    try {
      jobPath(reply?.id);
    } catch {
      throw new GenerationSubmitError(
        'sd-server: missing or invalid job ID',
        'GENERATION_UNCERTAIN',
        PROVIDER,
      );
    }
    return reply.id;
  }

  private async poll(id: string, signal?: AbortSignal) {
    const job = await this.read<Snapshot>(jobPath(id), signal);
    if (job?.id !== id || typeof job.status !== 'string' || !job.status)
      throw failure('Invalid job snapshot');
    return job;
  }

  private async cancel(id: string) {
    const response = await this.request(
      jobPath(id) + '/cancel',
      AbortSignal.timeout(5000),
      '{}',
    );
    if (!response.ok) throw failure('Cancel returned HTTP ' + response.status);
    await response.body?.cancel();
  }

  async generateImage(
    prompt: string,
    input: ImageGenerationOptions = {},
  ): Promise<ImageGenerationResponse> {
    const start = Date.now();
    const model = input.model ?? this.options.defaultModel ?? '@current';
    const options = normalizeImageGenerationOptions(
      this.options,
      input,
      PROVIDER,
      model,
    );
    const controls = prepareRequestControls(this.options, options);
    const { signal } = controls;
    let id: string | undefined;
    let finished = false;
    try {
      id = await this.submit({ kind: 'img_gen', options, prompt }, signal);
      let failures = 0;
      for (;;) {
        signal.throwIfAborted();
        let job: Snapshot;
        try {
          job = await this.poll(id, signal);
          failures = 0;
        } catch (error) {
          signal.throwIfAborted();
          const transient =
            error instanceof TypeError ||
            (error instanceof AIError &&
              /^SD_SERVER_HTTP_(408|429|5\d\d)$/.test(error.code));
          if (!transient || ++failures >= 8) throw error;
          await wait(this.options.pollIntervalMs ?? 1000, signal);
          continue;
        }
        if (job.status === 'completed') {
          finished = true;
          const bytes = decode(job.result?.images?.[0]?.b64_json);
          const format = job.result?.output_format ?? 'png';
          emitUsage(
            this.options,
            PROVIDER,
            'generateImage',
            model,
            undefined,
            start,
            options.usageTags,
            options,
          );
          return {
            provider: PROVIDER,
            model,
            jobId: id,
            images: [
              {
                data:
                  options.outputFormat === 'base64'
                    ? bytes.toString('base64')
                    : bytes,
                mimeType: mimeTypes[format] ?? 'application/octet-stream',
              },
            ],
          };
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          finished = true;
          throw failure(
            job.error?.message ?? job.error?.code ?? job.status,
            'SD_SERVER_JOB_' + job.status.toUpperCase(),
          );
        }
        try {
          const progressCallback = options.onProgress?.({
            jobId: id,
            status: job.status === 'queued' ? 'queued' : 'running',
            ...progress(job),
          });
          if (progressCallback) await interruptible(progressCallback, signal);
        } catch {
          // A nested request in the observer may itself have been refused.
          // Its submit outcome does not apply to this already accepted job.
          signal.throwIfAborted();
          throw failure(
            'Image progress callback failed',
            'SD_SERVER_PROGRESS_ERROR',
          );
        }
        await wait(this.options.pollIntervalMs ?? 1000, signal);
      }
    } catch (error) {
      if (
        controls.didTimeout() &&
        (id || !(error instanceof GenerationSubmitError))
      )
        throw failure('Image job timed out', 'AI_TIMEOUT');
      // An abort reason can itself be a nested submit error. Never expose it
      // as the outcome of an image job that has already been accepted.
      if (id && signal.aborted)
        throw new DOMException('Image job aborted', 'AbortError');
      throw error;
    } finally {
      controls.cleanup();
      if (id && !finished) await this.cancel(id).catch(() => undefined);
    }
  }

  async submitVideoGenerationJob(
    options: VideoGenerationOptions,
  ): Promise<VideoGenerationJob> {
    const start = Date.now();
    const controls = prepareRequestControls(this.options, options);
    try {
      const jobId = await this.submit(
        { kind: 'vid_gen', options },
        controls.signal,
      );
      const model = options.model ?? this.options.defaultModel ?? '@current';
      emitUsage(
        this.options,
        PROVIDER,
        'submitVideoGenerationJob',
        model,
        undefined,
        start,
        options.usageTags,
        options,
      );
      return {
        provider: PROVIDER,
        jobId,
        model,
        createdAt: new Date().toISOString(),
        ...(options.jobTimeoutMs
          ? { raw: { deadline: Date.now() + options.jobTimeoutMs } }
          : {}),
      };
    } finally {
      controls.cleanup();
    }
  }

  private check(handle: VideoGenerationJob) {
    if (handle.provider !== PROVIDER) throw failure('Wrong provider for job');
    return handle.jobId;
  }

  async getVideoGenerationJob(
    handle: VideoGenerationJob,
  ): Promise<VideoGenerationStatusResult> {
    const id = this.check(handle);
    const deadline = handle.raw?.deadline;
    const expires = typeof deadline === 'number' ? deadline : Infinity;
    const remaining = expires - Date.now();
    const timeout = this.options.timeout ?? 120000;
    // A resumed handle may refer to a clip completed before the deadline.
    // Always allow one bounded read of the terminal state, even on late polls.
    const signal = AbortSignal.timeout(
      remaining > 0 ? Math.min(timeout, remaining) : timeout,
    );
    const timedOut = async (): Promise<never> => {
      await this.cancel(id).catch(() => undefined);
      throw failure('Video job timed out', 'AI_TIMEOUT');
    };
    let job: Snapshot;
    try {
      job = await this.poll(id, signal).catch((error) => {
        if (!signal.aborted || remaining <= 0 || remaining > timeout)
          throw error;
        return this.poll(id);
      });
    } catch (error) {
      // A failed final read cannot prove completion. Cancel best-effort even
      // when the server or proxy failed during the deadline check.
      if (Date.now() >= expires) return timedOut();
      throw error;
    }
    if (
      Date.now() >= expires &&
      !['completed', 'failed', 'cancelled'].includes(job.status)
    )
      return timedOut();
    switch (job.status) {
      case 'queued':
        return { status: 'queued', ...progress(job) };
      case 'generating':
        return { status: 'running', ...progress(job) };
      case 'cancelled':
        return { status: 'cancelled' };
      case 'failed':
        return {
          status: 'failed',
          error:
            job.error?.message ?? job.error?.code ?? 'Video generation failed',
        };
      case 'completed': {
        const result = job.result;
        const videos = result?.media?.filter((item) =>
          item.mime_type?.startsWith('video/'),
        );
        const clip = videos?.find(
          (item) => !item.error && validOutput(item.b64_json),
        );
        if (result?.media && !clip && !result.b64_json)
          return {
            status: 'failed',
            error:
              videos?.find((item) => item.error)?.error?.message ??
              'No video returned',
          };
        return {
          status: 'succeeded',
          result: {
            provider: PROVIDER,
            data: decode(result?.b64_json ?? clip?.b64_json),
            mimeType:
              result?.mime_type ??
              clip?.mime_type ??
              mimeTypes[result?.output_format ?? 'avi'] ??
              'application/octet-stream',
            ...(result?.frame_count && result.fps
              ? { durationSeconds: result.frame_count / result.fps }
              : {}),
          },
        };
      }
      default:
        return { status: 'running', rawStatus: job.status, ...progress(job) };
    }
  }

  async fetchVideoGenerationResult(
    handle: VideoGenerationJob,
  ): Promise<VideoGenerationResult> {
    const job = await this.getVideoGenerationJob(handle);
    if (!job.result)
      throw failure(job.error ?? 'Job is ' + job.status, 'SD_SERVER_NO_RESULT');
    return job.result;
  }

  async cancelVideoGenerationJob(handle: VideoGenerationJob) {
    await this.cancel(this.check(handle));
  }

  private async unsupported(): Promise<never> {
    throw failure('Operation not supported', 'NOT_IMPLEMENTED');
  }
  chat = this.unsupported;
  complete = this.unsupported;
  message = this.unsupported;
  embed = this.unsupported;
  embedImage = this.unsupported;
  describeImage = this.unsupported;
  countTokens = this.unsupported;
  synthesizeSpeech = this.unsupported;
  cloneVoice = this.unsupported;
  designVoice = this.unsupported;
  getVoices = this.unsupported;
  stream(): AsyncIterable<never> {
    return {
      [Symbol.asyncIterator]: () => ({ next: () => this.unsupported() }),
    };
  }
  streamSpeech = this.stream;
}
