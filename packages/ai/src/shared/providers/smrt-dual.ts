/**
 * `smrt-dual` Stereotax Dual-Head provider adapter.
 *
 * Connects to a `smrt-dual` FastAPI server exposing:
 * - `POST /v1/chat/completions` (OpenAI-compatible chat augmented with `stereotax` telemetry)
 * - `POST /v1/decide` (fast mid-layer `Bouncer -> Detective` cascade or live KV-reused JEV)
 * - `GET /v1/models`
 */

import { ValidationError } from '@happyvertical/utils';

import { rateLimitErrorFrom } from '../rate-limit';
import {
  normalizeBaseAIOptions,
  normalizeChatOptions,
  prepareRequestControls,
} from '../safety';
import type {
  AICapabilities,
  AIFinishReason,
  AIInterface,
  AIMessage,
  AIModel,
  AIRequestControls,
  AIResponse,
  AIToolCall,
  ChatOptions,
  CompletionOptions,
  DecisionAnswer,
  DecisionOptions,
  DecisionRequest,
  DecisionResult,
  DecisionValue,
  EmbeddingOptions,
  EmbeddingResponse,
  ImageDescriptionOptions,
  ImageEmbeddingOptions,
  ImageGenerationOptions,
  ImageGenerationResponse,
  MessageOptions,
  SmrtDualCascadeTrace,
  SmrtDualDecideBreakdown,
  SmrtDualDecideResult,
  SmrtDualDecisionMetadata,
  SmrtDualOptions,
  SmrtDualSensorMode,
  TokenUsage,
  TTSOptions,
  TTSResponse,
  VideoGenerationJob,
  VideoGenerationOptions,
  VideoGenerationResult,
  VideoGenerationStatusResult,
  Voice,
  VoiceCloneOptions,
  VoiceDesignOptions,
  VoiceListOptions,
} from '../types';
import {
  AIError,
  AuthenticationError,
  extractTextContent,
  ModelNotFoundError,
} from '../types';
import { emitUsage } from './usage';

