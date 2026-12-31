import type { ComfyUIClient, ComfyWorkflow } from '@happyvertical/comfyui';
import type {
  ComfyUIOptions,
  ComfyUISettings,
  ImageGenerationOptions,
  VideoGenerationOptions,
} from '../types';
import { GenerationSubmitError } from '../types';
import { interruptible } from './media-wait';

export function refuse(message: string): never {
  throw new GenerationSubmitError(message, 'GENERATION_REFUSED', 'comfyui');
}

type Request = ImageGenerationOptions & VideoGenerationOptions;
const scalarFields = [
  'prompt',
  'negativePrompt',
  'model',
  'width',
  'height',
  'steps',
  'seed',
  'editStrength',
  'frames',
  'fps',
  'durationSeconds',
  'generateAudio',
  'resolution',
  'aspectRatio',
] as const;

export function checkGraph(settings: ComfyUISettings) {
  const { workflow, outputNode, bindings = [] } = settings;
  if (
    !workflow ||
    typeof outputNode !== 'string' ||
    !outputNode ||
    !Object.hasOwn(workflow, outputNode)
  )
    refuse('Select an output node in a ComfyUI API workflow');
  for (const node of Object.values(workflow)) {
    if (
      !node?.class_type ||
      !node.inputs ||
      typeof node.inputs !== 'object' ||
      Array.isArray(node.inputs)
    )
      refuse('Malformed ComfyUI node');
  }
  const targets = new Set<string>();
  for (const binding of bindings) {
    const { node, input, source } = binding;
    const key = JSON.stringify([node, input]);
    if (
      !Object.hasOwn(workflow, node) ||
      !Object.hasOwn(workflow[node].inputs, input) ||
      targets.has(key)
    )
      refuse('Invalid or duplicate ComfyUI input target');
    targets.add(key);
    if (
      source === 'imageInput' ||
      source === 'referenceImages' ||
      source === 'referenceMedia'
    ) {
      if (
        !/^[\w.-]+\.[\w]+$/.test(binding.filename) ||
        (source !== 'imageInput' &&
          (!Number.isSafeInteger(binding.index) || binding.index < 0))
      )
        refuse('Invalid ComfyUI upload binding');
    } else if (!scalarFields.includes(source))
      refuse('Unknown workflow input source');
  }
}

type ObjectInfo = Record<
  string,
  { input?: Record<string, Record<string, unknown>> }
>;
/** A configured graph needs its own nodes and choices, not just a reachable service. */
export function available(
  settings: ComfyUISettings,
  catalog: Record<string, unknown>,
) {
  checkGraph(settings);
  const info = catalog as ObjectInfo;
  return (
    Object.values(settings.workflow).every(
      (node) =>
        Object.hasOwn(info, node.class_type) && !!info[node.class_type]?.input,
    ) &&
    (settings.requiredChoices ?? []).every(({ node, input, value }) => {
      if (settings.workflow[node]?.inputs[input] !== value) return false;
      const type = settings.workflow[node]?.class_type;
      const slots = info[type]?.input;
      const spec = slots?.required?.[input] ?? slots?.optional?.[input];
      if (!Array.isArray(spec)) return false;
      const values = spec[0] === 'COMBO' ? spec[1]?.options : spec[0];
      return Array.isArray(values) && values.includes(value);
    })
  );
}

async function bytes(
  input: string | Uint8Array,
  config: ComfyUIOptions,
  signal: AbortSignal,
) {
  if (typeof input !== 'string') return Buffer.from(input);
  const match = /^data:[\w.+/-]+;base64,([\w+/]+=*)$/i.exec(input);
  if (match) return Buffer.from(match[1], 'base64');
  if (!config.loadReferenceUrl || !/^https?:\/\//i.test(input))
    refuse('Remote references require loadReferenceUrl');
  return Buffer.from(
    await interruptible(config.loadReferenceUrl(input, signal), signal),
  );
}

export async function prepareWorkflow(
  client: ComfyUIClient,
  config: ComfyUIOptions,
  settings: ComfyUISettings,
  request: Request,
  signal: AbortSignal,
): Promise<ComfyWorkflow> {
  checkGraph(settings);
  const workflow = structuredClone(settings.workflow);
  const bindings = settings.bindings ?? [];
  const supplied = new Map<string, string | Uint8Array>();
  if (request.imageInput !== undefined)
    supplied.set('imageInput', request.imageInput);
  for (const [i, ref] of (request.referenceImages ?? []).entries()) {
    supplied.set(`referenceImages:${i}`, ref.image);
  }
  for (const [i, ref] of (request.referenceMedia ?? []).entries()) {
    if (!['image', 'audio', 'video'].includes(ref.type))
      refuse('Unsupported reference type');
    if (
      [ref.url, ref.filePath, ref.data].filter((v) => v !== undefined)
        .length !== 1
    )
      refuse('Supply exactly one reference source');
    const source =
      ref.filePath !== undefined
        ? await (await import('node:fs/promises')).readFile(ref.filePath, {
            signal,
          })
        : (ref.data ?? ref.url);
    supplied.set(`referenceMedia:${i}`, source);
  }
  if (
    request.size ||
    request.style ||
    request.quality ||
    request.returnLastFrame ||
    request.outputFormat === 'url' ||
    (request.n !== undefined && request.n !== 1)
  )
    refuse('Unsupported ComfyUI output option');
  if ((request.width === undefined) !== (request.height === undefined))
    refuse('Supply both pixel dimensions');
  for (const value of [
    request.width,
    request.height,
    request.steps,
    request.frames,
    request.jobTimeoutMs,
  ])
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      refuse('Invalid positive integer');
  if (
    request.editStrength !== undefined &&
    !(request.editStrength >= 0 && request.editStrength <= 1)
  )
    refuse('Invalid edit strength');
  for (const field of scalarFields) {
    if (
      request[field] !== undefined &&
      !(field === 'prompt' && request[field] === '') &&
      !bindings.some((b) => b.source === field)
    )
      refuse(`No workflow binding for ${field}`);
  }
  const files = new Map<string, string>();
  for (const binding of bindings) {
    if (!('filename' in binding)) continue;
    const key =
      'index' in binding
        ? `${binding.source}:${binding.index}`
        : binding.source;
    if (!supplied.has(key)) refuse('Missing bound media');
    if (files.has(key) && files.get(key) !== binding.filename)
      refuse('Conflicting filenames for the same input');
    files.set(key, binding.filename);
  }
  if (files.size !== supplied.size) refuse('Unbound reference media');
  const uploads = new Map<string, string>();
  for (const [key, filename] of files) {
    signal.throwIfAborted();
    const source = supplied.get(key);
    if (source === undefined) refuse('Missing media');
    const data = await bytes(source, config, signal);
    if (!data.length) refuse('Empty reference');
    const file = await client.uploadFile(data, filename);
    if (!file.name || file.type !== 'input') refuse('Invalid upload response');
    uploads.set(
      key,
      file.subfolder ? `${file.subfolder}/${file.name}` : file.name,
    );
  }
  for (const binding of bindings) {
    const value =
      'filename' in binding
        ? uploads.get(
            'index' in binding
              ? `${binding.source}:${binding.index}`
              : binding.source,
          )
        : request[binding.source];
    if (value !== undefined)
      workflow[binding.node].inputs[binding.input] = value;
  }
  return workflow;
}
