import {
  ComfyUIClient,
  ComfyUIRequestError,
  type HistoryEntry,
  type NodeOutput,
} from '@happyvertical/comfyui';
import {
  normalizeImageGenerationOptions,
  prepareRequestControls,
} from '../safety';
import {
  type AICapabilities,
  AIError,
  type AIInterface,
  type AIModel,
  ComfyUICancellationError,
  type ComfyUIOptions,
  type ComfyUISettings,
  GenerationSubmitError,
  type ImageGenerationOptions,
  type ImageGenerationResponse,
  type VideoGenerationJob,
  type VideoGenerationOptions,
  type VideoGenerationResult,
  type VideoGenerationStatusResult,
} from '../types';
import { available, prepareWorkflow, refuse } from './comfyui-workflow';
import { interruptible, wait } from './media-wait';
import { emitUsage } from './usage';

const PROVIDER = 'comfyui';
function failure(message: string, code = 'COMFYUI_ERROR') {
  return new AIError(message, code, PROVIDER);
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
}

const mimeTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
};

async function download(
  client: ComfyUIClient,
  output: NodeOutput | undefined,
  kind: 'image' | 'video',
) {
  const fields =
    kind === 'image' ? ['images'] : ['video', 'videos', 'gifs', 'images'];
  for (const key of fields) {
    const list = output?.[key];
    if (!Array.isArray(list)) continue;
    for (const file of list) {
      const { filename, subfolder = '', type = 'output' } = file ?? {};
      if (
        typeof filename !== 'string' ||
        typeof subfolder !== 'string' ||
        (type !== 'output' && type !== 'temp')
      )
        continue;
      const mimeType =
        mimeTypes[filename.split('.').pop()?.toLowerCase() ?? ''];
      if (!mimeType?.startsWith(`${kind}/`)) continue;
      const data = await client.downloadOutput(filename, subfolder, type);
      if (!data.length) throw failure('Empty workflow output');
      return {
        provider: PROVIDER,
        data,
        mimeType,
        raw: { filename, subfolder, type },
      };
    }
  }
  throw failure(
    `Missing ${kind} at the declared workflow output`,
    'COMFYUI_NO_RESULT',
  );
}

// Some servers echo validation errors in the workflow or extra-data slot
// of the history tuple even when overall execution is marked successful.
function hasNodeErrors(entry: HistoryEntry) {
  if (!Array.isArray(entry.prompt)) return false;
  return entry.prompt.slice(2, 4).some((slot: unknown) => {
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return false;
    const record = slot as Record<string, unknown>;
    const nested = record.node_errors ?? record.nodeErrors;
    if (nested && typeof nested === 'object')
      return Object.keys(nested).length > 0;
    const values = Object.values(record);
    return (
      values.length > 0 &&
      values.every(
        (value) =>
          Array.isArray(value) ||
          (value &&
            typeof value === 'object' &&
            !('class_type' in value) &&
            !('inputs' in value) &&
            ('message' in value || 'errors' in value)),
      )
    );
  });
}

function historyStatus(
  entry: HistoryEntry,
): 'failed' | 'cancelled' | 'succeeded' {
  if (hasNodeErrors(entry)) return 'failed';
  const messages = entry.status?.messages ?? [];
  if (messages.some(([type]) => type === 'execution_interrupted'))
    return 'cancelled';
  if (
    entry.status?.status_str === 'error' ||
    messages.some(([type]) => type === 'execution_error')
  )
    return 'failed';
  if (entry.status?.completed === true && entry.status.status_str === 'success')
    return 'succeeded';
  throw failure('Malformed ComfyUI history');
}

