import type {
  ImageGenerationOptions,
  SdServerOptions,
  SdServerSettings,
  VideoGenerationOptions,
} from '../types';
import { GenerationSubmitError } from '../types';

export function refused(reason: string): never {
  throw new GenerationSubmitError(
    'sd-server: ' + reason,
    'GENERATION_REFUSED',
    'sd-server',
  );
}

function positive(value: number | undefined, field: string) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    refused(field + ' must be a positive integer');
  }
}

async function encode(
  input: string | Uint8Array,
  config: SdServerOptions,
  signal: AbortSignal,
) {
  if (typeof input === 'string') {
    if (input.startsWith('data:')) return input;
    if (!config.loadReferenceUrl || !/^https?:\/\//i.test(input)) {
      refused('URL references require an HTTP(S) URL and loadReferenceUrl');
    }
    input = await config.loadReferenceUrl(input, signal);
  }
  if (!input.byteLength) refused('Empty reference');
  return Buffer.from(input).toString('base64');
}

async function references(
  options: VideoGenerationOptions,
  config: SdServerOptions,
  signal: AbortSignal,
) {
  const images: string[] = [];
  const videos: string[] = [];
  const audio: string[] = [];
  let first: string | undefined;
  let last: string | undefined;
  for (const ref of options.referenceImages ?? []) {
    const value = await encode(ref.image, config, signal);
    if (ref.role === 'first_frame') {
      if (first) refused('Duplicate first frame');
      first = value;
    } else if (ref.role === 'last_frame') {
      if (last) refused('Duplicate last frame');
      last = value;
    } else images.push(value);
  }
  for (const ref of options.referenceMedia ?? []) {
    if (
      [ref.url, ref.filePath, ref.data].filter((v) => v !== undefined)
        .length !== 1
    )
      refused('Supply one media source');
    const input =
      ref.filePath !== undefined
        ? await (await import('node:fs/promises')).readFile(ref.filePath, {
            signal,
          })
        : (ref.data ?? ref.url);
    const value = await encode(input, config, signal);
    switch (ref.type) {
      case 'image':
        images.push(value);
        break;
      case 'video':
        videos.push(value);
        break;
      case 'audio':
        audio.push(value);
        break;
      default:
        refused('Unsupported reference type');
    }
  }
  return {
    init_image: first,
    end_image: last,
    ref_images: images.length ? images : undefined,
    ref_audios: audio.length ? audio : undefined,
    ref_videos: videos.length ? videos : undefined,
  };
}

export async function buildRequest(
  config: SdServerOptions,
  request:
    | { kind: 'img_gen'; options: ImageGenerationOptions; prompt: string }
    | { kind: 'vid_gen'; options: VideoGenerationOptions },
  signal: AbortSignal,
) {
  const { options } = request;
  const settings: SdServerSettings = {
    ...config.providerOptions,
    ...options.providerOptions,
  };
  // @current is a read-only runtime descriptor, not a selectable recipe.
  const model = options.model ?? config.defaultModel;
  const recipe = model === '@current' ? undefined : model;
  if (request.kind === 'vid_gen')
    positive(request.options.jobTimeoutMs, 'jobTimeoutMs');
  if (settings.dgl) {
    if (request.kind !== 'vid_gen') refused('Scripts require video submission');
    const { source, inputs } = settings.dgl;
    const prompt = request.options.prompt;
    return {
      kind: 'dgl/jobs',
      body: {
        source,
        inputs: {
          ...inputs,
          ...(prompt === undefined
            ? {}
            : { prompt: { type: 'string', value: prompt } }),
        },
      },
    };
  }
  let { width, height } = options;
  if (
    request.kind === 'img_gen' &&
    request.options.size &&
    width === undefined &&
    height === undefined
  ) {
    const match = /^(\d+)x(\d+)$/.exec(request.options.size);
    if (!match) refused('Expected WIDTHxHEIGHT');
    width = Number(match[1]);
    height = Number(match[2]);
  }
  if ((width === undefined) !== (height === undefined))
    refused('Supply width and height together');
  positive(width, 'width');
  positive(height, 'height');
  positive(options.steps, 'steps');
  if (options.seed !== undefined && !Number.isSafeInteger(options.seed))
    refused('Invalid seed');
  if (settings.models && !recipe) refused('Model components require a recipe');
  const body = {
    width,
    height,
    seed: options.seed,
    negative_prompt: options.negativePrompt,
    model: recipe ? { recipe, models: settings.models } : undefined,
    lora: settings.lora,
    sample_params:
      settings.sampleParams || options.steps !== undefined
        ? {
            ...settings.sampleParams,
            ...(options.steps === undefined
              ? {}
              : { sample_steps: options.steps }),
          }
        : undefined,
    output_format: settings.outputFormat,
  };
  if (request.kind === 'img_gen') {
    const { imageInput, referenceImages, editStrength, outputFormat, n } =
      request.options;
    if (outputFormat === 'url' || n !== 1) refused('Expected one inline image');
    if (
      editStrength !== undefined &&
      (!Number.isFinite(editStrength) || editStrength < 0 || editStrength > 1)
    )
      refused('Invalid edit strength');
    return {
      kind: request.kind,
      body: {
        ...body,
        prompt: request.prompt,
        batch_count: 1,
        strength: editStrength,
        init_image:
          imageInput === undefined
            ? undefined
            : await encode(imageInput, config, signal),
        ref_images:
          referenceImages &&
          (await Promise.all(
            referenceImages.map((ref) => encode(ref.image, config, signal)),
          )),
      },
    };
  }
  const video = request.options;
  positive(video.fps, 'fps');
  const fps =
    video.fps ??
    (video.frames === undefined && video.durationSeconds !== undefined
      ? 16
      : undefined);
  const frames =
    video.frames ??
    (video.durationSeconds === undefined || fps === undefined
      ? undefined
      : Math.round(video.durationSeconds * fps));
  positive(frames, 'frames');
  return {
    kind: request.kind,
    body: {
      ...body,
      prompt: video.prompt,
      video_frames: frames,
      fps,
      ...(await references(video, config, signal)),
    },
  };
}
