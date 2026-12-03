/** Stateless Responses transport. OAuth/session acquisition belongs to chatgpt-plan. */
import type OpenAI from 'openai';
import { resolveContinuation } from '../continuation';
import { rateLimitErrorFrom } from '../rate-limit';
import { reportReasoning } from '../reasoning';
import { normalizeChatOptions, prepareRequestControls } from '../safety';
import type {
  AIMessage,
  AIResponse,
  AIToolCall,
  BaseAIOptions,
  ChatOptions,
  TokenUsage,
} from '../types';
import { AIError, AuthenticationError, ContextLengthError } from '../types';
import { loadedOpenAISdk } from './openai-sdk';
import { SSEFrameError, sseFrames } from './sse';
import {
  cacheUsageFields,
  countOf,
  emitUsage,
  totalTokensOf,
  usageCounted,
  usageReported,
} from './usage';

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
/** JSON objects are unordered; arrays and primitive values remain exact. */
function sameStructure(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length &&
      left.every((value, index) => sameStructure(value, right[index]))
    );
  if (!record(left) || !record(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && sameStructure(left[key], right[key]),
    )
  );
}
function invalid(provider: string, code = 'AI_INVALID_RESPONSE'): never {
  // Never include raw upstream content, prompts or credentials in errors.
  throw new AIError(
    code === 'AI_UNSUPPORTED_OPTION'
      ? 'Unsupported option or message for Responses transport'
      : 'Invalid or incomplete Responses reply',
    code,
    provider,
  );
}
function string(value: unknown, provider: string): string {
  if (typeof value !== 'string') invalid(provider);
  return value;
}
function required(value: unknown, provider: string): string {
  const result = string(value, provider);
  if (!result) invalid(provider);
  return result;
}
function objectArguments(value: unknown, provider: string): string {
  const source = string(value, provider);
  try {
    if (!record(JSON.parse(source))) invalid(provider);
  } catch {
    invalid(provider);
  }
  return source;
}
function input(
  messages: AIMessage[],
  provider: string,
): OpenAI.Responses.ResponseInput {
  if (!messages.length) invalid(provider, 'AI_UNSUPPORTED_OPTION');
  const result: OpenAI.Responses.ResponseInput = [];
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of messages) {
    if (
      message.cacheHint ||
      message.role === 'function' ||
      (message.name && message.role !== 'tool')
    )
      invalid(provider, 'AI_UNSUPPORTED_OPTION');
    if (typeof message.content !== 'string' && !Array.isArray(message.content))
      invalid(provider, 'AI_UNSUPPORTED_OPTION');
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((part) => {
              if (
                !record(part) ||
                part.type !== 'text' ||
                typeof part.text !== 'string' ||
                part.cacheHint
              )
                invalid(provider, 'AI_UNSUPPORTED_OPTION');
              return part.text;
            })
            .join('');
    if (message.role === 'tool') {
      if (
        !message.tool_call_id ||
        !calls.has(message.tool_call_id) ||
        results.has(message.tool_call_id) ||
        message.tool_calls?.length
      )
        invalid(provider, 'AI_UNSUPPORTED_OPTION');
      results.add(message.tool_call_id);
      result.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: content,
      });
      continue;
    }
    if (
      !['system', 'user', 'assistant'].includes(message.role) ||
      message.tool_call_id ||
      (message.role !== 'assistant' && message.tool_calls?.length)
    )
      invalid(provider, 'AI_UNSUPPORTED_OPTION');
    if (content || !message.tool_calls?.length)
      result.push({ role: message.role, content });
    for (const call of message.tool_calls ?? []) {
      if (
        call.type !== 'function' ||
        !call.id ||
        !call.function.name ||
        calls.has(call.id)
      )
        invalid(provider, 'AI_UNSUPPORTED_OPTION');
      calls.add(call.id);
      result.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments: objectArguments(call.function.arguments, provider),
      });
    }
  }
  return result;
}
function request(
  messages: AIMessage[],
  options: ChatOptions,
  provider: string,
  model: string,
): OpenAI.Responses.ResponseCreateParamsNonStreaming {
  // These options have no equivalent on Responses. Fail before making a request.
  for (const key of [
    'n',
    'stop',
    'frequencyPenalty',
    'presencePenalty',
    'seed',
    'chatTemplateKwargs',
    'responseSchema',
  ] as const) {
    if (options[key] !== undefined) invalid(provider, 'AI_UNSUPPORTED_OPTION');
  }
  if (
    options.reasoning?.maxTokens !== undefined ||
    options.reasoning?.includeThoughts ||
    options.includeThoughts ||
    options.thinkingLevel !== undefined ||
    options.reasoning?.effort === 'max'
  )
    invalid(provider, 'AI_UNSUPPORTED_OPTION');
  const format = options.responseFormat;
  let text: OpenAI.Responses.ResponseTextConfig | undefined;
  if (format) {
    if (format.type === 'json_schema')
      text = { format: { type: 'json_schema', ...format.json_schema } };
    else if (format.type === 'text' || format.type === 'json_object')
      text = { format: { type: format.type } };
    else invalid(provider, 'AI_UNSUPPORTED_OPTION');
  }
  const tools: OpenAI.Responses.FunctionTool[] | undefined = options.tools?.map(
    (tool) => {
      if (
        tool.type !== 'function' ||
        !tool.function?.name ||
        !record(tool.function.parameters)
      )
        invalid(provider, 'AI_UNSUPPORTED_OPTION');
      return {
        type: 'function',
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: false,
      };
    },
  );
  let toolChoice: OpenAI.Responses.ResponseCreateParamsNonStreaming['tool_choice'];
  if (options.toolChoice !== undefined) {
    if (options.toolChoice === 'auto' || options.toolChoice === 'none')
      toolChoice = options.toolChoice;
    else if (options.toolChoice?.type === 'function') {
      const name = options.toolChoice.function.name;
      if (!tools?.some((tool) => tool.name === name))
        invalid(provider, 'AI_UNSUPPORTED_OPTION');
      toolChoice = { type: 'function', name };
    } else invalid(provider, 'AI_UNSUPPORTED_OPTION');
    if (!tools?.length && toolChoice !== 'none')
      invalid(provider, 'AI_UNSUPPORTED_OPTION');
  }
  return {
    model,
    input: input(messages, provider),
    store: false,
    stream: false,
    ...(options.maxTokens !== undefined
      ? { max_output_tokens: options.maxTokens }
      : {}),
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    ...(options.topP !== undefined ? { top_p: options.topP } : {}),
    ...(options.user !== undefined ? { user: options.user } : {}),
    ...(options.reasoning?.effort !== undefined
      ? { reasoning: { effort: options.reasoning.effort } }
      : {}),
    ...(text ? { text } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
  };
}
function mapUsage(raw: unknown): { usage?: TokenUsage; uncounted: boolean } {
  if (!record(raw)) return { uncounted: false };
  const cached = record(raw.input_tokens_details)
    ? raw.input_tokens_details.cached_tokens
    : undefined;
  const reasoning = record(raw.output_tokens_details)
    ? raw.output_tokens_details.reasoning_tokens
    : undefined;
  const cost = record(raw.cost) ? raw.cost.total_cost : raw.cost;
  const prompt = countOf(raw.input_tokens) ?? 0;
  const completion = countOf(raw.output_tokens) ?? 0;
  return {
    usage: usageReported(
      raw.input_tokens,
      raw.output_tokens,
      raw.total_tokens,
      cached,
      cost,
    )
      ? {
          promptTokens: prompt,
          completionTokens: completion,
          totalTokens: totalTokensOf(raw.total_tokens, prompt, completion),
          ...cacheUsageFields(cached, undefined, cost),
        }
      : undefined,
    uncounted:
      !usageCounted({
        prompt: raw.input_tokens,
        completion: raw.output_tokens,
        total: raw.total_tokens,
        supplemental: [cached, reasoning],
        promptIncludes: [cached],
      }) || (countOf(reasoning) ?? 0) > completion,
  };
}
function tool(item: RecordValue, provider: string): AIToolCall {
  if (item.status !== undefined && item.status !== 'completed')
    invalid(provider);
  return {
    id: required(item.call_id, provider),
    type: 'function',
    function: {
      name: required(item.name, provider),
      arguments: objectArguments(item.arguments, provider),
    },
  };
}
function normalize(
  raw: unknown,
  provider: string,
  model: string,
): { reply: AIResponse; uncounted: boolean } {
  if (
    !record(raw) ||
    raw.status !== 'completed' ||
    !Array.isArray(raw.output) ||
    raw.error ||
    raw.incomplete_details
  )
    invalid(provider);
  const calls: AIToolCall[] = [];
  let content = '';
  let refusal: string | undefined;
  let reasoning = '';
  const ids = new Set<string>();
  for (const value of raw.output) {
    if (!record(value)) invalid(provider);
    if (value.type === 'function_call') {
      const call = tool(value, provider);
      if (ids.has(call.id)) invalid(provider);
      ids.add(call.id);
      calls.push(call);
    } else if (value.type === 'message') {
      if (
        value.role !== 'assistant' ||
        value.status !== 'completed' ||
        !Array.isArray(value.content)
      )
        invalid(provider);
      for (const part of value.content) {
        if (!record(part)) invalid(provider);
        if (part.type === 'output_text') content += string(part.text, provider);
        else if (part.type === 'refusal')
          refusal = (refusal ?? '') + string(part.refusal, provider);
        else invalid(provider);
      }
    } else if (value.type === 'reasoning') {
      if (
        (value.status !== undefined && value.status !== 'completed') ||
        !Array.isArray(value.summary)
      )
        invalid(provider);
      for (const part of value.summary) {
        if (!record(part) || part.type !== 'summary_text') invalid(provider);
        reasoning += string(part.text, provider);
      }
      if (value.content !== undefined) {
        if (!Array.isArray(value.content)) invalid(provider);
        for (const part of value.content) {
          if (!record(part) || part.type !== 'reasoning_text')
            invalid(provider);
          reasoning += string(part.text, provider);
        }
      }
    } else invalid(provider);
  }
  if (refusal !== undefined && calls.length) invalid(provider);
  const mapped = mapUsage(raw.usage);
  return {
    reply: {
      content,
      model: typeof raw.model === 'string' ? raw.model : model,
      usage: mapped.usage,
      finishReason:
        refusal !== undefined
          ? 'refusal'
          : calls.length
            ? 'tool_calls'
            : 'stop',
      ...(calls.length ? { toolCalls: calls } : {}),
      ...(refusal !== undefined
        ? { refusal: { category: null, explanation: refusal } }
        : {}),
      ...(reasoning ? { reasoning } : {}),
    },
    uncounted: mapped.uncounted,
  };
}

/** Only these documented notifications carry no output semantics. */
const NOTIFICATIONS = new Set([
  'response.created',
  'response.in_progress',
  'response.queued',
]);

/** Reducer validates deltas against the authoritative completed output, without ever returning partial calls. */
class ResponseEvents {
  private text = new Map<string, string>();
  private args = new Map<string, string>();
  private reasoning = new Map<string, string>();
  private added = new Map<
    string,
    { type: unknown; call_id?: unknown; name?: unknown }
  >();
  get reasoningText(): string {
    return [...this.reasoning.values()].join('');
  }
  private items = new Map<string, RecordValue>();
  private done = new Map<string, string>();
  private terminal?: RecordValue;
  result?: ReturnType<typeof normalize>;
  constructor(
    private provider: string,
    private model: string,
  ) {}
  accept(raw: unknown): string | undefined {
    if (!record(raw)) invalid(this.provider);
    const type = required(raw.type, this.provider);
    if (this.terminal) {
      if (
        type === 'response.completed' &&
        sameStructure(raw.response, this.terminal)
      )
        return;
      invalid(this.provider);
    }
    if (NOTIFICATIONS.has(type)) return;
    if (type === 'response.completed') {
      const result = normalize(raw.response, this.provider, this.model);
      const response = raw.response as RecordValue;
      const output = response.output as RecordValue[];
      const expected = new Map<string, string>();
      const expectedArgs = new Map<string, string>();
      const expectedReasoning = new Map<string, string>();
      const outputIds = new Set<string>();
      for (const item of output) {
        const id = required(item.id, this.provider);
        if (outputIds.has(id)) invalid(this.provider);
        outputIds.add(id);
        if (item.type === 'message')
          for (const [index, part] of (
            item.content as RecordValue[]
          ).entries()) {
            expected.set(
              `${id}:${index}:${part.type === 'refusal' ? 'refusal' : 'text'}`,
              string(
                part.type === 'refusal' ? part.refusal : part.text,
                this.provider,
              ),
            );
          }
        if (item.type === 'function_call')
          expectedArgs.set(id, string(item.arguments, this.provider));
        if (item.type === 'reasoning') {
          for (const [index, part] of (item.summary as RecordValue[]).entries())
            expectedReasoning.set(
              `${id}:${index}:summary`,
              string(part.text, this.provider),
            );
          for (const [index, part] of (
            (item.content ?? []) as RecordValue[]
          ).entries())
            expectedReasoning.set(
              `${id}:${index}:reasoning`,
              string(part.text, this.provider),
            );
        }
        const added = this.added.get(id);
        if (
          added &&
          (added.type !== item.type ||
            (item.type === 'function_call' &&
              (added.call_id !== item.call_id || added.name !== item.name)))
        )
          invalid(this.provider);
      }
      for (const [key, value] of this.text)
        if (expected.get(key) !== value) invalid(this.provider);
      for (const [key, value] of this.reasoning)
        if (expectedReasoning.get(key) !== value) invalid(this.provider);
      for (const key of this.added.keys())
        if (!output.some((item) => item.id === key)) invalid(this.provider);
      for (const [key, value] of this.args)
        if (expectedArgs.get(key) !== value) invalid(this.provider);
      for (const [key, value] of this.items) {
        const found = output.find((item) => item.id === key);
        if (!found || !sameStructure(found, value)) invalid(this.provider);
      }
      this.result = result;
      this.terminal = response;
      return;
    }
    if (
      type === 'response.output_text.delta' ||
      type === 'response.refusal.delta' ||
      type === 'response.output_text.done' ||
      type === 'response.refusal.done'
    ) {
      const id = required(raw.item_id, this.provider);
      if (
        !Number.isInteger(raw.content_index) ||
        (raw.content_index as number) < 0
      )
        invalid(this.provider);
      const refusal = type.startsWith('response.refusal.');
      const key = `${id}:${raw.content_index}:${refusal ? 'refusal' : 'text'}`;
      if (type.endsWith('.delta')) {
        if (this.done.has(key)) invalid(this.provider);
        const delta = string(raw.delta, this.provider);
        this.text.set(key, (this.text.get(key) ?? '') + delta);
        return refusal ? undefined : delta;
      }
      const complete = string(refusal ? raw.refusal : raw.text, this.provider);
      const prior = this.text.get(key);
      if (
        (prior !== undefined && prior !== complete) ||
        (this.done.has(key) && this.done.get(key) !== complete)
      )
        invalid(this.provider);
      this.text.set(key, complete);
      this.done.set(key, complete);
      return;
    }
    if (
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_summary_text.done' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.reasoning_text.done'
    ) {
      const summary = type.startsWith('response.reasoning_summary_');
      const index = summary ? raw.summary_index : raw.content_index;
      if (!Number.isInteger(index) || (index as number) < 0)
        invalid(this.provider);
      const key = `${required(raw.item_id, this.provider)}:${index}:${summary ? 'summary' : 'reasoning'}`;
      if (type.endsWith('.delta')) {
        if (this.done.has(key)) invalid(this.provider);
        this.reasoning.set(
          key,
          (this.reasoning.get(key) ?? '') + string(raw.delta, this.provider),
        );
      } else {
        const complete = string(raw.text, this.provider);
        if (
          (this.reasoning.has(key) && this.reasoning.get(key) !== complete) ||
          (this.done.has(key) && this.done.get(key) !== complete)
        )
          invalid(this.provider);
        this.reasoning.set(key, complete);
        this.done.set(key, complete);
      }
      return;
    }
    if (
      type === 'response.reasoning_summary_part.added' ||
      type === 'response.reasoning_summary_part.done'
    ) {
      if (
        !record(raw.part) ||
        raw.part.type !== 'summary_text' ||
        !Number.isInteger(raw.summary_index) ||
        (raw.summary_index as number) < 0
      )
        invalid(this.provider);
      const key = `${required(raw.item_id, this.provider)}:${raw.summary_index}:summary`;
      if (type.endsWith('.done')) {
        const complete = string(raw.part.text, this.provider);
        if (this.reasoning.has(key) && this.reasoning.get(key) !== complete)
          invalid(this.provider);
        this.reasoning.set(key, complete);
        this.done.set(key, complete);
      }
      return;
    }
    if (
      type === 'response.function_call_arguments.delta' ||
      type === 'response.function_call_arguments.done'
    ) {
      const id = required(raw.item_id, this.provider);
      const key = `args:${id}`;
      if (type.endsWith('.delta')) {
        if (this.done.has(key)) invalid(this.provider);
        this.args.set(
          id,
          (this.args.get(id) ?? '') + string(raw.delta, this.provider),
        );
      } else {
        const complete = objectArguments(raw.arguments, this.provider);
        if (
          (this.args.has(id) && this.args.get(id) !== complete) ||
          (this.done.has(key) && this.done.get(key) !== complete)
        )
          invalid(this.provider);
        this.args.set(id, complete);
        this.done.set(key, complete);
      }
      return;
    }
    if (
      type === 'response.output_item.added' ||
      type === 'response.output_item.done'
    ) {
      if (
        !record(raw.item) ||
        !['function_call', 'message', 'reasoning'].includes(
          String(raw.item.type),
        )
      )
        invalid(this.provider);
      const id = required(raw.item.id, this.provider);
      if (type.endsWith('.added')) {
        const descriptor = {
          type: raw.item.type,
          ...(raw.item.type === 'function_call'
            ? {
                call_id: required(raw.item.call_id, this.provider),
                name: required(raw.item.name, this.provider),
              }
            : {}),
        };
        const prior = this.added.get(id);
        if (prior && !sameStructure(prior, descriptor)) invalid(this.provider);
        this.added.set(id, descriptor);
      }
      if (type.endsWith('.done')) {
        if (raw.item.type === 'function_call') tool(raw.item, this.provider);
        if (this.items.has(id) && !sameStructure(this.items.get(id), raw.item))
          invalid(this.provider);
        this.items.set(id, raw.item);
      }
      return;
    }
    if (
      type === 'response.content_part.added' ||
      type === 'response.content_part.done'
    ) {
      if (
        !record(raw.part) ||
        !['output_text', 'refusal'].includes(String(raw.part.type))
      )
        invalid(this.provider);
      const id = required(raw.item_id, this.provider);
      if (
        !Number.isInteger(raw.content_index) ||
        (raw.content_index as number) < 0
      )
        invalid(this.provider);
      if (type.endsWith('.done')) {
        const refusal = raw.part.type === 'refusal';
        const key = `${id}:${raw.content_index}:${refusal ? 'refusal' : 'text'}`;
        const complete = string(
          refusal ? raw.part.refusal : raw.part.text,
          this.provider,
        );
        if (this.text.has(key) && this.text.get(key) !== complete)
          invalid(this.provider);
        this.text.set(key, complete);
        this.done.set(key, complete);
      }
      return;
    }
    // Unknown semantic events (including server tools/audio), errors and incomplete responses fail closed.
    invalid(this.provider);
  }
}

export async function* responseEvents(
  client: OpenAI,
  providerOptions: BaseAIOptions,
  provider: string,
  messages: AIMessage[],
  options: ChatOptions,
  model: string,
  streaming: boolean,
  operation: 'chat' | 'stream',
): AsyncGenerator<{ delta?: string; reply?: AIResponse }, void> {
  const start = Date.now();
  // Validate explicit unsupported semantics before normalisation injects defaults.
  if (resolveContinuation(providerOptions, options))
    invalid(provider, 'AI_UNSUPPORTED_OPTION');
  const base = request(messages, options, provider, model);
  const safe = normalizeChatOptions(providerOptions, options, provider, model);
  base.max_output_tokens = safe.maxTokens;
  const controls = prepareRequestControls(providerOptions, safe);
  let delivered = '';
  let reasoning = '';
  let reducer: ResponseEvents | undefined;
  const transport = new AbortController();
  const abort = () => transport.abort(controls.signal.reason);
  if (controls.signal.aborted) abort();
  else controls.signal.addEventListener('abort', abort, { once: true });
  try {
    let completed: ReturnType<typeof normalize>;
    if (streaming) {
      // Public APIPromise.asResponse() retains SDK request/auth/retry handling
      // while avoiding its raw-payload logging parser (openai 6.x thread.* frames).
      const response = await client.responses
        .create(
          { ...base, stream: true },
          { signal: transport.signal, timeout: controls.timeout },
        )
        .asResponse();
      if (
        !response.body ||
        !response.headers
          .get('content-type')
          ?.toLowerCase()
          .includes('text/event-stream')
      )
        invalid(provider);
      reducer = new ResponseEvents(provider, model);
      let sentinel = false;
      for await (const frame of sseFrames(response.body, {
        onClose: () => transport.abort(),
      })) {
        if (sentinel) invalid(provider);
        if (frame.data === '[DONE]') {
          if (!reducer.result) invalid(provider);
          sentinel = true;
          continue;
        }
        // Reject foreign named frames before parsing their potentially private data.
        if (frame.event && !frame.event.startsWith('response.'))
          invalid(provider);
        let event: unknown;
        try {
          event = JSON.parse(frame.data);
        } catch {
          invalid(provider);
        }
        if (frame.event && (!record(event) || frame.event !== event.type))
          invalid(provider);
        const delta = reducer.accept(event);
        if (delta !== undefined) {
          delivered += delta;
          yield { delta };
        }
      }
      if (controls.signal.aborted) throw controls.signal.reason;
      if (!reducer.result) invalid(provider);
      completed = reducer.result;
    } else {
      completed = normalize(
        await client.responses.create(base, {
          signal: controls.signal,
          timeout: controls.timeout,
        }),
        provider,
        model,
      );
    }
    if (controls.signal.aborted) throw controls.signal.reason;
    const { reply, uncounted } = completed;
    if (operation === 'stream' && reply.toolCalls?.length) invalid(provider);
    if (streaming) {
      if (!reply.content.startsWith(delivered)) invalid(provider);
      const remainder = reply.content.slice(delivered.length);
      if (remainder) yield { delta: remainder };
    }
    emitUsage(
      providerOptions,
      provider,
      operation,
      reply.model || model,
      reply.usage,
      start,
      options.usageTags,
      options,
      { finishReason: reply.finishReason, uncounted },
    );
    if (reply.refusal) options.onRefusal?.(reply.refusal);
    reasoning = reply.reasoning ?? '';
    options.onFinishReason?.(reply.finishReason ?? 'stop');
    yield { reply };
  } catch (error) {
    if (controls.didTimeout())
      throw new AIError(
        'Responses request timed out',
        'AI_TIMEOUT',
        provider,
        model,
      );
    if (options.signal?.aborted)
      throw new AIError(
        'Responses request aborted by caller',
        'AI_ABORTED',
        provider,
        model,
      );
    if (error instanceof AIError) throw error;
    if (error instanceof SSEFrameError) invalid(provider);
    const SDK = loadedOpenAISdk();
    if (SDK && error instanceof SDK.APIError) {
      if (error.status === 401 || error.status === 403)
        throw new AuthenticationError(provider);
      if (error.status === 413 || error.code === 'context_length_exceeded')
        throw new ContextLengthError(provider);
      if (error.status === 429) {
        // Reuse pacing/reset semantics, passing headers only so raw error text is never retained.
        throw rateLimitErrorFrom(
          provider,
          { headers: error.headers },
          { model },
        );
      }
    }
    // Provider failures may echo input or credentials. Keep errors prompt-free.
    throw new AIError('Responses request failed', 'API_ERROR', provider, model);
  } finally {
    reportReasoning(
      options.onReasoning,
      reasoning || reducer?.reasoningText || '',
    );
    transport.abort();
    controls.signal.removeEventListener('abort', abort);
    controls.cleanup();
  }
}