const PROVIDER = 'smrt-dual';
const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBaseUrl(value: string | undefined): string {
  const raw = (value ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(
      'smrt-dual baseUrl must be an absolute http(s) URL',
      { provider: PROVIDER },
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ValidationError(
      'smrt-dual baseUrl must be an absolute http(s) URL',
      { provider: PROVIDER },
    );
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new ValidationError(
      'smrt-dual baseUrl must not contain credentials, query strings, or fragments',
      { provider: PROVIDER },
    );
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${url.origin}${path}`;
}

function numberArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const nums = value.filter(
    (item): item is number => typeof item === 'number' && Number.isFinite(item),
  );
  return nums.length === value.length ? nums : null;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseCascadeTrace(raw: unknown): SmrtDualCascadeTrace | null {
  if (!isRecord(raw)) return null;
  const bouncerLayer =
    optionalNumber(raw.bouncerLayer) ?? optionalNumber(raw.bouncer_layer) ?? 0;
  const bouncerProbs =
    numberArray(raw.bouncerProbs) ?? numberArray(raw.bouncer_probs) ?? [];
  const exitedEarly =
    optionalBoolean(raw.exitedEarly) ??
    optionalBoolean(raw.exited_early) ??
    (optionalBoolean(raw.escalated) !== undefined ? !raw.escalated : false);
  const bouncerArbitrate =
    optionalBoolean(raw.bouncerArbitrate) ??
    optionalBoolean(raw.bouncer_arbitrate) ??
    false;
  const borderlineEscalated =
    optionalBoolean(raw.borderlineEscalated) ??
    optionalBoolean(raw.borderline_escalated) ??
    optionalBoolean(raw.escalated);
  const verifierLayer =
    optionalNumber(raw.verifierLayer) ?? optionalNumber(raw.verifier_layer);
  const rawVerifierProbs =
    raw.verifierProbs !== undefined ? raw.verifierProbs : raw.verifier_probs;
  const verifierProbs =
    rawVerifierProbs === null ? null : numberArray(rawVerifierProbs);
  const rawVerifierArbitrate =
    raw.verifierArbitrate !== undefined
      ? raw.verifierArbitrate
      : raw.verifier_arbitrate;
  const verifierArbitrate =
    rawVerifierArbitrate === null
      ? null
      : optionalBoolean(rawVerifierArbitrate);
  const falseAlarmCancelled =
    optionalBoolean(raw.falseAlarmCancelled) ??
    optionalBoolean(raw.false_alarm_cancelled);
  const stage1Ms =
    optionalNumber(raw.stage1Ms) ??
    optionalNumber(raw.stage1_ms) ??
    optionalNumber(raw.bouncerLatencyMs);
  const stage2Ms =
    optionalNumber(raw.stage2Ms) ??
    optionalNumber(raw.stage2_ms) ??
    optionalNumber(raw.verifierLatencyMs);

  return {
    exitedEarly,
    bouncerLayer,
    bouncerProbs,
    bouncerArbitrate,
    ...(borderlineEscalated !== undefined ? { borderlineEscalated } : {}),
    ...(verifierLayer !== undefined ? { verifierLayer } : {}),
    ...(rawVerifierProbs !== undefined ? { verifierProbs } : {}),
    ...(rawVerifierArbitrate !== undefined ? { verifierArbitrate } : {}),
    ...(falseAlarmCancelled !== undefined ? { falseAlarmCancelled } : {}),
    ...(stage1Ms !== undefined ? { stage1Ms } : {}),
    ...(stage2Ms !== undefined ? { stage2Ms } : {}),
  };
}

function parseStereotaxMetadata(
  raw: unknown,
): SmrtDualDecisionMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const quorumHex =
    optionalString(raw.quorumHex) ?? optionalString(raw.quorum_hex) ?? null;
  const probs = numberArray(raw.probs);
  const nibbles =
    raw.nibbles !== undefined ? numberArray(raw.nibbles) : undefined;
  const arbitrated =
    optionalBoolean(raw.arbitrated) ?? optionalBoolean(raw.arbitrate) ?? false;
  const source = optionalString(raw.source);
  const rawCascade =
    raw.cascadeTrace !== undefined
      ? raw.cascadeTrace
      : raw.cascade_trace !== undefined
        ? raw.cascade_trace
        : raw.cascade;
  const cascadeTrace =
    rawCascade === null
      ? null
      : rawCascade !== undefined
        ? parseCascadeTrace(rawCascade)
        : undefined;
  const rawDocket =
    raw.clerkDocket !== undefined ? raw.clerkDocket : raw.clerk_docket;
  const clerkDocket = rawDocket === null ? null : optionalString(rawDocket);
  const latencyMs =
    optionalNumber(raw.latencyMs) ?? optionalNumber(raw.latency_ms);

  return {
    quorumHex,
    probs,
    ...(nibbles !== undefined ? { nibbles } : {}),
    arbitrated,
    ...(source !== undefined ? { source } : {}),
    ...(cascadeTrace !== undefined ? { cascadeTrace } : {}),
    ...(rawDocket !== undefined ? { clerkDocket } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
}

function parseBreakdown(raw: unknown): SmrtDualDecideBreakdown[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SmrtDualDecideBreakdown[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const question = optionalString(entry.question);
    if (question === undefined) continue;
    const pYesWhenA =
      optionalNumber(entry.pYesWhenA) ??
      optionalNumber(entry.p_yes_when_A) ??
      0;
    const pYesWhenB =
      optionalNumber(entry.pYesWhenB) ??
      optionalNumber(entry.p_yes_when_B) ??
      0;
    const debiasedPYes =
      optionalNumber(entry.debiasedPYes) ??
      optionalNumber(entry.debiased_p_yes) ??
      0;
    const biasSwing =
      optionalNumber(entry.biasSwing) ?? optionalNumber(entry.bias_swing) ?? 0;
    const flip1Raw = entry.flip1Logits ?? entry.flip1_logits;
    const flip2Raw = entry.flip2Logits ?? entry.flip2_logits;
    const topTokensRaw = entry.topTokens ?? entry.top_tokens;

    out.push({
      question,
      pYesWhenA,
      pYesWhenB,
      debiasedPYes,
      biasSwing,
      ...(isRecord(flip1Raw) &&
      typeof flip1Raw.A === 'number' &&
      typeof flip1Raw.B === 'number'
        ? { flip1Logits: { A: flip1Raw.A, B: flip1Raw.B } }
        : {}),
      ...(isRecord(flip2Raw) &&
      typeof flip2Raw.A === 'number' &&
      typeof flip2Raw.B === 'number'
        ? { flip2Logits: { A: flip2Raw.A, B: flip2Raw.B } }
        : {}),
      ...(Array.isArray(topTokensRaw)
        ? {
            topTokens: topTokensRaw.filter(
              (item): item is Record<string, unknown> => isRecord(item),
            ),
          }
        : {}),
    });
  }
  return out;
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const promptTokens =
    optionalNumber(raw.prompt_tokens) ?? optionalNumber(raw.promptTokens);
  const completionTokens =
    optionalNumber(raw.completion_tokens) ??
    optionalNumber(raw.completionTokens);
  const totalTokens =
    optionalNumber(raw.total_tokens) ?? optionalNumber(raw.totalTokens);
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens:
      totalTokens !== undefined && totalTokens >= prompt + completion
        ? totalTokens
        : prompt + completion,
  };
}

function parseToolCalls(raw: unknown): AIToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const calls: AIToolCall[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !isRecord(item.function)) continue;
    const id = optionalString(item.id) ?? '';
    const name = optionalString(item.function.name);
    if (!name) continue;
    const args =
      typeof item.function.arguments === 'string'
        ? item.function.arguments
        : JSON.stringify(item.function.arguments ?? {});
    calls.push({
      id,
      type: 'function',
      function: { name, arguments: args },
    });
  }
  return calls.length > 0 ? calls : undefined;
}

function normalizeFinishReason(
  raw: unknown,
  hasToolCalls: boolean,
): { finishReason: AIFinishReason; rawFinishReason?: string } {
  if (raw === null || raw === undefined || raw === '') {
    return { finishReason: hasToolCalls ? 'tool_calls' : 'stop' };
  }
  const value = String(raw);
  switch (value) {
    case 'stop':
      return { finishReason: hasToolCalls ? 'tool_calls' : 'stop' };
    case 'length':
    case 'tool_calls':
    case 'content_filter':
    case 'refusal':
      return { finishReason: value };
    default:
      return { finishReason: 'other', rawFinishReason: value };
  }
}

function serializeDecisionValue(value: DecisionValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Provider adapter for the `smrt-dual` Stereotax Dual-Head FastAPI server.
 */
export class SmrtDualProvider implements AIInterface {
  private readonly options: SmrtDualOptions;
  private readonly root: string;
  private readonly defaultSensorMode?: SmrtDualSensorMode;
  private readonly customFetch?: typeof fetch;

  constructor(options: SmrtDualOptions = { type: 'smrt-dual' }) {
    this.root = normalizeBaseUrl(options.baseUrl);
    this.defaultSensorMode = options.defaultSensorMode;
    this.customFetch = options.fetch;
    this.options = normalizeBaseAIOptions({ ...options, baseUrl: this.root });
  }

  private getFetch(): typeof fetch {
    return this.customFetch ?? globalThis.fetch;
  }

  private buildHeaders(hasBody: boolean): Record<string, string> {
    return {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(this.options.apiKey
        ? { Authorization: `Bearer ${this.options.apiKey}` }
        : {}),
      ...this.options.headers,
    };
  }

  private async mapHttpError(
    response: Response,
    path: string,
    model?: string,
  ): Promise<AIError> {
    if (response.status === 401) {
      return new AuthenticationError(PROVIDER);
    }
    let detail = '';
    try {
      detail = (await response.text()).trim();
    } catch {
      // Ignore body read failures on error responses
    }
    if (response.status === 404 && model) {
      return new ModelNotFoundError(model, PROVIDER);
    }
    if (response.status === 429) {
      return rateLimitErrorFrom(
        PROVIDER,
        { headers: response.headers, message: detail },
        { model },
      );
    }
    return new AIError(
      `smrt-dual ${path} failed (${response.status})${detail ? `: ${detail.slice(0, 500)}` : ''}`,
      'API_ERROR',
      PROVIDER,
      model,
      response.status >= 500,
    );
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    callOptions: AIRequestControls = {},
    model?: string,
  ): Promise<T> {
    const controls = prepareRequestControls(this.options, callOptions);
    const fetchFn = this.getFetch();
    try {
      const response = await fetchFn(`${this.root}${path}`, {
        method,
        headers: this.buildHeaders(body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controls.signal,
      });

      if (!response.ok) {
        throw await this.mapHttpError(response, path, model);
      }

      try {
        return (await response.json()) as T;
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new AIError(
            `smrt-dual ${path} returned invalid JSON`,
            'INVALID_RESPONSE',
            PROVIDER,
            model,
          );
        }
        throw error;
      }
    } catch (error) {
      if (controls.didTimeout()) {
        throw new AIError(
          `smrt-dual ${path} timed out after ${controls.timeout}ms`,
          'REQUEST_TIMEOUT',
          PROVIDER,
          model,
          true,
        );
      }
      if (controls.signal.aborted && !(error instanceof AIError)) {
        throw new AIError(
          `smrt-dual ${path} was aborted`,
          'REQUEST_ABORTED',
          PROVIDER,
          model,
        );
      }
      if (!(error instanceof AIError)) {
        throw new AIError(
          `Network error calling smrt-dual ${path}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          'NETWORK_ERROR',
          PROVIDER,
          model,
          true,
        );
      }
      throw error;
    } finally {
      controls.cleanup();
    }
  }

  private buildChatPayload(
    messages: AIMessage[],
    options: ChatOptions,
    stream: boolean,
  ): { payload: Record<string, unknown>; requestedModel?: string } {
    const requestedModel =
      options.model || this.options.defaultModel || undefined;
    const normalized = normalizeChatOptions(
      this.options,
      options,
      PROVIDER,
      requestedModel,
    );
    const sensorMode = options.stereotax?.mode ?? this.defaultSensorMode;

    const wireMessages = messages.map((msg) => ({
      role: msg.role,
      content:
        typeof msg.content === 'string'
          ? msg.content
          : extractTextContent(msg.content),
      ...(msg.name !== undefined ? { name: msg.name } : {}),
      ...(msg.tool_calls !== undefined ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.tool_call_id !== undefined
        ? { tool_call_id: msg.tool_call_id }
        : {}),
    }));

    const payload: Record<string, unknown> = {
      ...(requestedModel ? { model: requestedModel } : {}),
      messages: wireMessages,
      ...(options.maxTokens !== undefined
        ? { max_tokens: normalized.maxTokens }
        : {}),
      ...(options.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
      ...(options.topP !== undefined ? { top_p: options.topP } : {}),
      ...(options.stop !== undefined ? { stop: options.stop } : {}),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.toolChoice !== undefined
        ? { tool_choice: options.toolChoice }
        : {}),
      ...(options.responseFormat !== undefined
        ? { response_format: options.responseFormat }
        : {}),
      ...(stream ? { stream: true } : {}),
      ...(sensorMode ? { stereotax: { mode: sensorMode } } : {}),
    };

    return { payload, requestedModel };
  }

  async chat(
    messages: AIMessage[],
    options: ChatOptions = {},
  ): Promise<AIResponse> {
    const startedAt = Date.now();
    const { payload, requestedModel } = this.buildChatPayload(
      messages,
      options,
      false,
    );

    const body = await this.requestJson<Record<string, unknown>>(
      'POST',
      '/v1/chat/completions',
      payload,
      options,
      requestedModel,
    );

    if (!isRecord(body)) {
      throw new AIError(
        'smrt-dual chat response must be an object',
        'INVALID_RESPONSE',
        PROVIDER,
        requestedModel,
      );
    }

    const choices = Array.isArray(body.choices) ? body.choices : [];
    const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
    const message =
      firstChoice && isRecord(firstChoice.message)
        ? firstChoice.message
        : undefined;
    const content = typeof message?.content === 'string' ? message.content : '';
    const toolCalls = parseToolCalls(message?.tool_calls);
    const { finishReason, rawFinishReason } = normalizeFinishReason(
      firstChoice?.finish_reason,
      Boolean(toolCalls?.length),
    );
    const model = optionalString(body.model) || requestedModel || 'smrt-dual';
    const usage = parseUsage(body.usage);
    const stereotax = parseStereotaxMetadata(body.stereotax);

    emitUsage(
      this.options,
      PROVIDER,
      'chat',
      model,
      usage,
      startedAt,
      options.usageTags,
      options,
      { finishReason },
    );

    return {
      content,
      model,
      finishReason,
      ...(rawFinishReason ? { rawFinishReason } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(stereotax ? { stereotax } : {}),
    };
  }

  async complete(
    prompt: string,
    options: CompletionOptions = {},
  ): Promise<AIResponse> {
    return this.chat([{ role: 'user', content: prompt }], options);
  }

  async message(text: string, options: MessageOptions = {}): Promise<string> {
    const messages: AIMessage[] = [
      ...(options.history ?? []),
      { role: options.role ?? 'user', content: text },
    ];
    const response = await this.chat(messages, options);
    return response.content;
  }

  async *stream(
    messages: AIMessage[],
    options: ChatOptions = {},
  ): AsyncIterable<string> {
    const startedAt = Date.now();
    const { payload, requestedModel } = this.buildChatPayload(
      messages,
      options,
      true,
    );
    const controls = prepareRequestControls(this.options, options);
    const fetchFn = this.getFetch();

    try {
      const response = await fetchFn(`${this.root}/v1/chat/completions`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify(payload),
        signal: controls.signal,
      });

      if (!response.ok) {
        throw await this.mapHttpError(
          response,
          '/v1/chat/completions',
          requestedModel,
        );
      }

      const contentType = (
        response.headers.get('content-type') || ''
      ).toLowerCase();

      // Fallback for non-streaming JSON servers (e.g. smrt-dual FastAPI /v1/chat/completions)
      if (contentType.includes('application/json') || !response.body) {
        let body: Record<string, unknown>;
        try {
          body = (await response.json()) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof SyntaxError) {
            throw new AIError(
              'smrt-dual /v1/chat/completions returned invalid JSON',
              'INVALID_RESPONSE',
              PROVIDER,
              requestedModel,
            );
          }
          throw error;
        }
        const choices = Array.isArray(body.choices) ? body.choices : [];
        const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
        const message =
          firstChoice && isRecord(firstChoice.message)
            ? firstChoice.message
            : undefined;
        const content =
          typeof message?.content === 'string' ? message.content : '';
        const { finishReason } = normalizeFinishReason(
          firstChoice?.finish_reason,
          false,
        );
        const model =
          optionalString(body.model) || requestedModel || 'smrt-dual';
        const usage = parseUsage(body.usage);

        if (content) {
          options.onProgress?.(content);
          yield content;
        }
        emitUsage(
          this.options,
          PROVIDER,
          'stream',
          model,
          usage,
          startedAt,
          options.usageTags,
          options,
          { finishReason },
        );
        options.onFinishReason?.(finishReason);
        return;
      }

      // Standard OpenAI SSE stream (`data: {...}\n\n`)
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finishReason: AIFinishReason = 'stop';
      let model = requestedModel || 'smrt-dual';
      let usage: TokenUsage | undefined;

      const processLine = (line: string): string | undefined => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return undefined;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') return undefined;
        let chunk: unknown;
        try {
          chunk = JSON.parse(data);
        } catch {
          return undefined;
        }
        if (!isRecord(chunk)) return undefined;
        const chunkModel = optionalString(chunk.model);
        if (chunkModel) model = chunkModel;
        const chunkUsage = parseUsage(chunk.usage);
        if (chunkUsage) usage = chunkUsage;

        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
        if (firstChoice?.finish_reason) {
          finishReason = normalizeFinishReason(
            firstChoice.finish_reason,
            false,
          ).finishReason;
        }
        const delta =
          firstChoice && isRecord(firstChoice.delta)
            ? firstChoice.delta
            : undefined;
        if (typeof delta?.content === 'string' && delta.content.length > 0) {
          return delta.content;
        }
        const message =
          firstChoice && isRecord(firstChoice.message)
            ? firstChoice.message
            : undefined;
        if (
          typeof message?.content === 'string' &&
          message.content.length > 0
        ) {
          return message.content;
        }
        return undefined;
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const text = processLine(line);
            if (text !== undefined) {
              options.onProgress?.(text);
              yield text;
            }
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const line of buffer.split(/\r?\n/)) {
            const text = processLine(line);
            if (text !== undefined) {
              options.onProgress?.(text);
              yield text;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      emitUsage(
        this.options,
        PROVIDER,
        'stream',
        model,
        usage,
        startedAt,
        options.usageTags,
        options,
        { finishReason },
      );
      options.onFinishReason?.(finishReason);
    } catch (error) {
      if (controls.didTimeout()) {
        throw new AIError(
          `smrt-dual /v1/chat/completions timed out after ${controls.timeout}ms`,
          'REQUEST_TIMEOUT',
          PROVIDER,
          requestedModel,
          true,
        );
      }
      if (controls.signal.aborted && !(error instanceof AIError)) {
        throw new AIError(
          'smrt-dual /v1/chat/completions was aborted',
          'REQUEST_ABORTED',
          PROVIDER,
          requestedModel,
        );
      }
      if (!(error instanceof AIError)) {
        throw new AIError(
          `Network error calling smrt-dual /v1/chat/completions: ${
            error instanceof Error ? error.message : String(error)
          }`,
          'NETWORK_ERROR',
          PROVIDER,
          requestedModel,
          true,
        );
      }
      throw error;
    } finally {
      controls.cleanup();
    }
  }

  /**
   * Direct `smrt-dual` `POST /v1/decide` call.
   *
   * - When `questions` is omitted, runs the fast compiled `Bouncer -> Detective`
   *   mid-layer cascade.
   * - When `questions` is provided, runs live KV-reused order-debiased `JEV`
   *   Yes/No probing.
   */
  async decideQuorum(
    input: string,
    questions?: string[],
    options: DecisionOptions = {},
  ): Promise<SmrtDualDecideResult> {
    if (typeof input !== 'string' || !input.trim()) {
      throw new ValidationError('input must be a non-empty string', {
        provider: PROVIDER,
      });
    }
    const requestedModel =
      options.model || this.options.defaultModel || undefined;
    const body = await this.requestJson<Record<string, unknown>>(
      'POST',
      '/v1/decide',
      {
        input,
        ...(questions && questions.length > 0 ? { questions } : {}),
      },
      options,
      requestedModel,
    );

    if (!isRecord(body)) {
      throw new AIError(
        'smrt-dual /v1/decide response must be an object',
        'INVALID_RESPONSE',
        PROVIDER,
        requestedModel,
      );
    }

    const probs = numberArray(body.probs);
    if (!probs) {
      throw new AIError(
        'smrt-dual /v1/decide response must include numeric probs',
        'INVALID_RESPONSE',
        PROVIDER,
        requestedModel,
      );
    }

    const source =
      optionalString(body.source) ??
      (questions && questions.length > 0 ? 'shared_kv_jev' : 'cascade');
    const nibbles = numberArray(body.nibbles);
    const quorumHex =
      optionalString(body.quorumHex) ?? optionalString(body.quorum_hex) ?? null;
    const rawArbitrate =
      body.arbitrate !== undefined ? body.arbitrate : body.arbitrated;
    const arbitrate = typeof rawArbitrate === 'boolean' ? rawArbitrate : null;
    const latencyMs =
      optionalNumber(body.latencyMs) ?? optionalNumber(body.latency_ms) ?? 0;
    const rawCascade =
      body.cascadeTrace !== undefined ? body.cascadeTrace : body.cascade_trace;
    const cascadeTrace =
      rawCascade === null
        ? null
        : rawCascade !== undefined
          ? parseCascadeTrace(rawCascade)
          : undefined;
    const breakdown = parseBreakdown(body.breakdown);

    return {
      source,
      probs,
      nibbles,
      quorumHex,
      arbitrate,
      latencyMs,
      ...(cascadeTrace !== undefined ? { cascadeTrace } : {}),
      ...(breakdown !== undefined ? { breakdown } : {}),
    };
  }

  /**
   * Standard `AIInterface.decide()` adapter backed by `POST /v1/decide`.
   */
  async decide(
    request: DecisionRequest,
    options: DecisionOptions = {},
  ): Promise<DecisionResult> {
    if (request.state === null || request.state === undefined) {
      throw new ValidationError('state is required', { provider: PROVIDER });
    }
    const entries = Object.entries(request.questions || {});
    if (entries.length === 0) {
      throw new ValidationError('questions must not be empty', {
        provider: PROVIDER,
      });
    }

    const predicateQuestions: string[] = [];
    for (const [id, question] of entries) {
      if (!id.trim()) {
        throw new ValidationError('question IDs must not be empty', {
          provider: PROVIDER,
        });
      }
      if (question.type !== 'predicate') {
        throw new AIError(
          `smrt-dual decide() only supports predicate questions (received "${question.type}" for "${id}")`,
          'NOT_SUPPORTED',
          PROVIDER,
        );
      }
      predicateQuestions.push(serializeDecisionValue(question.instructions));
    }

    const startedAt = Date.now();
    const stateText = serializeDecisionValue(request.state);
    const quorum = await this.decideQuorum(
      stateText,
      predicateQuestions,
      options,
    );

    if (quorum.probs.length !== entries.length) {
      throw new AIError(
        `smrt-dual /v1/decide returned ${quorum.probs.length} probabilities for ${entries.length} questions`,
        'INVALID_RESPONSE',
        PROVIDER,
      );
    }

    const answers: Record<string, DecisionAnswer> = {};
    entries.forEach(([id], index) => {
      const probability = quorum.probs[index];
      if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
        throw new AIError(
          `smrt-dual /v1/decide probability for "${id}" must be between 0 and 1`,
          'INVALID_RESPONSE',
          PROVIDER,
        );
      }
      answers[id] = {
        type: 'predicate',
        probability,
      };
    });

    const model = options.model || this.options.defaultModel || 'smrt-dual';
    const details: Record<string, DecisionValue> = {
      source: quorum.source,
      latencyMs: quorum.latencyMs,
      ...(quorum.quorumHex !== null ? { quorumHex: quorum.quorumHex } : {}),
      ...(quorum.arbitrate !== null ? { arbitrate: quorum.arbitrate } : {}),
    };

    emitUsage(
      this.options,
      PROVIDER,
      'decide',
      model,
      undefined,
      startedAt,
      options.usageTags,
      options,
    );

    return {
      model,
      provenance: {
        provider: PROVIDER,
        model,
        details,
      },
      answers,
    };
  }

  async getModels(): Promise<AIModel[]> {
    const body = await this.requestJson<Record<string, unknown>>(
      'GET',
      '/v1/models',
    );
    const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
    return data
      .filter((entry): entry is Record<string, unknown> => isRecord(entry))
      .map((entry) => {
        const id = optionalString(entry.id) || 'smrt-dual';
        const ownedBy = optionalString(entry.owned_by);
        return {
          id,
          name: id,
          description: ownedBy
            ? `smrt-dual model (${ownedBy})`
            : 'smrt-dual Stereotax Dual-Head model',
          contextLength: optionalNumber(entry.context_length) ?? 32768,
          capabilities: ['chat', 'completion', 'decisions'],
          supportsFunctions: true,
          supportsVision: false,
        };
      });
  }

  async getCapabilities(): Promise<AICapabilities> {
    return {
      decisions: true,
      chat: true,
      completion: true,
      embeddings: false,
      streaming: true,
      functions: true,
      vision: false,
      fineTuning: false,
      imageEmbeddings: false,
      imageGeneration: false,
      videoGeneration: false,
      tts: false,
      voiceCloning: false,
      voiceDesign: false,
      maxContextLength: 32768,
      supportedOperations: [
        'chat',
        'completion',
        'streaming',
        'functions',
        'decide',
      ],
    };
  }

  async countTokens(text: string): Promise<number> {
    return Math.ceil(text.length / 4);
  }

  private unsupported(): never {
    throw new AIError(
      'This operation is not supported by the smrt-dual provider.',
      'NOT_SUPPORTED',
      PROVIDER,
    );
  }

  async embed(
    _text: string | string[],
    _options?: EmbeddingOptions,
  ): Promise<EmbeddingResponse> {
    return this.unsupported();
  }

  async embedImage(
    _image: string | Buffer,
    _options?: ImageEmbeddingOptions,
  ): Promise<EmbeddingResponse> {
    return this.unsupported();
  }

  async describeImage(
    _image: string | Buffer,
    _prompt?: string,
    _options?: ImageDescriptionOptions,
  ): Promise<string> {
    return this.unsupported();
  }

  async generateImage(
    _prompt: string,
    _options?: ImageGenerationOptions,
  ): Promise<ImageGenerationResponse> {
    return this.unsupported();
  }

  async submitVideoGenerationJob(
    _options: VideoGenerationOptions,
  ): Promise<VideoGenerationJob> {
    return this.unsupported();
  }

  async getVideoGenerationJob(
    _handle: VideoGenerationJob,
  ): Promise<VideoGenerationStatusResult> {
    return this.unsupported();
  }

  async fetchVideoGenerationResult(
    _handle: VideoGenerationJob,
  ): Promise<VideoGenerationResult> {
    return this.unsupported();
  }

  async cancelVideoGenerationJob(_handle: VideoGenerationJob): Promise<void> {
    return this.unsupported();
  }

  async validateVideoGenerationAccess(): Promise<boolean> {
    return this.unsupported();
  }

  async synthesizeSpeech(
    _text: string,
    _options?: TTSOptions,
  ): Promise<TTSResponse> {
    return this.unsupported();
  }

  streamSpeech(_text: string, _options?: TTSOptions): AsyncIterable<Buffer> {
    const error = new AIError(
      'TTS streaming is not supported by the smrt-dual provider.',
      'NOT_SUPPORTED',
      PROVIDER,
    );
    return {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
    };
  }

  async cloneVoice(_options: VoiceCloneOptions): Promise<Voice> {
    return this.unsupported();
  }

  async designVoice(_options: VoiceDesignOptions): Promise<Voice> {
    return this.unsupported();
  }

  async getVoices(_options?: VoiceListOptions): Promise<Voice[]> {
    return this.unsupported();
  }
}