export class ComfyUIProvider implements AIInterface {
  private readonly root: string;
  constructor(private readonly options: ComfyUIOptions) {
    const url = new URL(options.baseUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw failure('Invalid ComfyUI base URL');
    this.root = url.href.replace(/\/+$/, '');
    if (
      options.pollIntervalMs !== undefined &&
      (!Number.isSafeInteger(options.pollIntervalMs) ||
        options.pollIntervalMs <= 0)
    )
      throw failure('Invalid polling interval');
    if (Boolean(options.username) !== Boolean(options.password))
      throw failure('Incomplete ComfyUI credentials');
  }

  private client(signal?: AbortSignal, timeout = this.options.timeout) {
    return new ComfyUIClient({
      url: this.root,
      username: this.options.username,
      password: this.options.password,
      headers: { ...this.options.headers },
      timeout,
      signal,
      redirect: 'error',
    });
  }

  async getModels(): Promise<AIModel[]> {
    const graph = this.options.providerOptions;
    if (!graph || !available(graph, await this.client().getObjectInfo()))
      return [];
    const id = this.options.defaultModel ?? 'workflow';
    return [
      {
        id,
        name: id,
        contextLength: 0,
        capabilities: [],
        supportsFunctions: false,
        supportsVision: false,
      },
    ];
  }

  async getCapabilities(): Promise<AICapabilities> {
    const kind = (await this.getModels()).length
      ? this.options.providerOptions?.kind
      : undefined;
    const imageGeneration = kind === 'image';
    const videoGeneration = kind === 'video';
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
    kind: 'image' | 'video',
    options: ImageGenerationOptions & VideoGenerationOptions,
    signal: AbortSignal,
    timeout: number,
  ) {
    const settings = (options.providerOptions ??
      this.options.providerOptions) as ComfyUISettings | undefined;
    if (settings?.kind !== kind) refuse(`Expected a ComfyUI ${kind} workflow`);
    const outputNode = settings.outputNode;
    const workflow = await prepareWorkflow(
      this.client(signal, timeout),
      this.options,
      settings,
      options,
      signal,
    ).catch((error) => {
      signal.throwIfAborted();
      if (error instanceof GenerationSubmitError) throw error;
      refuse('Could not prepare the ComfyUI workflow');
    });
    signal.throwIfAborted();
    // Allow a late acknowledgement to identify the prompt we must remove.
    const transport = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => transport.abort(), 5000);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const { promptId, nodeErrors } = await this.client(
        transport.signal,
        timeout,
      ).queuePrompt(workflow);
      if (!validId(promptId)) throw failure('Missing prompt ID');
      if (signal.aborted || (nodeErrors && Object.keys(nodeErrors).length)) {
        try {
          await this.cancel(promptId);
        } catch {
          if (signal.aborted && kind === 'video')
            throw new ComfyUICancellationError(
              this.videoJob(promptId, outputNode, options),
            );
        }
        throw failure(
          'ComfyUI accepted a partial or cancelled workflow',
          'COMFYUI_PARTIAL',
        );
      }
      return { promptId, outputNode };
    } catch (error) {
      if (error instanceof ComfyUICancellationError) throw error;
      // An abort does not establish whether a lost POST was accepted.
      const refused =
        error instanceof ComfyUIRequestError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408;
      const partial =
        error instanceof AIError && error.code === 'COMFYUI_PARTIAL';
      if (signal.aborted && (partial || refused))
        throw new DOMException('ComfyUI submission aborted', 'AbortError');
      if (partial) throw error;
      if (refused) refuse(`ComfyUI rejected the prompt (HTTP ${error.status})`);
      throw new GenerationSubmitError(
        'ComfyUI submission could not be confirmed',
        'GENERATION_UNCERTAIN',
        PROVIDER,
      );
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    }
  }

  private async status(client: ComfyUIClient, id: string) {
    let entry = await client.findHistory(id);
    if (!entry) {
      const queue = await client.getQueue();
      if (queue.running.some(([, key]) => key === id))
        return { status: 'running' as const };
      if (queue.pending.some(([, key]) => key === id))
        return { status: 'queued' as const };
      // Completion may have raced the two reads.
      entry = await client.findHistory(id);
      if (!entry)
        throw failure(
          'Prompt missing from history and queue',
          'COMFYUI_MISSING',
        );
    }
    const status = historyStatus(entry);
    return { status, entry } as const;
  }

  // Older servers ignore the prompt ID on /interrupt. Never stop someone else's job.
  private async cancel(id: string) {
    const client = this.client(AbortSignal.timeout(5000), 5000);
    try {
      // /queue returns 200 even when nothing was removed. Require evidence
      // of a queued prompt before deletion and rule out a racing completion.
      const before = await client.getQueue();
      if (!before.pending.some(([, key]) => key === id))
        throw failure('Prompt is not pending');
      await client.deleteFromQueue(id);
      const queue = await client.getQueue();
      if ([...queue.running, ...queue.pending].some(([, key]) => key === id))
        throw failure('Prompt is still active');
      if (await client.findHistory(id))
        throw failure('Prompt already finished');
    } catch {
      throw failure(
        'Could not confirm queued prompt removal',
        'COMFYUI_CANCEL_FAILED',
      );
    }
  }

  async generateImage(
    prompt: string,
    input: ImageGenerationOptions = {},
  ): Promise<ImageGenerationResponse> {
    const start = Date.now();
    const model = input.model ?? this.options.defaultModel ?? 'workflow';
    const options = normalizeImageGenerationOptions(
      this.options,
      input,
      PROVIDER,
      model,
    );
    const controls = prepareRequestControls(this.options, options);
    const { signal } = controls;
    let id: string | undefined;
    let terminal = false;
    try {
      const { promptId, outputNode } = await this.submit(
        'image',
        { ...options, prompt },
        signal,
        controls.timeout,
      );
      id = promptId;
      const client = this.client(signal, controls.timeout);
      let failures = 0;
      for (;;) {
        signal.throwIfAborted();
        let state;
        try {
          state = await this.status(client, id);
          failures = 0;
        } catch (error) {
          signal.throwIfAborted();
          const transient =
            error instanceof TypeError ||
            (error instanceof ComfyUIRequestError &&
              (error.status >= 500 || [429, 408].includes(error.status)));
          if (!transient || ++failures >= 8) throw error;
          await wait(this.options.pollIntervalMs ?? 1000, signal);
          continue;
        }
        if (state.entry) {
          terminal = true;
          if (state.status !== 'succeeded')
            throw failure(
              `ComfyUI workflow ${state.status}`,
              hasNodeErrors(state.entry)
                ? 'COMFYUI_NODE_ERROR'
                : 'COMFYUI_EXECUTION_ERROR',
            );
          const { data, mimeType, raw } = await download(
            client,
            state.entry.outputs?.[outputNode],
            'image',
          );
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
                    ? data.toString('base64')
                    : data,
                mimeType,
                raw,
              },
            ],
          };
        }
        if (options.onProgress) {
          try {
            await interruptible(
              Promise.resolve(
                options.onProgress({ jobId: id, status: state.status }),
              ),
              signal,
            );
          } catch {
            throw failure(
              'Image progress callback failed',
              'COMFYUI_PROGRESS_ERROR',
            );
          }
        }
        await wait(this.options.pollIntervalMs ?? 1000, signal);
      }
    } catch (error) {
      if (
        !id &&
        error instanceof GenerationSubmitError &&
        error.code === 'GENERATION_UNCERTAIN'
      )
        throw error;
      if (controls.didTimeout())
        throw failure('Image job timed out', 'AI_TIMEOUT');
      if (signal.aborted)
        throw new DOMException('Image job aborted', 'AbortError');
      throw error;
    } finally {
      controls.cleanup();
      if (id && !terminal) await this.cancel(id).catch(() => undefined);
    }
  }

  async submitVideoGenerationJob(
    options: VideoGenerationOptions,
  ): Promise<VideoGenerationJob> {
    const controls = prepareRequestControls(this.options, options);
    const start = Date.now();
    try {
      const { promptId, outputNode } = await this.submit(
        'video',
        options,
        controls.signal,
        controls.timeout,
      );
      const model = options.model ?? this.options.defaultModel ?? 'workflow';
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
      return this.videoJob(promptId, outputNode, options);
    } finally {
      controls.cleanup();
    }
  }

  private videoJob(
    promptId: string,
    outputNode: string,
    options: VideoGenerationOptions,
  ): VideoGenerationJob {
    return {
      provider: PROVIDER,
      jobId: promptId,
      model: options.model ?? this.options.defaultModel ?? 'workflow',
      createdAt: new Date().toISOString(),
      raw: {
        server: this.root,
        outputNode,
        ...(options.jobTimeoutMs
          ? { deadline: Date.now() + options.jobTimeoutMs }
          : {}),
      },
    };
  }

  private check(job: VideoGenerationJob) {
    if (
      job.provider !== PROVIDER ||
      !validId(job.jobId) ||
      job.raw?.server !== this.root ||
      typeof job.raw.outputNode !== 'string' ||
      !job.raw.outputNode
    )
      throw failure('Invalid ComfyUI job or server');
    return job.raw.outputNode;
  }

  async getVideoGenerationJob(
    job: VideoGenerationJob,
  ): Promise<VideoGenerationStatusResult> {
    const outputNode = this.check(job);
    if (job.raw?.cancelledPromptId === job.jobId)
      return { status: 'cancelled' };
    const remaining =
      typeof job.raw?.deadline === 'number'
        ? job.raw.deadline - Date.now()
        : Infinity;
    const timeout = this.options.timeout ?? 120000;
    const signal = AbortSignal.timeout(
      Math.max(0, Math.min(timeout, remaining)),
    );
    const client = this.client(signal);
    try {
      if (remaining <= 0) throw failure('Expired prompt');
      const state = await this.status(client, job.jobId);
      if (state.status === 'failed')
        return { status: 'failed', error: 'ComfyUI execution failed' };
      if (state.status !== 'succeeded') return { status: state.status };
      return {
        status: 'succeeded',
        result: await download(
          client,
          state.entry.outputs?.[outputNode],
          'video',
        ),
      };
    } catch (error) {
      if (remaining > 0 && (!signal.aborted || remaining > timeout))
        throw error;
      await this.cancel(job.jobId).catch(() => undefined);
      throw failure('Video job timed out', 'AI_TIMEOUT');
    }
  }
  async fetchVideoGenerationResult(
    job: VideoGenerationJob,
  ): Promise<VideoGenerationResult> {
    const state = await this.getVideoGenerationJob(job);
    if (!state.result)
      throw failure(
        state.error ?? `Prompt is ${state.status}`,
        'COMFYUI_NO_RESULT',
      );
    return state.result;
  }
  async cancelVideoGenerationJob(job: VideoGenerationJob) {
    this.check(job);
    if (job.raw?.cancelledPromptId === job.jobId) return;
    if (!Object.getOwnPropertyDescriptor(job, 'raw')?.writable)
      throw failure(
        'Cancel with a mutable copy of the job handle',
        'COMFYUI_CANCEL_FAILED',
      );
    await this.cancel(job.jobId);
    // Deleting pending work leaves no history. Persist the evidence with
    // this handle rather than treating all missing jobs as cancelled.
    job.raw = { ...job.raw, cancelledPromptId: job.jobId };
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
