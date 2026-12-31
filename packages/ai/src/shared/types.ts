/**
 * Core types and interfaces for the AI library
 */

/**
 * Thinking level options for Gemini 3 models
 * Controls the amount of internal reasoning the model performs
 */
export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

/**
 * Cost and output limits applied to every generative request.
 *
 * Provider instances merge partial overrides with the exported safe defaults.
 */
/**
 * Why a generation stopped, normalised across providers. `'other'` means the
 * server reported a reason outside this set (e.g. vLLM `abort`): treat the
 * reply as possibly incomplete. Only the OpenAI-compatible providers report
 * it today; see {@link AIResponse.rawFinishReason} for the server's value.
 * `'refusal'` is Claude declining the request (see {@link AIRefusal}); it is
 * reported by the Anthropic and Bedrock providers and by gateways that
 * forward the reason.
 */
export type AIFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'refusal'
  | 'other';

/**
 * Why Claude declined a request (`stop_reason: 'refusal'` with
 * `stop_details`). Distinct from `'content_filter'`, which is a server-side
 * content filter on OpenAI-compatible APIs: a refusal is the model's own
 * safety classifiers declining, the reply is empty or partial, and retrying
 * the same request will usually be declined again.
 */
export interface AIRefusal {
  /**
   * Refusal category from `stop_details.category`, an open set (e.g.
   * `'cyber'`, `'bio'`, `'reasoning_extraction'`, `'frontier_llm'`). `null`
   * when the provider gave none.
   */
  category: string | null;

  /** Human-readable `stop_details.explanation`, or `null`. */
  explanation: string | null;
}

/**
 * Automatic continuation when a reply stops on its output limit. `true`
 * allows up to 3 extra requests; pass `{ maxContinuations }` to change that.
 * Never applies to tool calls or JSON output.
 */
export type ContinueOnLengthOption =
  | boolean
  | {
      /** Extra requests allowed after the first (default 3). */
      maxContinuations?: number;
    };

export interface AIGenerationLimits {
  /**
   * Hard ceiling on text tokens a single request may generate. Defaults to a
   * high value (131072) so explicit caller `maxTokens` is bounded by the model
   * rather than by this package; set it to enforce a deployment-wide cap.
   */
  maxOutputTokens: number;

  /**
   * Output tokens used when the caller passes no `maxTokens` (default 4096,
   * never above `maxOutputTokens`).
   */
  defaultOutputTokens?: number;

  /** Maximum reasoning/thinking tokens a single request may generate. */
  maxReasoningTokens: number;

  /** Maximum images a single image-generation request may produce. */
  maxImagesPerRequest: number;

  /** Behavior when a request exceeds one of the configured limits. */
  onExceeded: 'error' | 'clamp';
}

/** Provider-neutral reasoning controls for a single generation request. */
export interface AIReasoningOptions {
  /**
   * Reasoning effort. `'xhigh'` and `'max'` exist for Claude: on Claude 4.6+
   * models (Anthropic, Bifrost, Bedrock) the effort is sent as
   * `output_config.effort` and adaptive thinking is used instead of a token
   * budget, so `maxTokens` is not turned into `budget_tokens` there. On
   * Opus/Sonnet 4.6 `'xhigh'` is sent as `'high'`; `'none'` and `'minimal'`
   * are sent as `'low'` because Claude's thinking cannot be set to zero by
   * effort. Other providers treat `'xhigh'` and `'max'` as `'high'` unless
   * their API accepts them (OpenAI and LiteLLM forward the value as given).
   */
  effort?: 'none' | GeminiThinkingLevel | 'xhigh' | 'max';
  maxTokens?: number;
  includeThoughts?: boolean;
}

/** Request-scoped cancellation, timeout, and reasoning controls. */
export interface AIRequestControls {
  /** Caller cancellation signal. Provider timeouts are composed with this signal. */
  signal?: AbortSignal;

  /**
   * Request timeout in milliseconds. Overrides the provider default. With
   * `rateLimit` pacing it covers the whole call, including time queued for the
   * rate-limit key and retry waits.
   */
  timeout?: number;

  /** Provider-neutral reasoning controls. */
  reasoning?: AIReasoningOptions;

  /** Sanitized dimensions attached to lifecycle and usage events. */
  usageTags?: Record<string, string>;
}

/** Operations reported through {@link AIRequestEvent}. */
export type AIRequestOperation =
  | 'decide'
  | 'chat'
  | 'complete'
  | 'message'
  | 'embed'
  | 'embedImage'
  | 'describeImage'
  | 'generateImage'
  | 'stream'
  | 'synthesizeSpeech'
  | 'streamSpeech'
  | 'submitVideoGenerationJob'
  | 'getVideoGenerationJob'
  | 'fetchVideoGenerationResult'
  | 'cancelVideoGenerationJob';

/** Terminal lifecycle state for a provider request. */
export type AIRequestStatus =
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'aborted'
  | 'rejected';

/**
 * Prompt-free request lifecycle event.
 *
 * This intentionally excludes request and response content and credentials.
 */
export interface AIRequestEvent {
  provider: string;
  model: string;
  operation: AIRequestOperation;
  status: AIRequestStatus;
  attempts: number;
  requestedMaxOutputTokens?: number;
  effectiveMaxOutputTokens?: number;
  duration: number;
  errorCode?: string;
  tags?: Record<string, string>;
}

/**
 * Supported AI provider types
 */
export const AI_PROVIDER_TYPES = [
  'openai',
  'chatgpt-plan',
  'litellm',
  'bifrost',
  'ollama',
  'gemini',
  'anthropic',
  'huggingface',
  'bedrock',
  'claude-cli',
  'qwen3-tts',
  'openai-compat-video',
  'byteplus-modelark',
  'seevio',
  'sd-server',
  'comfyui',
  'typesafe',
  'laya',
  'smrt-dual',
  'webllm',
] as const;

/**
 * Supported AI provider type union
 */
export type AIProviderType = (typeof AI_PROVIDER_TYPES)[number];

/**
 * Provider-neutral prompt-cache hint. `true` asks for the provider's default
 * ephemeral cache; `{ ttl }` picks the lifetime (`'5m'` default, `'1h'`).
 *
 * The hint marks the end of a cacheable prefix: everything up to and
 * including the marked content (tools, then system, then messages, in that
 * order) may be cached. It is forwarded as `cache_control: { type:
 * 'ephemeral' }` (plus `ttl` when set) by the Anthropic provider and by the
 * Bifrost provider, and ignored by every other provider. Providers cap the
 * number of marked prefixes (Anthropic allows 4) and enforce a minimum
 * cacheable size; neither is checked here.
 */
export type AICacheHint = true | { ttl?: '5m' | '1h' };

/**
 * Text content part for multimodal messages
 */
export interface TextContentPart {
  type: 'text';
  text: string;
  /**
   * Cache the prompt prefix up to and including this part. See
   * {@link AICacheHint}.
   */
  cacheHint?: AICacheHint;
}

/**
 * Image content part for vision-capable models
 */
export interface ImageContentPart {
  type: 'image_url';
  image_url: {
    /** Image URL (http/https) or base64 data URL */
    url: string;
    /** Image detail level for processing */
    detail?: 'auto' | 'low' | 'high';
  };
}

/**
 * Union type for all content parts in multimodal messages
 */
export type ContentPart = TextContentPart | ImageContentPart;

/**
 * Extract text content from a message content field.
 *
 * Handles both simple string content and multimodal content arrays,
 * extracting only the text parts and concatenating them.
 *
 * @param content - The message content (string or ContentPart array)
 * @returns The extracted text content
 */
export function extractTextContent(content: string | ContentPart[]): string {
  if (typeof content === 'string') {
    return content;
  }
  // Extract text from content parts
  return content
    .filter((part): part is TextContentPart => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

/**
 * AI message structure for chat interactions
 *
 * Supports both simple string content and multimodal content arrays
 * for vision-capable models.
 *
 * @example Simple text message
 * ```typescript
 * const message: AIMessage = {
 *   role: 'user',
 *   content: 'Hello, how are you?'
 * };
 * ```
 *
 * @example Multimodal message with image
 * ```typescript
 * const message: AIMessage = {
 *   role: 'user',
 *   content: [
 *     { type: 'text', text: 'What is in this image?' },
 *     { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
 *   ]
 * };
 * ```
 */
export interface AIMessage {
  /**
   * Role of the message sender
   */
  role: 'system' | 'user' | 'assistant' | 'function' | 'tool';

  /**
   * Content of the message.
   *
   * Can be a simple string for text-only messages, or an array of content parts
   * for multimodal messages (e.g., text + images for vision models).
   */
  content: string | ContentPart[];

  /**
   * Cache the prompt prefix up to and including this message (its last text
   * part when `content` is an array). On a `role: 'system'` message this
   * caches the system prompt. See {@link AICacheHint}.
   */
  cacheHint?: AICacheHint;

  /**
   * Optional name for the message sender.
   *
   * On `role: 'tool'` messages this is the name of the function that
   * produced the result. It is optional: providers that need it (Gemini,
   * Ollama) resolve it from the matching assistant `tool_calls` entry via
   * `tool_call_id` when it is omitted.
   */
  name?: string;

  /**
   * Tool calls requested by the model (assistant messages only).
   *
   * Pass `AIResponse.toolCalls` back here unchanged when continuing a tool
   * loop so every provider can replay the call with its original id.
   */
  tool_calls?: AIToolCall[];

  /**
   * Id of the tool call this message answers (`role: 'tool'` messages only).
   *
   * Required by OpenAI-compatible APIs (`tool_call_id`), Anthropic
   * (`tool_use_id`) and Bedrock (`toolUseId`) to pair a tool result with
   * the assistant tool call that requested it.
   */
  tool_call_id?: string;
}

/**
 * A function call requested by the model.
 *
 * Returned in `AIResponse.toolCalls` and replayed in `AIMessage.tool_calls`.
 */
export interface AIToolCall {
  /**
   * Call id, echoed back as `AIMessage.tool_call_id` on the tool result
   */
  id: string;
  type: 'function';
  function: {
    name: string;
    /**
     * JSON-encoded call arguments
     */
    arguments: string;
  };
  /**
   * Opaque provider signature that must be replayed with the call.
   *
   * Set by Gemini (thought signatures, required by Gemini 3 function
   * calling). Other providers ignore it.
   */
  thoughtSignature?: string;
  /**
   * Anthropic extended-thinking blocks that opened the assistant turn which
   * requested this call, with their signatures, in their original order.
   *
   * Set on the first tool call of a response when extended thinking is
   * enabled. Anthropic requires a replayed assistant `tool_use` turn to start
   * with its thinking blocks while thinking is enabled, so replay
   * `response.toolCalls` unchanged (and persist this field if you store
   * the conversation). Other providers ignore it.
   */
  thinkingBlocks?: AIThinkingBlock[];
}

/**
 * An Anthropic extended-thinking content block, kept opaque for replay.
 */
export type AIThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

/** OpenAI-compatible response formats; support depends on the selected provider. */
export type AIResponseFormat =
  | { type: 'text' | 'json_object' }
  | {
      type: 'json_schema';
      json_schema: {
        name: string;
        description?: string;
        schema: Record<string, unknown>;
        strict?: boolean;
      };
    };

/**
 * Options for chat completion requests
 */
export interface ChatOptions extends AIRequestControls, OllamaContextOptions {
  /**
   * Model to use for completion
   */
  model?: string;

  /**
   * Maximum number of tokens to generate
   */
  maxTokens?: number;

  /**
   * Sampling temperature (0-2)
   */
  temperature?: number;

  /**
   * Top-p sampling parameter
   */
  topP?: number;

  /**
   * Number of completions to generate
   */
  n?: number;

  /**
   * Sequences that stop generation
   */
  stop?: string | string[];

  /**
   * Whether to stream the response
   */
  stream?: boolean;

  /**
   * Penalty for frequency of tokens
   */
  frequencyPenalty?: number;

  /**
   * Penalty for presence of tokens
   */
  presencePenalty?: number;

  /**
   * User identifier for monitoring
   */
  user?: string;

  /**
   * Available tools/functions
   */
  tools?: AITool[];

  /**
   * Tool choice behavior
   */
  toolChoice?:
    | 'auto'
    | 'none'
    | { type: 'function'; function: { name: string } };

  /**
   * Response format specification
   */
  responseFormat?: AIResponseFormat;

  /**
   * JSON Schema the reply must satisfy, as an object or a serialized string.
   * Implies JSON output. Honored only by providers that constrain decoding
   * with a grammar (`webllm`), where the model cannot emit a value outside
   * the schema (e.g. an enum); other providers ignore it, so still validate.
   */
  responseSchema?: Record<string, unknown> | string;

  /**
   * Random seed for deterministic results
   */
  seed?: number;

  /**
   * Callback for streaming responses
   */
  onProgress?: (chunk: string) => void;

  /**
   * Called by streaming adapters when the reply ends, with the normalised
   * finish reason. Used for continuation; also useful to detect truncation.
   */
  onFinishReason?: (reason: AIFinishReason) => void;

  /**
   * Called by streaming adapters when a Claude stream ends in a refusal,
   * just before `onFinishReason('refusal')`, with the refusal details.
   */
  onRefusal?: (refusal: AIRefusal) => void;

  /**
   * Called by streaming adapters once when the stream ends, with the
   * reasoning text accumulated from its reasoning deltas (vLLM
   * `reasoning_content`/`reasoning`, Ollama `thinking`). It also runs when
   * the stream fails, is aborted, or the consumer stops iterating early, with
   * whatever arrived first, so it is a diagnostic, not a completion signal.
   * Not called when no reasoning arrived. Errors it throws are swallowed.
   * `chat()` returns the same text as {@link AIResponse.reasoning}.
   */
  onReasoning?: (reasoning: string) => void;

  /**
   * Extra chat-template arguments sent as `chat_template_kwargs` by the
   * OpenAI-compatible providers (`openai`, `litellm`, `bifrost`), for servers
   * such as vLLM and SGLang that apply them to the model's chat template, e.g.
   * `{ enable_thinking: false }` to switch thinking off for one request.
   * Must be a plain JSON object (at most 8192 bytes serialized, 4 levels
   * deep, 32 entries per object or array); invalid values throw
   * `AI_INVALID_CHAT_TEMPLATE_KWARGS` before any request is sent (the error
   * locates the entry by position, never by key name or value). An empty
   * object is not sent. The `openai` provider throws `AI_UNSUPPORTED_OPTION`
   * when its resolved base URL is the hosted `api.openai.com`, which does not
   * accept the field. Other providers ignore it.
   */
  chatTemplateKwargs?: Record<string, unknown>;

  /**
   * Continue a reply that stopped on its output limit and return the stitched
   * text. Off by default; ignored for tools and JSON output. Each part is a
   * separate request bounded by the output ceiling.
   */
  continueOnLength?: ContinueOnLengthOption;

  /**
   * Thinking level for providers that expose reasoning controls.
   * Gemini 3 models use named levels:
   * - 'minimal': No thinking for most queries (Gemini 3 Flash only)
   * - 'low': Minimizes latency and cost, good for simple tasks
   * - 'medium': Balanced thinking for most tasks (Gemini 3 Flash only)
   * - 'high': Maximizes reasoning depth (default for Gemini 3)
   *
   * Ollama also accepts `false` to explicitly disable visible/internal thinking
   * for models that support it.
   * @deprecated Use `reasoning.effort` and `reasoning.maxTokens` instead.
   */
  thinkingLevel?: GeminiThinkingLevel | false;

  /**
   * Whether to include the model's internal thoughts in the response
   * Only applicable for Gemini 3 models with thinking enabled
   * @deprecated Use `reasoning.includeThoughts` instead.
   */
  includeThoughts?: boolean;

  /**
   * Custom tags to attach to the usage event for this call.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;

  /**
   * Optional Stereotax Dual-Head sensor override for `smrt-dual` chat completions.
   */
  stereotax?: {
    mode?: SmrtDualSensorMode;
  };
}

/**
 * Options for text completion requests (non-chat models)
 */
export interface CompletionOptions
  extends AIRequestControls,
    OllamaContextOptions {
  /**
   * Model to use for completion
   */
  model?: string;

  /**
   * Maximum number of tokens to generate
   */
  maxTokens?: number;

  /**
   * Sampling temperature
   */
  temperature?: number;

  /**
   * Top-p sampling parameter
   */
  topP?: number;

  /**
   * Number of completions to generate
   */
  n?: number;

  /**
   * Sequences that stop generation
   */
  stop?: string | string[];

  /**
   * Whether to stream the response
   */
  stream?: boolean;

  /**
   * Callback for streaming responses
   */
  onProgress?: (chunk: string) => void;

  /**
   * Continue a reply that stopped on its output limit and return the stitched
   * text. Off by default; ignored for tools and JSON output. Each part is a
   * separate request bounded by the output ceiling.
   */
  continueOnLength?: ContinueOnLengthOption;

  /**
   * Custom tags to attach to the usage event for this call.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;

  /**
   * Optional Stereotax Dual-Head sensor override for `smrt-dual` chat completions.
   */
  stereotax?: {
    mode?: SmrtDualSensorMode;
  };
}

/**
 * Options for embedding generation
 */
export interface EmbeddingOptions {
  /**
   * Model to use for embeddings
   */
  model?: string;

  /**
   * User identifier for monitoring
   */
  user?: string;

  /**
   * Encoding format for embeddings
   */
  encodingFormat?: 'float' | 'base64';

  /**
   * Number of dimensions for the embedding
   */
  dimensions?: number;

  /**
   * Custom tags to attach to the usage event for this call.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;

  /**
   * Optional Stereotax Dual-Head sensor override for `smrt-dual` chat completions.
   */
  stereotax?: {
    mode?: SmrtDualSensorMode;
  };
}

/**
 * Options for image embedding generation
 */
export interface ImageEmbeddingOptions {
  /**
   * Model to use for image embeddings
   * - Gemini: 'multimodalembedding@001' or similar
   * - OpenAI: Uses describe-then-embed with text-embedding-3-small
   */
  model?: string;

  /**
   * Number of dimensions for the embedding output
   */
  dimensions?: number;

  /**
   * User identifier for monitoring
   */
  user?: string;

  /**
   * Per-call tags for usage events.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;
}

/**
 * Options for image description generation
 */
export interface ImageDescriptionOptions extends AIRequestControls {
  /**
   * Model to use for image description
   * - OpenAI: defaults to 'gpt-4o'
   * - Gemini: defaults to 'gemini-2.5-flash'
   */
  model?: string;

  /**
   * Maximum tokens for the description
   */
  maxTokens?: number;

  /**
   * Detail level for image processing (OpenAI-specific)
   */
  detail?: 'auto' | 'low' | 'high';
}

/** Named provider settings come from the deployment. Only the selected adapter reads them. */
export interface MediaGenerationOptions<Settings extends object = object>
  extends AIRequestControls {
  providerOptions?: Settings;
  seed?: number;
  steps?: number;
  negativePrompt?: string;
  /** Exact pixel dimensions, supplied together. */
  width?: number;
  height?: number;
}

/** A non-terminal snapshot. Progress is relative to this stage when stage is present. */
export interface ImageGenerationProgress {
  jobId: string;
  status: 'queued' | 'running';
  stage?: string;
  progress?: number;
}

/** Options for image generation. */
export interface ImageGenerationOptions<Settings extends object = object>
  extends MediaGenerationOptions<Settings> {
  /** Denoising strength from 0 to 1 for an initialized edit. */
  editStrength?: number;
  /** Ordered conditioning pictures, separate from the initial imageInput. */
  referenceImages?: VideoGenerationReferenceImage[];
  onProgress?: (event: ImageGenerationProgress) => void | Promise<void>;

  /**
   * Model to use for image generation
   * - OpenAI: 'dall-e-3' (default), 'dall-e-2'
   * - Gemini: 'imagen-3.0-generate-002' (default)
   */
  model?: string;

  /**
   * Input image for image-to-image workflows
   * Can be a URL (http/https), base64 data URL, or Buffer
   */
  imageInput?: string | Buffer;

  /**
   * Aspect ratio for the generated image
   * e.g., "16:9", "1:1", "4:3", "3:4", "9:16"
   */
  aspectRatio?: string;

  /**
   * Output format for the generated image
   * - 'buffer': Returns raw image bytes (default)
   * - 'base64': Returns base64-encoded string
   * - 'url': Returns temporary URL (provider-dependent, may expire)
   */
  outputFormat?: 'buffer' | 'base64' | 'url';

  /**
   * Number of images to generate (provider-dependent)
   * - DALL-E 3: Only 1 supported
   * - Imagen 3: 1-4 supported
   */
  n?: number;

  /**
   * Image style (OpenAI DALL-E 3 specific)
   */
  style?: 'vivid' | 'natural';

  /**
   * Quality setting
   * - OpenAI: 'standard' | 'hd'
   */
  quality?: string;

  /**
   * Size specification (for providers that use fixed sizes)
   * - OpenAI DALL-E 3: '1024x1024' | '1792x1024' | '1024x1792'
   */
  size?: string;
}

/**
 * Response from image generation
 */
export interface ImageGenerationResponse {
  provider?: string;
  jobId?: string;
  /**
   * Generated image(s) - format depends on outputFormat option
   */
  images: Array<{
    /**
     * Image data - Buffer for 'buffer' format, string for 'base64' or 'url'
     */
    data: Buffer | string;
    /**
     * MIME type of the image (e.g., 'image/png', 'image/jpeg')
     */
    mimeType: string;
    /**
     * Revised prompt (if provider modified the original)
     */
    revisedPrompt?: string;
    /** Provider output metadata, such as a ComfyUI file descriptor. */
    raw?: Record<string, unknown>;
  }>;

  /**
   * Model used for generation
   */
  model?: string;
}

/**
 * Options for simple message requests (convenience method)
 * This provides a simpler interface than chat() for single-turn interactions
 */
export interface MessageOptions
  extends AIRequestControls,
    OllamaContextOptions {
  /**
   * Model to use for completion
   */
  model?: string;

  /**
   * Role of the message sender (default: 'user')
   */
  role?: 'user' | 'assistant' | 'system';

  /**
   * Conversation history (previous messages)
   */
  history?: AIMessage[];

  /**
   * Maximum number of tokens to generate
   */
  maxTokens?: number;

  /**
   * Sampling temperature (0-2)
   */
  temperature?: number;

  /**
   * Top-p sampling parameter
   */
  topP?: number;

  /**
   * Sequences that stop generation
   */
  stop?: string | string[];

  /**
   * Whether to stream the response
   */
  stream?: boolean;

  /**
   * Penalty for frequency of tokens
   */
  frequencyPenalty?: number;

  /**
   * Penalty for presence of tokens
   */
  presencePenalty?: number;

  /**
   * Response format specification
   */
  responseFormat?: AIResponseFormat;

  /**
   * JSON Schema the reply must satisfy, as an object or a serialized string.
   * Implies JSON output. Honored only by providers that constrain decoding
   * with a grammar (`webllm`), where the model cannot emit a value outside
   * the schema (e.g. an enum); other providers ignore it, so still validate.
   */
  responseSchema?: Record<string, unknown> | string;

  /**
   * Random seed for deterministic results
   */
  seed?: number;

  /**
   * Available tools/functions
   */
  tools?: AITool[];

  /**
   * Tool choice behavior
   */
  toolChoice?:
    | 'auto'
    | 'none'
    | { type: 'function'; function: { name: string } };

  /**
   * Callback for streaming responses
   */
  onProgress?: (chunk: string) => void;

  /**
   * Continue a reply that stopped on its output limit and return the stitched
   * text. Off by default; ignored for tools and JSON output. Each part is a
   * separate request bounded by the output ceiling.
   */
  continueOnLength?: ContinueOnLengthOption;

  /**
   * Custom tags to attach to the usage event for this call.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;

  /**
   * Optional Stereotax Dual-Head sensor override for `smrt-dual` chat completions.
   */
  stereotax?: {
    mode?: SmrtDualSensorMode;
  };
}

/**
 * Tool/function definition for AI models
 */
export interface AITool {
  /**
   * Type of tool
   */
  type: 'function';

  /**
   * Function definition
   */
  function: {
    /**
     * Function name
     */
    name: string;

    /**
     * Function description
     */
    description?: string;

    /**
     * JSON schema for function parameters
     */
    parameters?: Record<string, any>;
  };
}

/**
 * Model information structure
 */
export interface AIModel {
  /** Local catalog category and server-side path, when disclosed. */
  category?: string;
  path?: string;
  /**
   * Model identifier
   */
  id: string;

  /**
   * Human-readable model name
   */
  name: string;

  /**
   * Model description
   */
  description?: string;

  /**
   * Maximum context length in tokens
   */
  contextLength: number;

  /**
   * Supported capabilities
   */
  capabilities: string[];

  /**
   * Whether the model supports function calling
   */
  supportsFunctions: boolean;

  /**
   * Whether the model supports vision/multimodal input
   */
  supportsVision: boolean;

  /**
   * Cost per input token (if available)
   */
  inputCostPer1k?: number;

  /**
   * Cost per output token (if available)
   */
  outputCostPer1k?: number;
}

/**
 * Budget configuration for AI gateway admin operations.
 *
 * Providers translate this to their native field names:
 * - Bifrost: `budget.max_limit` / `budget.reset_duration`
 * - LiteLLM: `max_budget` / `budget_duration`
 */
export interface AIAdminBudget {
  /**
   * Maximum spend in USD.
   */
  maxLimit?: number;

  /**
   * Reset duration such as `1h`, `1d`, `30d`, or `1M`.
   */
  resetDuration?: string;

  /**
   * Bifrost only: reset at calendar boundaries for day/week/month/year periods.
   */
  calendarAligned?: boolean;
}

/**
 * Rate-limit configuration for AI gateway admin operations.
 */
export interface AIAdminRateLimit {
  /**
   * Provider-agnostic token limit.
   *
   * Bifrost maps this to `token_max_limit`; LiteLLM maps it to `tpm_limit`.
   */
  tokenMaxLimit?: number;

  /**
   * Bifrost token reset duration such as `1h`.
   */
  tokenResetDuration?: string;

  /**
   * Provider-agnostic request limit.
   *
   * Bifrost maps this to `request_max_limit`; LiteLLM maps it to `rpm_limit`.
   */
  requestMaxLimit?: number;

  /**
   * Bifrost request reset duration such as `1m`.
   */
  requestResetDuration?: string;

  /**
   * LiteLLM tokens-per-minute limit. Overrides `tokenMaxLimit` for LiteLLM.
   */
  tpmLimit?: number;

  /**
   * LiteLLM requests-per-minute limit. Overrides `requestMaxLimit` for LiteLLM.
   */
  rpmLimit?: number;
}

/**
 * Bifrost virtual-key routing configuration.
 */
export interface AIAdminProviderConfig {
  /**
   * Provider identifier such as `openai` or `anthropic`.
   */
  provider: string;

  /**
   * Routing weight for this provider.
   */
  weight?: number;

  /**
   * Models this virtual key may use for the provider.
   */
  allowedModels?: string[];

  /**
   * Bifrost provider key IDs that this virtual key may use.
   */
  keyIds?: string[];
}

/**
 * Options for creating a gateway-scoped project.
 *
 * In Bifrost, projects are implemented as governance teams, optionally attached
 * to a customer via `tenantId`. In LiteLLM, projects are implemented as teams.
 */
export interface CreateAIProjectOptions {
  /**
   * Stable project ID. LiteLLM requires one; if omitted, a slug is derived from
   * the tenant and project name. Bifrost generates its own team ID.
   */
  id?: string;

  /**
   * Human-readable project name.
   */
  name: string;

  /**
   * Tenant/customer identifier to attach the project to where supported.
   */
  tenantId?: string;

  /**
   * Human-readable description. Stored in metadata for providers that support it.
   */
  description?: string;

  /**
   * Models the project may access.
   */
  models?: string[];

  /**
   * Shared project budget.
   */
  budget?: AIAdminBudget;

  /**
   * Shared project rate limits.
   */
  rateLimit?: AIAdminRateLimit;

  /**
   * Provider-specific metadata.
   */
  metadata?: Record<string, unknown>;

  /**
   * Whether the project should be blocked on creation where supported.
   */
  isBlocked?: boolean;

  /**
   * Provider-specific request body overrides.
   */
  raw?: Record<string, unknown>;
}

/**
 * Gateway project descriptor returned by admin providers.
 */
export interface AIAdminProject {
  /**
   * Provider project ID.
   */
  id: string;

  /**
   * Human-readable project name.
   */
  name: string;

  /**
   * Tenant/customer identifier where available.
   */
  tenantId?: string;

  /**
   * Provider budget ID where available.
   */
  budgetId?: string;

  /**
   * Admin provider that created this project.
   */
  provider: string;

  /**
   * Raw provider response.
   */
  raw?: unknown;
}

/**
 * Options for creating a gateway virtual key.
 */
export interface CreateAIVirtualKeyOptions {
  /**
   * Human-readable key name or alias.
   */
  name: string;

  /**
   * Human-readable key description.
   */
  description?: string;

  /**
   * Project/team ID to attach the key to.
   */
  projectId?: string;

  /**
   * Tenant/customer ID to attach the key to when no project is supplied, or to
   * record in LiteLLM metadata.
   */
  tenantId?: string;

  /**
   * Optional end-user ID associated with the key.
   */
  userId?: string;

  /**
   * Models this key may access.
   */
  models?: string[];

  /**
   * Bifrost provider routing configuration.
   */
  providerConfigs?: AIAdminProviderConfig[];

  /**
   * Key-level budget.
   */
  budget?: AIAdminBudget;

  /**
   * Key-level rate limits.
   */
  rateLimit?: AIAdminRateLimit;

  /**
   * Key duration such as `30d`, `1h`, or `permanent` where supported.
   */
  duration?: string;

  /**
   * Provider-specific metadata.
   */
  metadata?: Record<string, unknown>;

  /**
   * Bifrost provider API key IDs this virtual key may use. Use `["*"]` to allow
   * all configured provider keys.
   */
  keyIds?: string[];

  /**
   * Whether the key should be active on creation.
   */
  isActive?: boolean;

  /**
   * LiteLLM model aliases for this key.
   */
  aliases?: Record<string, string>;

  /**
   * LiteLLM key-specific config.
   */
  config?: Record<string, unknown>;

  /**
   * LiteLLM key-specific permissions.
   */
  permissions?: Record<string, unknown>;

  /**
   * Provider-specific request body overrides.
   */
  raw?: Record<string, unknown>;
}

/**
 * Gateway virtual key descriptor returned by admin providers.
 */
export interface AIVirtualKey {
  /**
   * Stable, non-secret handle for this key. Pass it to
   * {@link AIAdminInterface.updateVirtualKey} and
   * {@link AIAdminInterface.deleteVirtualKey}; persist it instead of the key
   * value.
   *
   * - Bifrost: the governance virtual-key ID.
   * - LiteLLM: the hashed token (`token_id`), never the key value.
   */
  id?: string;

  /**
   * Human-readable key name or alias.
   */
  name?: string;

  /**
   * Newly generated key value. Only {@link AIAdminInterface.createVirtualKey}
   * sets it; every other admin method leaves it unset and redacts key values
   * from `raw`.
   */
  key?: string;

  /**
   * Masked key value or key name, when provided.
   */
  maskedKey?: string;

  /**
   * Attached project/team ID.
   */
  projectId?: string;

  /**
   * Attached tenant/customer ID.
   */
  tenantId?: string;

  /**
   * Expiration timestamp where supported.
   */
  expiresAt?: string;

  /**
   * Admin provider that created this key.
   */
  provider: string;

  /**
   * Raw provider response.
   */
  raw?: unknown;
}

/**
 * Fields {@link AIAdminInterface.updateVirtualKey} can change. Omitted fields
 * are left unchanged.
 *
 * Provider notes:
 * - Bifrost has no key-level `models` or `metadata`; restrict models through
 *   `providerConfigs[].allowedModels`. Passing either throws
 *   `ADMIN_UNSUPPORTED_FIELD`.
 * - LiteLLM has no `providerConfigs`; passing it throws
 *   `ADMIN_UNSUPPORTED_FIELD`. `metadata` and `description` are shallow-merged
 *   into the key's existing metadata (read with `/key/info`), so the
 *   `tenant_id` recorded at creation is kept.
 */
export type UpdateAIVirtualKeyOptions = Partial<
  Pick<
    CreateAIVirtualKeyOptions,
    | 'budget'
    | 'rateLimit'
    | 'models'
    | 'providerConfigs'
    | 'isActive'
    | 'metadata'
    | 'description'
  >
>;

/**
 * Filter for {@link AIAdminInterface.listProjects}.
 */
export interface ListAIProjectsFilter {
  /**
   * Only return projects attached to this tenant/customer. Bifrost matches
   * the team's `customer_id`; LiteLLM matches `metadata.tenant_id`.
   */
  tenantId?: string;
}

/**
 * Admin operations exposed by gateway providers that support provisioning.
 *
 * Only {@link AIAdminInterface.createVirtualKey} returns a key value. Errors
 * are {@link AIError}s whose messages never include key values.
 */
export interface AIAdminInterface {
  /**
   * Create a project/team for a tenant.
   */
  createProject(options: CreateAIProjectOptions): Promise<AIAdminProject>;

  /**
   * Create a virtual key, optionally attached to a project or tenant. The
   * result's `key` is the only time the key value is returned; persist `id`
   * to manage the key later.
   */
  createVirtualKey(options: CreateAIVirtualKeyOptions): Promise<AIVirtualKey>;

  /**
   * Partially update a virtual key by its `id`. Omitted fields are unchanged.
   * Never returns the key value. Throws when the key does not exist.
   */
  updateVirtualKey(
    id: string,
    options: UpdateAIVirtualKeyOptions,
  ): Promise<AIVirtualKey>;

  /**
   * Revoke (delete) a virtual key by its `id`. Resolves `true` when the key
   * was deleted and `false` (not a throw) when it does not exist.
   */
  deleteVirtualKey(id: string): Promise<boolean>;

  /**
   * Look up a project by ID. Resolves `undefined` when it does not exist.
   */
  getProject(id: string): Promise<AIAdminProject | undefined>;

  /**
   * List projects, optionally only those attached to a tenant.
   */
  listProjects(filter?: ListAIProjectsFilter): Promise<AIAdminProject[]>;
}

/**
 * AI provider capabilities
 */
export interface AICapabilities {
  /**
   * Whether the provider supports typed, prompt-free decisions.
   *
   * Optional to preserve source compatibility for existing capability literals.
   */
  decisions?: boolean;
  /**
   * Whether the provider advertises native JSON Schema output for chat.
   */
  jsonSchema?: boolean;
  /**
   * Whether the provider supports chat completions
   */
  chat: boolean;

  /**
   * Whether the provider supports text completions
   */
  completion: boolean;

  /**
   * Whether the provider supports embeddings
   */
  embeddings: boolean;

  /**
   * Whether the provider supports streaming
   */
  streaming: boolean;

  /**
   * Whether the provider supports function calling
   */
  functions: boolean;

  /**
   * Whether the provider supports vision/multimodal
   */
  vision: boolean;

  /**
   * Whether the provider supports fine-tuning
   */
  fineTuning: boolean;

  /**
   * Whether the provider supports image embeddings
   */
  imageEmbeddings: boolean;

  /**
   * Whether the provider supports image generation
   */
  imageGeneration: boolean;

  /**
   * Whether the provider supports asynchronous video-generation jobs
   * (submitVideoGenerationJob / getVideoGenerationJob / fetchVideoGenerationResult / cancelVideoGenerationJob)
   */
  videoGeneration: boolean;

  /**
   * Whether the provider supports text-to-speech synthesis
   */
  tts: boolean;

  /**
   * Whether the provider supports voice cloning from samples
   */
  voiceCloning: boolean;

  /**
   * Whether the provider supports voice design via description
   */
  voiceDesign: boolean;

  /**
   * Maximum context length supported
   */
  maxContextLength: number;

  /**
   * Supported operations
   */
  supportedOperations: string[];
}

/**
 * Token usage information
 */
export interface TokenUsage {
  /**
   * Number of prompt tokens, including any prompt-cache read and write
   * tokens (`cacheReadInputTokens`, `cacheCreationInputTokens`)
   */
  promptTokens: number;

  /**
   * Number of completion tokens
   */
  completionTokens: number;

  /**
   * Total tokens used
   */
  totalTokens: number;

  /**
   * Prompt tokens served from the provider's prompt cache. Included in
   * `promptTokens`. Absent when the provider reports no cache figures.
   */
  cacheReadInputTokens?: number;

  /**
   * Prompt tokens written to the provider's prompt cache on this request.
   * Included in `promptTokens`. Absent when the provider reports none.
   */
  cacheCreationInputTokens?: number;

  /**
   * Cost of the request in USD, only when the provider or gateway reports it
   * (e.g. Bifrost's `usage.cost.total_cost`). Never estimated from a price
   * list; absent when the server sends no cost.
   */
  costUsd?: number;
}

/** JSON-compatible data evaluated by a decision provider. */
export type DecisionValue =
  | string
  | number
  | boolean
  | null
  | DecisionValue[]
  | { [key: string]: DecisionValue };

/** A boolean predicate, expressed without provider-specific terminology. */
export interface PredicateDecisionQuestion {
  type: 'predicate';
  instructions: DecisionValue;
  criteria?: { true?: DecisionValue; false?: DecisionValue };
}

/** A selection from named, unordered labels. */
export interface ChoiceDecisionQuestion {
  type: 'choice';
  instructions: DecisionValue;
  criteria: Record<string, DecisionValue | null>;
}

/** A position on an ordered rubric. */
export interface ScoreDecisionQuestion {
  type: 'score';
  instructions: DecisionValue;
  criteria: DecisionValue[];
}

export type DecisionQuestion =
  | PredicateDecisionQuestion
  | ChoiceDecisionQuestion
  | ScoreDecisionQuestion;

/** A typed batch of independent questions evaluated against one state. */
export interface DecisionRequest {
  state: DecisionValue;
  questions: Record<string, DecisionQuestion>;
}

/** Request controls for a decision operation. Generation controls do not apply. */
export interface DecisionOptions extends AIRequestControls {
  model?: string;
}

export interface PredicateDecisionAnswer {
  type: 'predicate';
  /** Probability that the predicate is true, bounded from zero through one. */
  probability: number;
}

export interface ChoiceDecisionAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreDecisionAnswer {
  type: 'score';
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
  /** Ordered rubric descriptions corresponding to probability keys 0..n-1. */
  levels: DecisionValue[];
}

export type DecisionAnswer =
  | PredicateDecisionAnswer
  | ChoiceDecisionAnswer
  | ScoreDecisionAnswer;

export interface DecisionResult {
  /** Actual model returned by the provider. */
  model: string;
  usage?: TokenUsage;
  /**
   * Provider/model provenance. Probabilities are not cross-provider calibrated.
   *
   * `details` carries provider-specific JSON facts (for example the requested
   * model, truncation, or raw values replaced during normalization). Callers
   * must not depend on keys that a provider does not document.
   */
  provenance: {
    provider: string;
    model: string;
    details?: Record<string, DecisionValue>;
  };
  answers: Record<string, DecisionAnswer>;
}

/**
 * Usage event emitted via the `onUsage` callback after each API call.
 * Provides token usage, timing, and context for tracking and analytics.
 *
 * @example
 * ```typescript
 * const ai = await getAI({
 *   type: 'openai',
 *   apiKey: '...',
 *   onUsage: (event) => {
 *     console.log(`[${event.provider}/${event.model}] ${event.operation}: ${event.usage?.totalTokens} tokens in ${event.duration}ms`);
 *   },
 * });
 * ```
 */
export interface UsageEvent {
  /** Provider that handled the request (e.g. 'openai', 'anthropic', 'gemini') */
  provider: string;

  /** Model that was used (e.g. 'gpt-4o', 'claude-3-5-sonnet-20241022') */
  model: string;

  /** Operation type that generated this usage */
  operation: AIRequestOperation;

  /** Token usage breakdown, if available from the provider */
  usage?: TokenUsage;

  /** Wall-clock duration of the API call in milliseconds */
  duration: number;

  /** Timestamp when the call completed */
  timestamp: Date;

  /** Custom tags from global `usageTags` and per-call `usageTags`, merged */
  tags?: Record<string, string>;

  /**
   * Which completed provider request of which public call this event
   * reports. The SDK's own emitter always sets it (see
   * {@link PartedUsageEvent}); it is optional so events built by other
   * producers still type-check.
   */
  part?: UsagePart;
}

/**
 * Identity of one usage event within a public method invocation.
 *
 * Plain JSON: every copy of an event carries an equal `part`.
 */
export interface UsagePart {
  /**
   * Opaque id minted once per public method invocation (one `chat()`,
   * `complete()`, `stream()`, ... call), before its first provider request.
   * Every event of that invocation carries the same id.
   */
  call: string;
  /**
   * 0 for the invocation's first usage event, then increasing by one. One
   * completed provider request emits exactly one event; a failed request,
   * or one the SDK transparently resent, emits none.
   */
  index: number;
  /**
   * Present (and true) when the SDK knew at emission that no further
   * request of this invocation follows: on the final request of a call
   * that cannot continue, and on a continued reply's part that stopped for
   * a reason other than the output limit or sits at the `maxContinuations`
   * cap. A continued part that stopped on the limit but was not continued
   * anyway (no text to continue from, an abort, or a failed next request)
   * is not marked; for `chat()`/`complete()` the response's
   * {@link AIResponse.usageParts} still marks it.
   */
  last?: true;
  /**
   * Present (and true) when the event's `usage` carries figures the
   * provider reported (cost, cache counters, a partial split) but its
   * prompt/completion token counts are not known: the provider sent no
   * token counter, or sent one that is not a finite non-negative number.
   * Its token counts must not be treated as reported; such a part never
   * makes {@link AIUsageParts.complete} true.
   */
  uncounted?: true;
}

/** A {@link UsageEvent} with its {@link UsagePart}, as the SDK emits it. */
export type PartedUsageEvent = UsageEvent & { part: UsagePart };

/** One part in {@link AIUsageParts}. */
export interface AIUsagePart {
  /** The part's {@link UsagePart.index}. */
  index: number;
  /** Set on the invocation's final part. */
  last?: true;
  /** The part's counts; absent when the provider reported none. */
  usage?: TokenUsage;
  /** As {@link UsagePart.uncounted}: `usage` holds no reported token counts. */
  uncounted?: true;
}

/**
 * Every usage part of the invocation that produced a response, in index
 * order. Matches the parts emitted to `onUsage` for the same `call`.
 */
export interface AIUsageParts {
  /** The invocation's {@link UsagePart.call}. */
  call: string;
  parts: AIUsagePart[];
  /**
   * True only when the list ends with a `last` part and every part has
   * `usage` with reported token counts (none is `uncounted`). When false,
   * the response's `usage` (the sum of the parts that reported counts)
   * understates or omits what was used.
   */
  complete: boolean;
}

/**
 * Usage capabilities a client declares. Clients built by `getAI()` from this
 * version on expose `usageFeatures` with `parts: true`; an older client has
 * no `usageFeatures`.
 */
export type AIUsageFeatures = Readonly<{
  /** Events carry `part`; chat/complete responses carry `usageParts`. */
  parts: true;
  /** Method options accept a per-call `onUsage` sink. */
  callSink?: true;
}>;

/**
 * AI response structure
 */
export interface AIResponse {
  /**
   * Generated content
   */
  content: string;

  /**
   * Token usage information
   */
  usage?: TokenUsage;

  /**
   * Model used for generation
   */
  model?: string;

  /**
   * Why generation stopped. The OpenAI-compatible providers always set it:
   * an absent server value is `'stop'`, an unrecognised one is `'other'`, and
   * a reply that carries tool calls but reports `'stop'` is `'tool_calls'`
   * (`'length'` and `'content_filter'` are kept as reported).
   */
  finishReason?: AIFinishReason;

  /**
   * The server's own finish reason when `finishReason` is `'other'`, e.g.
   * `'abort'` from vLLM or legacy `'function_call'`.
   */
  rawFinishReason?: string;

  /**
   * Set when `finishReason` is `'refusal'`: why Claude declined. The reply
   * `content` is empty or partial. Check this (or `finishReason`) before
   * using the content; it is not thrown as an error.
   */
  refusal?: AIRefusal;

  /**
   * Reasoning ("thinking") text the server returned separately from
   * `content`: vLLM/SGLang `reasoning_content` or `reasoning` on
   * OpenAI-compatible providers, `thinking` on Ollama. Absent when the server
   * sent none. A reply whose `content` is empty but whose `reasoning` is not
   * usually means the answer was parsed into the reasoning channel.
   */
  reasoning?: string;

  /**
   * Tool calls made by the model
   */
  toolCalls?: AIToolCall[];

  /**
   * True when the reply ended on the output limit (after any continuations).
   */
  truncated?: boolean;

  /**
   * Number of provider requests stitched into this reply. Set when
   * continuation ran.
   */
  parts?: number;

  /**
   * The usage parts of the invocation that produced this response, set on
   * `chat()` and `complete()` responses from clients built by `getAI()`
   * (and by `createContinuingAI()`). See {@link AIUsageParts}.
   */
  usageParts?: AIUsageParts;

  /**
   * Stereotax Dual-Head cascade telemetry and arbitration metadata returned by
   * the `smrt-dual` provider.
   */
  stereotax?: SmrtDualDecisionMetadata;
}

/**
 * Embedding response structure
 */
export interface EmbeddingResponse {
  /**
   * Generated embeddings
   */
  embeddings: number[][];

  /**
   * Token usage information
   */
  usage?: TokenUsage;

  /**
   * Model used for embeddings
   */
  model?: string;
}

/**
 * Core AI interface that all providers must implement
 */
export interface AIInterface {
  /**
   * Optional admin surface for gateway providers that support provisioning.
   */
  admin?: AIAdminInterface;

  /**
   * Usage capabilities of this client. Set on clients built by `getAI()`;
   * absent on older clients and on directly constructed provider classes.
   */
  readonly usageFeatures?: AIUsageFeatures;

  /**
   * Evaluate provider-neutral, typed questions without using text generation.
   * Optional so third-party implementations remain source compatible.
   */
  decide?(
    request: DecisionRequest,
    options?: DecisionOptions,
  ): Promise<DecisionResult>;

  /**
   * Generate a chat completion from a sequence of messages.
   *
   * @param messages - Conversation messages (system, user, assistant, tool roles)
   * @param options - Chat options including model, temperature, tools, etc.
   * @returns Promise resolving to the model's response with content and usage info
   * @throws {AIError} When the request fails
   * @throws {AuthenticationError} When credentials are invalid
   * @throws {RateLimitError} When the provider's rate limit is exceeded
   */
  chat(messages: AIMessage[], options?: ChatOptions): Promise<AIResponse>;

  /**
   * Generate a text completion from a prompt string (non-chat interface).
   *
   * @param prompt - The text prompt to complete
   * @param options - Completion options including model, temperature, etc.
   * @returns Promise resolving to the model's response
   * @throws {AIError} When the request fails
   */
  complete(prompt: string, options?: CompletionOptions): Promise<AIResponse>;

  /**
   * Simple message interface for single-turn interactions
   *
   * This is a convenience method that wraps chat() for simpler use cases.
   * It accepts a text string and optional configuration, returning just
   * the response content as a string.
   *
   * Supports conversation history via the `history` option for multi-turn
   * conversations while maintaining a simple API.
   *
   * @param text - The message text to send
   * @param options - Configuration options including history, model, etc.
   * @returns Promise resolving to the response content string
   *
   * @example
   * ```typescript
   * // Simple single-turn usage
   * const response = await ai.message('Hello, how are you?');
   *
   * // With options
   * const response = await ai.message('Analyze this data', {
   *   model: 'gpt-4o',
   *   responseFormat: { type: 'json_object' },
   *   maxTokens: 1000
   * });
   *
   * // With conversation history
   * const response = await ai.message('What did I ask before?', {
   *   history: [
   *     { role: 'user', content: 'Hello' },
   *     { role: 'assistant', content: 'Hi there!' }
   *   ]
   * });
   * ```
   */
  message(text: string, options?: MessageOptions): Promise<string>;

  /**
   * Generate vector embeddings for one or more text inputs.
   *
   * @param text - A single string or array of strings to embed
   * @param options - Embedding options including model and dimensions
   * @returns Promise resolving to embedding vectors and usage info
   * @throws {AIError} When embeddings are not supported by this provider or request fails
   */
  embed(
    text: string | string[],
    options?: EmbeddingOptions,
  ): Promise<EmbeddingResponse>;

  /**
   * Generate embeddings for an image
   *
   * Implementation varies by provider:
   * - Gemini: Uses native multimodal embeddings
   * - OpenAI: Uses describe-then-embed pattern (describeImage → embed)
   * - Others: Throws NOT_IMPLEMENTED
   *
   * @param image - Image as URL, base64 data URL, or Buffer
   * @param options - Optional configuration for image embeddings
   * @returns Promise resolving to embeddings response
   * @throws {AIError} When embeddings are not supported or request fails
   *
   * @example
   * ```typescript
   * // From URL
   * const embedding = await ai.embedImage('https://example.com/image.jpg');
   *
   * // From Buffer
   * const buffer = fs.readFileSync('image.png');
   * const embedding = await ai.embedImage(buffer);
   *
   * // With options
   * const embedding = await ai.embedImage(imageUrl, { dimensions: 768 });
   * ```
   */
  embedImage(
    image: string | Buffer,
    options?: ImageEmbeddingOptions,
  ): Promise<EmbeddingResponse>;

  /**
   * Generate a text description of an image
   *
   * @param image - Image as URL, base64 data URL, or Buffer
   * @param prompt - Custom prompt for description (optional)
   * @param options - Optional configuration
   * @returns Promise resolving to the description string
   * @throws {AIError} When vision is not supported or request fails
   *
   * @example
   * ```typescript
   * // Default description for search indexing
   * const description = await ai.describeImage('https://example.com/image.jpg');
   *
   * // Custom prompt
   * const description = await ai.describeImage(imageBuffer, 'What product is shown?');
   *
   * // With options
   * const description = await ai.describeImage(imageUrl, undefined, {
   *   model: 'gpt-4o',
   *   maxTokens: 500,
   *   detail: 'high'
   * });
   * ```
   */
  describeImage(
    image: string | Buffer,
    prompt?: string,
    options?: ImageDescriptionOptions,
  ): Promise<string>;

  /**
   * Generate an image from a text prompt
   *
   * @param prompt - Text description of the image to generate
   * @param options - Optional configuration for image generation
   * @returns Promise resolving to generated image(s)
   * @throws {AIError} When image generation is not supported or request fails
   *
   * @example
   * ```typescript
   * // Basic generation (returns Buffer by default)
   * const result = await ai.generateImage('A sunset over mountains');
   * fs.writeFileSync('image.png', result.images[0].data);
   *
   * // With options
   * const result = await ai.generateImage('A cat wearing a hat', {
   *   outputFormat: 'base64',
   *   size: '1024x1024',
   *   style: 'vivid'
   * });
   * ```
   */
  generateImage(
    prompt: string,
    options?: ImageGenerationOptions,
  ): Promise<ImageGenerationResponse>;

  // ============================================================================
  // Video Generation Methods (async job abstraction)
  // ============================================================================

  /**
   * Submit an asynchronous video-generation job.
   *
   * Returns a JSON-serializable handle rather than the finished video: video
   * generation runs as a long-lived provider-side job, so callers persist the
   * handle and poll {@link AIInterface.getVideoGenerationJob} (optionally
   * across process restarts) until the job completes.
   *
   * @param options - Prompt, reference media, and generation parameters
   * @returns Promise resolving to a serializable job handle
   * @throws {AIError} When video generation is not supported or the request fails
   *
   * @example
   * ```typescript
   * const job = await ai.submitVideoGenerationJob({
   *   prompt: 'A drone shot flying over a coastal cliff at sunrise',
   *   durationSeconds: 8,
   *   resolution: '1080p',
   * });
   * // Persist `job` (it is plain JSON) and resume polling later, even after a restart.
   * ```
   */
  submitVideoGenerationJob(
    options: VideoGenerationOptions,
  ): Promise<VideoGenerationJob>;

  /**
   * Check the status of a previously submitted video-generation job.
   *
   * @param handle - The job handle returned by {@link AIInterface.submitVideoGenerationJob}
   * @returns Promise resolving to the current status, and the result once succeeded
   * @throws {AIError} When video generation is not supported or the status check fails
   *
   * @example
   * ```typescript
   * const status = await ai.getVideoGenerationJob(job);
   * if (status.status === 'succeeded') {
   *   console.log(status.result?.url);
   * }
   * ```
   */
  getVideoGenerationJob(
    handle: VideoGenerationJob,
  ): Promise<VideoGenerationStatusResult>;

  /**
   * Fetch the result of a completed video-generation job.
   *
   * @param handle - The job handle returned by {@link AIInterface.submitVideoGenerationJob}
   * @returns Promise resolving to the generated video's location/bytes and metadata
   * @throws {AIError} When video generation is not supported, the job has not
   * succeeded yet, or the request fails
   *
   * @example
   * ```typescript
   * const result = await ai.fetchVideoGenerationResult(job);
   * if (result.data) fs.writeFileSync('output.mp4', result.data);
   * ```
   */
  fetchVideoGenerationResult(
    handle: VideoGenerationJob,
  ): Promise<VideoGenerationResult>;

  /**
   * Cancel an in-flight video-generation job.
   *
   * **Cancellation is best-effort across every provider, not a guarantee.**
   * Consumers should call this on step abort or lease loss so they are not
   * billed for orphaned renders, but must be prepared for it to fail and
   * tolerate that failure rather than treating it as fatal:
   * - Some providers have no cancel endpoint at all for video-generation
   *   jobs (e.g. Gemini/Veo) and always throw.
   * - Some providers can only cancel a job that hasn't started rendering
   *   yet (e.g. ModelArk/Seedance can cancel a `queued` task but rejects
   *   cancellation of a `running` one).
   * - Some gateway-shaped providers may not implement cancellation at all,
   *   depending on the backend they proxy to.
   *
   * In every failure case, implementations throw {@link AIError} describing
   * why rather than silently succeeding.
   *
   * @param handle - The job handle returned by {@link AIInterface.submitVideoGenerationJob}
   * @throws {AIError} When video generation is not supported, or cancellation
   * is unsupported/rejected by the provider (best-effort — callers must
   * tolerate this)
   *
   * @example
   * ```typescript
   * controller.signal.addEventListener('abort', () => {
   *   ai.cancelVideoGenerationJob(job).catch((error) => {
   *     // Best-effort: log and move on, don't treat this as fatal.
   *     console.warn('Could not cancel video job', job.jobId, error);
   *   });
   * });
   * ```
   */
  cancelVideoGenerationJob(handle: VideoGenerationJob): Promise<void>;

  /**
   * Perform a cheap, auth-shaped call to confirm video-generation access is
   * configured correctly (e.g. a list-shaped API call), without submitting a
   * billed generation job.
   *
   * This is intentionally minimal, not free: providers without a dedicated
   * health endpoint reuse a low-cost listing call. Callers on a hot path
   * (e.g. a capability check per task) must cache the result themselves
   * rather than calling this on every iteration.
   *
   * @returns Promise resolving to true when access looks valid
   * @throws {AIError} When video generation is not supported or credentials are invalid
   */
  validateVideoGenerationAccess(): Promise<boolean>;

  /**
   * Stream a chat completion, yielding text chunks as they arrive.
   *
   * @param messages - Conversation messages
   * @param options - Chat options including model, temperature, etc.
   * @returns Async iterable of string chunks
   * @throws {AIError} When the request fails
   */
  stream(messages: AIMessage[], options?: ChatOptions): AsyncIterable<string>;

  /**
   * Estimate or calculate the token count for a text string.
   *
   * @param text - The text to tokenize
   * @returns Promise resolving to the token count
   */
  countTokens(text: string): Promise<number>;

  /**
   * List models available from this provider.
   *
   * @returns Promise resolving to an array of model descriptors
   */
  getModels(): Promise<AIModel[]>;

  /**
   * Query the capabilities supported by this provider (chat, embeddings, vision, TTS, etc.).
   *
   * @returns Promise resolving to a capabilities descriptor
   */
  getCapabilities(): Promise<AICapabilities>;

  // ============================================================================
  // Text-to-Speech Methods
  // ============================================================================

  /**
   * Synthesize speech from text
   *
   * @param text - The text to synthesize into speech
   * @param options - Optional configuration for TTS synthesis
   * @returns Promise resolving to audio data with metadata
   * @throws {AIError} When TTS is not supported or request fails
   *
   * @example
   * ```typescript
   * // Basic synthesis
   * const result = await ai.synthesizeSpeech('Hello, world!');
   * fs.writeFileSync('speech.wav', result.audio);
   *
   * // With options
   * const result = await ai.synthesizeSpeech('News broadcast text', {
   *   voice: 'news-anchor-1',
   *   speed: 1.1,
   *   includeWordTimings: true
   * });
   * console.log(`Duration: ${result.duration}s`);
   * ```
   */
  synthesizeSpeech(text: string, options?: TTSOptions): Promise<TTSResponse>;

  /**
   * Stream speech synthesis for real-time playback
   *
   * @param text - The text to synthesize into speech
   * @param options - Optional configuration for TTS synthesis
   * @returns AsyncIterable of audio chunks
   * @throws {AIError} When TTS streaming is not supported or request fails
   *
   * @example
   * ```typescript
   * const chunks: Buffer[] = [];
   * for await (const chunk of ai.streamSpeech('Long text...')) {
   *   chunks.push(chunk);
   *   // Or stream directly to audio output
   * }
   * ```
   */
  streamSpeech(text: string, options?: TTSOptions): AsyncIterable<Buffer>;

  /**
   * Clone a voice from an audio sample
   *
   * Creates a new voice profile from a 3+ second audio sample.
   * The cloned voice can be used in subsequent synthesizeSpeech calls.
   *
   * @param options - Voice cloning configuration including audio sample
   * @returns Promise resolving to the cloned voice profile
   * @throws {AIError} When voice cloning is not supported or request fails
   *
   * @example
   * ```typescript
   * const sample = fs.readFileSync('voice-sample.wav');
   * const voice = await ai.cloneVoice({
   *   sampleAudio: sample,
   *   name: 'News Anchor Voice',
   *   language: 'en-US'
   * });
   *
   * // Use the cloned voice
   * const speech = await ai.synthesizeSpeech('Breaking news...', {
   *   voice: voice.id
   * });
   * ```
   */
  cloneVoice(options: VoiceCloneOptions): Promise<Voice>;

  /**
   * Design a voice using natural language description
   *
   * Creates a new voice profile from a text description of the desired voice.
   * The designed voice can be used in subsequent synthesizeSpeech calls.
   *
   * @param options - Voice design configuration including description
   * @returns Promise resolving to the designed voice profile
   * @throws {AIError} When voice design is not supported or request fails
   *
   * @example
   * ```typescript
   * const voice = await ai.designVoice({
   *   description: 'warm female voice, slight British accent, professional news anchor',
   *   language: 'en-US',
   *   gender: 'female'
   * });
   *
   * // Use the designed voice
   * const speech = await ai.synthesizeSpeech('Good evening...', {
   *   voice: voice.id
   * });
   * ```
   */
  designVoice(options: VoiceDesignOptions): Promise<Voice>;

  /**
   * List available voices for TTS synthesis
   *
   * @param options - Optional filters for the voice list
   * @returns Promise resolving to array of available voices
   * @throws {AIError} When TTS is not supported or request fails
   *
   * @example
   * ```typescript
   * // List all voices
   * const voices = await ai.getVoices();
   *
   * // Filter by language
   * const englishVoices = await ai.getVoices({ language: 'en' });
   *
   * // Include cloned voices
   * const allVoices = await ai.getVoices({ includeCloned: true });
   * ```
   */
  getVoices(options?: VoiceListOptions): Promise<Voice[]>;
}

/**
 * Shared rate-limit configuration for AI providers.
 *
 * The pacing wrapper activates only when one of the pacing fields
 * (`enabled`, `key`, `cooldownMs`, `initialDelayMs`, `maxAttempts`) is set.
 *
 * `qwen3-tts` and `byteplus-modelark` also use `requestsPerMinute` and
 * `maxConcurrent` from this object for their local token bucket limiters.
 */
export interface AIRateLimitOptions {
  /**
   * Enable shared in-process request pacing for this client.
   */
  enabled?: boolean;

  /**
   * Shared budget key used to coordinate pacing across multiple clients.
   * If omitted, a provider-scoped key is derived from the configured credentials.
   */
  key?: string;

  /**
   * Minimum delay in milliseconds between successful calls sharing the same key.
   */
  cooldownMs?: number;

  /**
   * Fallback delay in milliseconds before retrying a rate-limited call when
   * the provider does not return a `Retry-After` hint.
   */
  initialDelayMs?: number;

  /**
   * Maximum attempts for retryable rate-limit failures, including the first call.
   */
  maxAttempts?: number;

  /**
   * Longest provider reset wait (ms) still retried in-process. A rate limit
   * that resets further away is not retried and its `RateLimitError` has
   * `retryable: false`. Defaults to 60000.
   */
  maxRetryDelayMs?: number;

  /**
   * Qwen3-TTS only: maximum requests per minute for its local token bucket.
   */
  requestsPerMinute?: number;

  /**
   * Qwen3-TTS only: maximum concurrent requests allowed by its local limiter.
   */
  maxConcurrent?: number;
}

/**
 * Base configuration options for all providers
 */
export interface BaseAIOptions {
  /**
   * API timeout in milliseconds
   */
  timeout?: number;

  /**
   * Maximum number of retries
   */
  maxRetries?: number;

  /**
   * Per-request generation guardrails. Partial overrides are merged with the
   * package defaults; raising a ceiling must therefore be deliberate.
   */
  generationLimits?: Partial<AIGenerationLimits>;

  /**
   * Client-wide default for continuing replies that stop on the output limit
   * (see {@link ContinueOnLengthOption}). A per-call `continueOnLength` wins.
   */
  continueOnLength?: ContinueOnLengthOption;

  /**
   * Custom headers
   */
  headers?: Record<string, string>;

  /**
   * Default model to use
   */
  defaultModel?: string;

  /**
   * Callback invoked after each API call with usage details.
   * Use this to track token consumption, costs, and performance across providers.
   *
   * Errors thrown inside this callback are silently caught and will not
   * affect the API call result.
   *
   * @param event - Usage event with provider, model, operation, tokens, and timing
   */
  onUsage?: (event: UsageEvent) => void;

  /**
   * Callback invoked once for every terminal request outcome, including local
   * limit rejection and timeout. Prompt and response content are never emitted.
   */
  onRequest?: (event: AIRequestEvent) => void;

  /**
   * Global tags to include in every usage event.
   * Per-call `usageTags` on `ChatOptions` / `EmbeddingOptions` / etc.
   * will be merged on top of these.
   */
  usageTags?: Record<string, string>;

  /**
   * Optional shared pacing / retry configuration.
   */
  rateLimit?: AIRateLimitOptions;
}

/**
 * OpenAI provider options
 */
/** Explicit inference wire API; the default remains Chat Completions. */
export type OpenAITransportAPI = 'chat-completions' | 'responses';

export interface OpenAIOptions extends BaseAIOptions {
  /** Use the stateless Responses API for chat/stream. Default: chat-completions. */
  api?: OpenAITransportAPI;
  type?: 'openai';
  apiKey?: string;
  baseUrl?: string;
  organization?: string;
  /**
   * Retry once, immediately, when a request fails on a stale keep-alive
   * connection (ECONNRESET, EPIPE, `UND_ERR_SOCKET`, "socket hang up", or the
   * OpenAI SDK's `APIConnectionError`): `chat()` only before response
   * headers arrive; `stream()` until the first chunk is yielded, which may
   * re-run a generation the server had started. Independent of `maxRetries`;
   * never retries after an HTTP status, a timeout, a caller abort, or a
   * streamed chunk.
   * @default true
   */
  retryConnectionErrors?: boolean;
}

/**
 * Protected local session surface consumed by the ChatGPT plan provider.
 *
 * `LocalChatGPTSessionManager` from `@happyvertical/auth/local` implements
 * this contract. The provider asks for a fresh access token immediately before
 * each account-scoped request and never stores or returns it.
 */
export interface ChatGPTPlanSessionManager {
  accessToken(clientId: string): Promise<string>;
}

/**
 * ChatGPT plan-usage provider for explicitly authorized local OSS apps.
 *
 * This is a distinct billing path from the ordinary OpenAI API-key provider.
 * It must be selected explicitly and never participates in provider
 * auto-detection or fallback.
 */
export interface ChatGPTPlanOptions extends BaseAIOptions {
  type: 'chatgpt-plan';
  /** Issued client registration for the selected ChatGPT account/workspace. */
  clientId: string;
  /** Protected session runtime that owns and refreshes bearer credentials. */
  sessionManager: ChatGPTPlanSessionManager;
  /** Test/host transport override. Defaults to global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Namespace that groups the request's function tools, as plan usage
   * requires. The model sees the name and description.
   * @default { name: 'app_tools', description: 'Functions provided by the application.' }
   */
  toolNamespace?: { name?: string; description?: string };
}

/**
 * LiteLLM provider options
 *
 * LiteLLM exposes an OpenAI-compatible API surface and requires a custom
 * base URL such as `https://llm.happyvertical.com/v1`.
 */
export interface LiteLLMOptions extends BaseAIOptions {
  type: 'litellm';
  apiKey?: string;
  baseUrl?: string;
  organization?: string;
  /**
   * Retry once, immediately, when a request fails on a stale keep-alive
   * connection (ECONNRESET, EPIPE, `UND_ERR_SOCKET`, "socket hang up", or the
   * OpenAI SDK's `APIConnectionError`): `chat()` only before response
   * headers arrive; `stream()` until the first chunk is yielded, which may
   * re-run a generation the server had started. Independent of `maxRetries`;
   * never retries after an HTTP status, a timeout, a caller abort, or a
   * streamed chunk.
   * @default true
   */
  retryConnectionErrors?: boolean;
  adminApiKey?: string;
  adminBaseUrl?: string;
  adminUrl?: string;
  adminHeaders?: Record<string, string>;
}

/**
 * Bifrost provider options.
 *
 * Bifrost exposes OpenAI-compatible inference through endpoints such as
 * `/openai` and `/v1`, plus governance admin endpoints at `/api/governance/*`.
 */
export interface BifrostOptions extends BaseAIOptions {
  /** Explicit inference API. Responses requires a gateway endpoint supporting /responses. */
  api?: OpenAITransportAPI;
  type: 'bifrost';
  apiKey?: string;
  baseUrl?: string;
  organization?: string;
  /**
   * Retry once, immediately, when a request fails on a stale keep-alive
   * connection (ECONNRESET, EPIPE, `UND_ERR_SOCKET`, "socket hang up", or the
   * OpenAI SDK's `APIConnectionError`): `chat()` only before response
   * headers arrive; `stream()` until the first chunk is yielded, which may
   * re-run a generation the server had started. Independent of `maxRetries`;
   * never retries after an HTTP status, a timeout, a caller abort, or a
   * streamed chunk.
   * @default true
   */
  retryConnectionErrors?: boolean;
  /**
   * Optional virtual key for admin routes. Bifrost OSS admin APIs typically use
   * username/password Basic auth instead; use `adminUser` / `adminPassword`
   * when governance auth is enabled without enterprise bearer-token support.
   */
  adminApiKey?: string;
  /**
   * Admin API root. Alias: `adminUrl`.
   */
  adminBaseUrl?: string;
  /**
   * Admin API root. Kept as a friendly alias for env vars such as
   * `BIFROST_ADMIN_URL`.
   */
  adminUrl?: string;
  /**
   * Bifrost admin username for HTTP Basic auth.
   */
  adminUser?: string;
  /**
   * Bifrost admin username for HTTP Basic auth.
   */
  adminUsername?: string;
  /**
   * Bifrost admin password for HTTP Basic auth.
   */
  adminPassword?: string;
  adminHeaders?: Record<string, string>;
}

/**
 * Context controls for native Ollama text generation. A call's options take
 * precedence over the Ollama client defaults.
 */
interface OllamaContextOptions {
  /** Positive integer total context window (Ollama `num_ctx`). */
  contextLength?: number;
  /**
   * Ask a compatible Ollama server to disable input truncation and context
   * shifting. An explicit false restores the server default for this call.
   */
  strictContext?: boolean;
}

/**
 * Ollama provider options
 *
 * Ollama defaults to the local host at `http://localhost:11434` and can also
 * target remote hosts such as `https://ollama.com/api` when paired with an
 * API key.
 */
export interface OllamaOptions extends BaseAIOptions, OllamaContextOptions {
  type: 'ollama';
  apiKey?: string;
  baseUrl?: string;
  /**
   * Default keep-alive duration for model requests, for example `5m` or `0`.
   */
  keepAlive?: string | number;
  /** Refuse HTTP redirects from the configured Ollama API. */
  rejectRedirects?: boolean;
}

/**
 * Gemini provider options
 */
export interface GeminiOptions extends BaseAIOptions {
  type: 'gemini';
  apiKey?: string;
  baseUrl?: string;
  projectId?: string;
  location?: string;
  /**
   * Thinking level for Gemini 3 models (gemini-3-flash-preview, gemini-3-pro)
   * Controls internal reasoning depth:
   * - 'minimal': No thinking for most queries (Gemini 3 Flash only)
   * - 'low': Minimizes latency and cost, good for simple tasks
   * - 'medium': Balanced thinking for most tasks (Gemini 3 Flash only)
   * - 'high': Maximizes reasoning depth (default for Gemini 3)
   *
   * Note: Only works with Gemini 3 models. Gemini 2.5 uses thinkingBudget instead.
   *
   * @deprecated Use request-level `reasoning` controls instead. This alias is
   * normalized through `generationLimits.maxReasoningTokens`.
   */
  thinkingLevel?: GeminiThinkingLevel;
}

/**
 * Anthropic provider options
 */
export interface AnthropicOptions extends BaseAIOptions {
  type: 'anthropic';
  apiKey?: string;
  baseUrl?: string;
  anthropicVersion?: string;
}

/**
 * Hugging Face provider options
 */
export interface HuggingFaceOptions extends BaseAIOptions {
  type: 'huggingface';
  apiToken?: string;
  endpoint?: string;
  model?: string;
  useCache?: boolean;
  waitForModel?: boolean;
}

/**
 * AWS Bedrock provider options
 */
export interface BedrockOptions extends BaseAIOptions {
  type: 'bedrock';
  region?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
  endpoint?: string;
}

/**
 * Claude CLI provider options
 * Uses the local Claude Code CLI instead of API keys
 */
export interface ClaudeCliOptions extends BaseAIOptions {
  type: 'claude-cli';
  /**
   * Optional custom path to claude binary
   * If not specified, will search in PATH
   */
  cliPath?: string;
}

/**
 * Qwen3-TTS provider options
 * Uses Qwen3-TTS for text-to-speech synthesis
 *
 * TTS is co-located with ComfyUI for GPU sharing efficiency.
 */
export interface Qwen3TTSOptions extends BaseAIOptions {
  type: 'qwen3-tts';

  /**
   * TTS service endpoint URL
   * e.g., 'http://localhost:8880' or 'http://qwen-tts:8000'
   */
  endpoint?: string;

  /**
   * Default model variant
   * - 'qwen3-tts-1.7b': Higher quality (4.54GB VRAM)
   * - 'qwen3-tts-0.6b': Faster, lower VRAM (2.52GB)
   */
  defaultModel?: 'qwen3-tts-1.7b' | 'qwen3-tts-0.6b';

  /**
   * Default voice ID to use for synthesis
   */
  defaultVoice?: string;

  /**
   * Default language for synthesis
   */
  defaultLanguage?: string;

  /**
   * Rate limiting configuration for the local TTS adapter.
   * Reuses `BaseAIOptions.rateLimit` and reads `requestsPerMinute` / `maxConcurrent`.
   */
  rateLimit?: AIRateLimitOptions;
}

/**
 * OpenAI-compatible video-generation provider options.
 *
 * Thin adapter over a `/v1/videos`-shaped REST surface (create / retrieve /
 * cancel / download content), the shape used by LiteLLM's video passthrough
 * and Sora-shaped gateways. Only video-generation methods are implemented;
 * chat, embeddings, and other operations throw `NOT_IMPLEMENTED` — use the
 * `openai` or `litellm` provider types for those against the same gateway.
 */
export interface OpenAICompatVideoOptions extends BaseAIOptions {
  type: 'openai-compat-video';
  apiKey?: string;
  /**
   * Base URL for the gateway's OpenAI-compatible API root, e.g.
   * `https://llm.happyvertical.com/v1`. Required (directly or via the
   * `OPENAI_COMPAT_VIDEO_BASE_URL` environment variable).
   */
  baseUrl?: string;
}

/**
 * BytePlus ModelArk (Seedance) video-generation provider options.
 *
 * Raw-HTTP provider following the `qwen3-tts` precedent: no vendor SDK, just
 * the ModelArk video-generation task API (create task / poll / fetch).
 */
export interface ByteplusModelArkOptions extends BaseAIOptions {
  type: 'byteplus-modelark';
  /**
   * ModelArk API key. Falls back to `MODELARK_API_KEY` or the
   * BytePlus-documented `ARK_API_KEY` environment variable.
   */
  apiKey?: string;
  /**
   * ModelArk API root. Defaults to
   * `https://ark.ap-southeast.bytepluses.com/api/v3`.
   */
  baseUrl?: string;
  /**
   * Rate limiting configuration for the local submit-time limiter, shared
   * across provider instances constructed with the same `apiKey` (or the
   * same explicit `rateLimit.key`). Reads `requestsPerMinute` /
   * `maxConcurrent`. Defaults approximate the documented Seedance account
   * limits of QPS 2 / 3 concurrent *submissions* — `maxConcurrent` bounds
   * concurrent submit HTTP requests, not the lifetime of the render tasks
   * they create, which this package has no way to observe.
   */
  rateLimit?: AIRateLimitOptions;
}

/**
 * Seevio Seedance video-generation provider options.
 *
 * This provider is intentionally distinct from BytePlus ModelArk: Seevio
 * exposes its own asynchronous task API and credit-reservation semantics.
 */
export interface SeevioOptions extends BaseAIOptions {
  /** Selects Seevio's native asynchronous video API. */
  type: 'seevio';
  /** API key. Falls back to `SEEVIO_API_KEY` in the Node factory. */
  apiKey?: string;
  /** API root. Defaults to `https://api.seevio.ai`. */
  baseUrl?: string;
  /**
   * Reviewed HTTPS origins that may serve generated videos. Defaults to the
   * official `https://cdn.seevio.ai` origin. Redirect targets are checked
   * against this same allow-list before bytes are downloaded.
   */
  resultUrlOrigins?: string[];
  /** Maximum generated-video download size in bytes. Defaults to 200 MiB. */
  maxResultBytes?: number;
}

/** TypeSafe System One decision provider. `defaultModel` selects a Jev model. */
export interface TypeSafeOptions extends BaseAIOptions {
  type: 'typesafe';
  apiKey?: string;
  /** Defaults to https://api.typesafe.ai/v1. */
  baseUrl?: string;
}

/** Subset of a WebLLM `InitProgressReport` surfaced to model-load callbacks. */
export interface WebLLMLoadProgress {
  /** Fraction complete, 0 to 1. */
  progress: number;
  /** Human-readable status, e.g. the shard being fetched. */
  text: string;
  /** Seconds since loading started. */
  timeElapsed: number;
}

/**
 * Structural view of a WebLLM engine (`MLCEngine`, `WebWorkerMLCEngine`,
 * `ServiceWorkerMLCEngine`). Declared here so consumers need not have
 * `@mlc-ai/web-llm` installed to typecheck against this package.
 */
export interface WebLLMEngineLike {
  chat: {
    completions: {
      create(request: Record<string, any>): Promise<any>;
    };
  };
  interruptGenerate(): void | Promise<void>;
  unload?(): Promise<void>;
}

/**
 * In-browser provider backed by WebLLM (WebGPU). Needs the optional peer
 * dependency `@mlc-ai/web-llm`; no server and no API key. `defaultModel`
 * selects a WebLLM model id (default `Llama-3.2-1B-Instruct-q4f16_1-MLC`).
 */
export interface WebLLMOptions extends BaseAIOptions {
  type: 'webllm';
  /** Alias for `defaultModel`. */
  model?: string;
  /**
   * A pre-created engine, or a factory for one, e.g. `CreateWebWorkerMLCEngine`
   * so inference stays off the UI thread. When set, the provider never loads
   * or caches an engine itself and skips the WebGPU check.
   */
  engine?: WebLLMEngineLike | (() => Promise<WebLLMEngineLike>);
  /** Reports model download and compile progress while the engine loads. */
  onLoadProgress?: (report: WebLLMLoadProgress) => void;
  /** WebLLM `AppConfig` (custom `model_list`, cache backend). Defaults to the prebuilt list. */
  appConfig?: Record<string, any>;
}

/**
 * Laya decision provider (`laya-serve`, the Jev-compatible `/v1/systemone`
 * server). `defaultModel` selects a Laya checkpoint (`typed-decisions`,
 * `english`, `multilingual`, or a name the server registered); omit it to let
 * the server route by language and question IDs.
 */
export interface LayaOptions extends BaseAIOptions {
  type: 'laya';
  /**
   * Server root, for example `http://localhost:8000`. Required: there is no
   * hosted Laya service. A trailing `/v1` or `/v1/systemone` is accepted.
   */
  baseUrl?: string;
  /** Sent as a Bearer token. Needed only when the server sets `LAYA_API_KEY`. */
  apiKey?: string;
  /**
   * Default total token window (`max_len`) for each request. Omitted means the
   * checkpoint's own window. The server rejects values above its
   * `LAYA_MAX_TOKEN_BUDGET`.
   */
  maxLen?: number;
}

/** Per-request controls for {@link LayaOptions} providers. */
export interface LayaDecisionOptions extends DecisionOptions {
  /** Overrides `maxLen` for this request. */
  maxLen?: number;
}

/** Sensor routing mode for the `smrt-dual` Stereotax Dual-Head server. */
export type SmrtDualSensorMode = 'auto_clerk_arbitrator' | 'raw';

/** Two-stage Bouncer -> Detective cascade telemetry from `smrt-dual`. */
export interface SmrtDualCascadeTrace {
  exitedEarly: boolean;
  bouncerLayer: number;
  bouncerProbs: number[];
  bouncerArbitrate: boolean;
  borderlineEscalated?: boolean;
  verifierLayer?: number;
  verifierProbs?: number[] | null;
  verifierArbitrate?: boolean | null;
  falseAlarmCancelled?: boolean;
  stage1Ms?: number;
  stage2Ms?: number;
}

/** Stereotax Dual-Head decision and arbitration metadata attached to `AIResponse.stereotax`. */
export interface SmrtDualDecisionMetadata {
  quorumHex: string | null;
  probs: number[] | null;
  nibbles?: number[] | null;
  arbitrated: boolean;
  source?: string;
  cascadeTrace?: SmrtDualCascadeTrace | null;
  clerkDocket?: string | null;
  latencyMs?: number;
}

/** Per-question breakdown returned by live KV-reused order-debiased JEV probing. */
export interface SmrtDualDecideBreakdown {
  question: string;
  pYesWhenA: number;
  pYesWhenB: number;
  debiasedPYes: number;
  biasSwing: number;
  flip1Logits?: { A: number; B: number };
  flip2Logits?: { A: number; B: number };
  topTokens?: Array<Record<string, unknown>>;
}

/** Direct response from `smrt-dual` `POST /v1/decide` (fast cascade or live JEV). */
export interface SmrtDualDecideResult {
  source: string;
  probs: number[];
  nibbles: number[] | null;
  quorumHex: string | null;
  arbitrate: boolean | null;
  latencyMs: number;
  cascadeTrace?: SmrtDualCascadeTrace | null;
  breakdown?: SmrtDualDecideBreakdown[];
}

/**
 * `smrt-dual` Stereotax Dual-Head provider options.
 *
 * Connects to a local or self-hosted `smrt-dual` FastAPI server exposing an
 * OpenAI-compatible `/v1/chat/completions` surface augmented with Stereotax
 * cascade telemetry and a `/v1/decide` endpoint for fast mid-layer cascade
 * and live KV-reused JEV quorum probing.
 */
export interface SmrtDualOptions extends BaseAIOptions {
  type: 'smrt-dual';
  /** Base URL of the `smrt-dual` server. Defaults to `http://127.0.0.1:8787`. */
  baseUrl?: string;
  /** Optional Bearer API key for authenticated deployments. */
  apiKey?: string;
  /** Default Stereotax sensor mode for chat completions. */
  defaultSensorMode?: SmrtDualSensorMode;
  /** Custom fetch implementation (useful for tests). Defaults to global `fetch`. */
  fetch?: typeof fetch;
}

/** One standard request field can feed several workflow inputs. */
export type ComfyUIBinding = {
  node: string;
  input: string;
} & (
  | {
      source:
        | 'prompt'
        | 'negativePrompt'
        | 'seed'
        | 'steps'
        | 'width'
        | 'height'
        | 'editStrength'
        | 'frames'
        | 'fps'
        | 'durationSeconds'
        | 'model'
        | 'generateAudio'
        | 'resolution'
        | 'aspectRatio';
    }
  | { source: 'imageInput'; filename: string }
  | {
      source: 'referenceImages' | 'referenceMedia';
      index: number;
      filename: string;
    }
);

/** Trusted, application-owned graph in ComfyUI API format. */
export interface ComfyUISettings {
  kind: 'image' | 'video';
  workflow: import('@happyvertical/comfyui').ComfyWorkflow;
  outputNode: string;
  bindings?: ComfyUIBinding[];
  /** Literal model selectors that must appear in the server's node input choices. */
  requiredChoices?: { node: string; input: string; value: string }[];
}

export interface ComfyUIOptions extends BaseAIOptions {
  type: 'comfyui';
  baseUrl: string;
  username?: string;
  password?: string;
  providerOptions?: ComfyUISettings;
  pollIntervalMs?: number;
  /** Remote references require an explicit loader. Server credentials are never forwarded. */
  loadReferenceUrl?: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
}

/** Native sd-server settings. No recipe, component files or sampler are selected by the SDK. */
export type SdServerSettings = {
  models?: Record<string, string>;
  sampleParams?: Record<string, unknown>;
  lora?: Array<{ path: string; multiplier: number; is_high_noise?: boolean }>;
  outputFormat?: 'png' | 'jpeg' | 'webp' | 'avi' | 'webm' | 'mp4';
  /** Trusted caller-provided video script and named inputs for /dgl/jobs. */
  dgl?: {
    source: string;
    inputs: Record<string, { type: 'bytes' | 'string'; value: string }>;
  };
};

export interface SdServerOptions extends BaseAIOptions {
  type: 'sd-server';
  baseUrl: string;
  apiKey?: string;
  providerOptions?: SdServerSettings;
  /** Milliseconds between picture polls. Defaults to 1000. */
  pollIntervalMs?: number;
  /** Optional caller-controlled URL loader. The adapter never forwards server credentials to references. */
  loadReferenceUrl?: (url: string, signal: AbortSignal) => Promise<Uint8Array>;
}

/**
 * Union type for all provider options
 */
export type GetAIOptions =
  | OpenAIOptions
  | ChatGPTPlanOptions
  | LiteLLMOptions
  | BifrostOptions
  | OllamaOptions
  | GeminiOptions
  | AnthropicOptions
  | HuggingFaceOptions
  | BedrockOptions
  | ClaudeCliOptions
  | Qwen3TTSOptions
  | OpenAICompatVideoOptions
  | ByteplusModelArkOptions
  | SeevioOptions
  | SdServerOptions
  | ComfyUIOptions
  | TypeSafeOptions
  | LayaOptions
  | SmrtDualOptions
  | WebLLMOptions;

/**
 * Base error class for all AI operations.
 * Provider-specific errors are mapped to subclasses for structured error handling.
 *
 * @param message - Human-readable error description
 * @param code - Machine-readable error code (e.g., 'AUTH_ERROR', 'RATE_LIMIT')
 * @param provider - Provider that raised the error (e.g., 'openai', 'anthropic')
 * @param model - Model involved in the error, if applicable
 */
export class AIError extends Error {
  constructor(
    message: string,
    public code: string,
    public provider?: string,
    public model?: string,
    public retryable: boolean = false,
  ) {
    super(message);
    this.name = 'AIError';
  }
}

/**
 * A video prompt was acknowledged but could not be removed after an abort.
 * Save the handle and follow the original job instead of submitting again.
 */
export class ComfyUICancellationError extends AIError {
  constructor(public readonly job: VideoGenerationJob) {
    super(
      'Could not confirm removal of the accepted video prompt',
      'COMFYUI_CANCEL_FAILED',
      'comfyui',
    );
    this.name = 'ComfyUICancellationError';
  }
}

/** Only a confirmed refusal is safe to submit elsewhere. Never retry an uncertain POST automatically. */
export class GenerationSubmitError extends AIError {
  constructor(
    message: string,
    public override code: 'GENERATION_REFUSED' | 'GENERATION_UNCERTAIN',
    provider: string,
  ) {
    super(message, code, provider);
    this.name = 'GenerationSubmitError';
  }
}

/**
 * Thrown when API key or credentials are invalid or missing.
 *
 * @param provider - Provider that rejected authentication
 */
export class AuthenticationError extends AIError {
  constructor(provider?: string) {
    super('Authentication failed', 'AUTH_ERROR', provider, undefined, false);
    this.name = 'AuthenticationError';
  }
}

/** What a provider said about a rate limit, as kept on {@link RateLimitError}. */
export interface RateLimitErrorDetails {
  /**
   * The provider's own reason text, for example
   * `token limit exceeded (277867/250000, resets every 1h)`.
   */
  reason?: string;
  /**
   * Milliseconds until the limit resets, when the provider said so: a
   * `Retry-After` header, a reset header, or text such as "try again in 20s".
   */
  retryAfterMs?: number;
  /**
   * Length of the limit window the provider named without saying when it
   * resets ("resets every 1h"); the limit lifts within this time.
   */
  limitWindowMs?: number;
  /** Model the request was for, when known. */
  model?: string;
  /** The provider error this was mapped from. */
  cause?: unknown;
  /**
   * Longest wait still worth retrying soon. When the reset is further away
   * (`retryAfterMs`, else `limitWindowMs`), `retryable` is false. Defaults to
   * {@link DEFAULT_RATE_LIMIT_MAX_RETRY_DELAY_MS}; `rateLimit.maxRetryDelayMs`
   * overrides it for paced clients.
   */
  maxRetryDelayMs?: number;
}

/**
 * Default for {@link RateLimitErrorDetails.maxRetryDelayMs}: a rate limit that
 * resets more than a minute away is not worth retrying in-process.
 */
export const DEFAULT_RATE_LIMIT_MAX_RETRY_DELAY_MS = 60_000;

/**
 * Whether a rate limit that lifts after `waitMs` is worth retrying soon, given
 * the longest acceptable wait. An unknown wait counts as retryable.
 */
export function isRateLimitRetryableSoon(
  waitMs: number | undefined,
  maxRetryDelayMs: number = DEFAULT_RATE_LIMIT_MAX_RETRY_DELAY_MS,
): boolean {
  return waitMs === undefined || waitMs <= maxRetryDelayMs;
}

const MAX_RATE_LIMIT_REASON_LENGTH = 500;

/**
 * Thrown when the provider's rate limit has been exceeded.
 *
 * @param provider - Provider that enforced the rate limit
 * @param retryAfter - Seconds to wait before retrying, if provided by the API
 * @param details - The provider's reason text and reset hints
 */
export class RateLimitError extends AIError {
  /**
   * False when the limit resets further away than the longest wait worth
   * retrying soon (see {@link RateLimitErrorDetails.maxRetryDelayMs}).
   */
  declare retryable: boolean;
  /** Seconds until the limit resets, when the provider said so. */
  public retryAfter?: number;
  /** Milliseconds until the limit resets, when the provider said so. */
  public retryAfterMs?: number;
  /** Length of a limit window named without a reset time (see details). */
  public limitWindowMs?: number;
  /** The provider's own reason text, when it sent one. */
  public reason?: string;

  constructor(
    provider?: string,
    retryAfter?: number,
    details: RateLimitErrorDetails = {},
  ) {
    const retryAfterMs = finiteNonNegative(
      details.retryAfterMs ??
        (retryAfter !== undefined ? retryAfter * 1000 : undefined),
    );
    const seconds =
      finiteNonNegative(retryAfter) ??
      (retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : undefined);
    const reason = details.reason
      ?.replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_RATE_LIMIT_REASON_LENGTH);
    super(
      `Rate limit exceeded${reason ? `: ${reason}` : ''}${seconds ? `, retry after ${seconds}s` : ''}`,
      'RATE_LIMIT',
      provider,
      details.model,
      true,
    );
    this.name = 'RateLimitError';
    this.retryAfter = seconds;
    this.retryAfterMs = retryAfterMs;
    this.limitWindowMs = finiteNonNegative(details.limitWindowMs);
    // A limit that lifts far away is not worth retrying soon: job runners
    // should reschedule after `retryAfterMs` (or `limitWindowMs`) instead.
    this.retryable = isRateLimitRetryableSoon(
      this.retryAfterMs ?? this.limitWindowMs,
      details.maxRetryDelayMs,
    );
    this.reason = reason || undefined;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : undefined;
}

/**
 * Thrown when the requested model does not exist or is not available.
 *
 * @param model - The model identifier that was not found
 * @param provider - Provider that was queried
 */
export class ModelNotFoundError extends AIError {
  constructor(model: string, provider?: string) {
    super(
      `Model not found: ${model}`,
      'MODEL_NOT_FOUND',
      provider,
      model,
      false,
    );
    this.name = 'ModelNotFoundError';
  }
}

/**
 * Thrown when the input exceeds the model's maximum context window.
 *
 * @param provider - Provider that reported the error
 * @param model - Model whose context limit was exceeded
 */
export class ContextLengthError extends AIError {
  constructor(provider?: string, model?: string) {
    super(
      'Input exceeds maximum context length',
      'CONTEXT_LENGTH_EXCEEDED',
      provider,
      model,
      false,
    );
    this.name = 'ContextLengthError';
  }
}

/**
 * Thrown by the `webllm` provider when the browser exposes no WebGPU
 * (`navigator.gpu` is absent). Catch it to show a fallback.
 */
export class WebGPUUnavailableError extends AIError {
  constructor(provider = 'webllm', detail?: string) {
    super(
      detail ??
        'WebGPU is not available in this environment (navigator.gpu is missing); on-device inference cannot run.',
      'WEBGPU_UNAVAILABLE',
      provider,
      undefined,
      false,
    );
    this.name = 'WebGPUUnavailableError';
  }
}

/**
 * Thrown by the `webllm` provider when the optional peer dependency
 * `@mlc-ai/web-llm` cannot be imported.
 */
export class WebLLMPeerMissingError extends AIError {
  constructor(cause?: unknown) {
    super(
      'The webllm provider needs the optional peer dependency @mlc-ai/web-llm. Install it with `pnpm add @mlc-ai/web-llm` (or the npm/yarn equivalent).',
      'WEBLLM_PEER_MISSING',
      'webllm',
      undefined,
      false,
    );
    this.name = 'WebLLMPeerMissingError';
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Thrown when content is blocked by the provider's safety/content filters.
 *
 * @param provider - Provider that filtered the content
 * @param model - Model that triggered the filter
 */
export class ContentFilterError extends AIError {
  constructor(provider?: string, model?: string) {
    super(
      'Content filtered by safety systems',
      'CONTENT_FILTERED',
      provider,
      model,
      false,
    );
    this.name = 'ContentFilterError';
  }
}

// ============================================================================
// Video Generation Types
// ============================================================================

/**
 * Lifecycle status of an asynchronous video-generation job.
 */
export type VideoGenerationStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

/**
 * A reference image supplied to guide video generation (image-to-video,
 * first/last frame, subject/style conditioning).
 */
export interface VideoGenerationReferenceImage {
  /**
   * Image as a URL, base64 data URL, or raw bytes.
   */
  image: string | Buffer;

  /**
   * MIME type of `image`, required when `image` is a Buffer.
   */
  mimeType?: string;

  /**
   * Provider-specific reference role, e.g. `'first_frame'`, `'last_frame'`,
   * `'reference_image'`, `'style'`, or `'asset'`. Providers that don't
   * recognize a role fall back to their default reference behavior.
   */
  role?: string;
}

/** URL reference retained for callers that extend the original interface. */
export interface VideoGenerationReferenceMedia {
  type: 'image' | 'video' | 'audio';
  url: string;
  mimeType?: string;
  durationSeconds?: number;
}

/** A reference has exactly one source. Local file paths must come from trusted callers. */
export type VideoGenerationReferenceInput =
  | (VideoGenerationReferenceMedia & { data?: never; filePath?: never })
  | (Omit<VideoGenerationReferenceMedia, 'url'> & { url?: never } & (
        | { data: Uint8Array; filePath?: never }
        | { filePath: string; data?: never }
      ));

/**
 * Options for submitting an asynchronous video-generation job.
 */
export interface VideoGenerationOptions<Settings extends object = object>
  extends MediaGenerationOptions<Settings> {
  /** Exact frame count, taking precedence over durationSeconds. */
  frames?: number;
  /** Lifetime across polls for providers supporting job deadlines, separate from the submit timeout. */
  jobTimeoutMs?: number;

  /**
   * Model to use for video generation (provider-specific id).
   */
  model?: string;

  /**
   * Text description of the desired video. Optional for providers that
   * support pure image-to-video generation from `referenceImages` alone.
   */
  prompt?: string;

  /**
   * Reference image(s) for image-to-video or style/subject conditioning.
   */
  referenceImages?: VideoGenerationReferenceImage[];

  /**
   * Provider-neutral file, byte or URL image, video, and audio reference assets.
   * Existing `referenceImages` remains supported for providers that accept
   * bytes or data URLs; providers such as Seevio that retrieve public assets
   * directly require HTTPS URLs here.
   */
  referenceMedia?: VideoGenerationReferenceInput[];

  /**
   * Duration of the generated clip in seconds.
   */
  durationSeconds?: number;

  /**
   * Resolution label such as `'720p'` or `'1080p'` (provider-dependent).
   */
  resolution?: string;

  /**
   * Aspect ratio such as `'16:9'`, `'9:16'`, or `'1:1'`.
   */
  aspectRatio?: string;

  /** Whether a provider that supports native audio should generate it. */
  generateAudio?: boolean;

  /** Whether a provider that supports it should return a final-frame URL. */
  returnLastFrame?: boolean;

  /**
   * Frames per second for the generated video. Support varies by provider.
   */
  fps?: number;

  /**
   * Custom tags to attach to the usage event emitted for this job.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;
}

/**
 * Serializable handle for an in-flight or completed video-generation job.
 *
 * Consumers persist this (e.g. as JSON in a database checkpoint) so they can
 * resume polling after a process restart. Every field is plain
 * JSON-serializable data — no closures, streams, or provider client
 * instances — so the handle round-trips through `JSON.stringify` /
 * `JSON.parse` unchanged.
 *
 * `jobId` and `provider` are the load-bearing fields every provider needs to
 * resume polling; `raw` may carry provider-specific resume context (e.g.
 * which auth mode a job was submitted under) that is opaque to callers but
 * required for a provider to correctly service the resumed request.
 * Consumers must persist and pass back the **whole** handle verbatim —
 * reconstructing a handle from just `jobId` (dropping `raw`) is not
 * guaranteed to work.
 */
export interface VideoGenerationJob {
  /**
   * Provider-assigned job or operation identifier.
   */
  jobId: string;

  /**
   * Provider that created the job (e.g. `'gemini'`, `'byteplus-modelark'`).
   */
  provider: string;

  /**
   * Model used for the job.
   */
  model: string;

  /**
   * ISO-8601 timestamp for when the job was submitted.
   */
  createdAt: string;

  /**
   * Provider-specific data needed to resume polling (e.g. an operation
   * resource name shape, or routing hints). Opaque to callers; always
   * JSON-serializable.
   */
  raw?: Record<string, unknown>;
}

/**
 * Result of a completed video-generation job.
 */
export interface VideoGenerationResult {
  provider?: string;
  /**
   * Temporary or permanent URL to the generated video, when the provider
   * returns a downloadable link instead of inline bytes.
   */
  url?: string;

  /**
   * Raw generated video bytes, when the provider returns inline data
   * instead of (or in addition to) a URL.
   */
  data?: Buffer;

  /**
   * MIME type of the generated video (e.g. `'video/mp4'`).
   */
  mimeType: string;

  /**
   * Duration of the generated video in seconds, where reported.
   */
  durationSeconds?: number;

  /**
   * Width of the generated video in pixels, where reported.
   */
  width?: number;

  /**
   * Height of the generated video in pixels, where reported.
   */
  height?: number;

  /** Time at which a temporary result URL expires, when the provider reports it. */
  expiresAt?: string;

  /** Optional URL for a returned final frame, when requested and supported. */
  lastFrameUrl?: string;
}

/** Provider-neutral credit reservation and settlement metadata for a video job. */
export interface VideoGenerationBillingMetadata {
  /** Credits reserved or settled for the task, when the provider reports them. */
  credits?: number;
  /** Normalized reservation lifecycle state. */
  status?: 'reserved' | 'charged' | 'refunded' | 'refund_failed';
  /** An unrecognized provider billing state retained for diagnostics. */
  rawStatus?: string;
}

/**
 * Status snapshot for a video-generation job, as returned by
 * {@link AIInterface.getVideoGenerationJob}.
 */
export interface VideoGenerationStatusResult {
  /** Named operation, when progress is scoped to one stage. */
  stage?: string;
  /**
   * Current lifecycle status of the job.
   */
  status: VideoGenerationStatus;

  /**
   * Provider-reported progress percentage (0-100), where available.
   */
  progress?: number;

  /**
   * Human-readable error message, populated when `status` is `'failed'`.
   */
  error?: string;

  /**
   * The provider's raw, unrecognized status string. Only set when the
   * provider reported a status value this package doesn't have an explicit
   * mapping for. Providers must never invent a terminal state (`'failed'`
   * or `'succeeded'`) for a status they don't understand — an unrecognized
   * value is mapped to `'running'` with the original string preserved here,
   * so a mid-render status a provider adds later (e.g. a new gateway
   * synonym for "processing") never gets misread as a failure that would
   * cause a caller to resubmit and double-bill.
   */
  rawStatus?: string;

  /**
   * Populated once `status` is `'succeeded'`. For providers whose status
   * endpoint returns the payload inline, this is equivalent to calling
   * {@link AIInterface.fetchVideoGenerationResult} with the same handle.
   * Providers whose result requires a separate download (e.g. large binary
   * content behind its own endpoint) may populate metadata here (mimeType,
   * durationSeconds, width, height) while leaving `url`/`data` unset until
   * `fetchVideoGenerationResult` is called explicitly.
   */
  result?: VideoGenerationResult;

  /** Provider-reported credit reservation or settlement metadata. */
  billing?: VideoGenerationBillingMetadata;
}

// ============================================================================
// Text-to-Speech (TTS) Types
// ============================================================================

/**
 * Options for text-to-speech synthesis
 */
export interface TTSOptions {
  /**
   * TTS model to use (e.g., 'qwen3-tts-1.7b', 'qwen3-tts-0.6b')
   */
  model?: string;

  /**
   * Voice ID or profile reference to use for synthesis
   */
  voice?: string;

  /**
   * ISO language code (e.g., 'en-US', 'zh-CN')
   * Supported: Chinese, English, Japanese, Korean, German, French, Russian, Portuguese, Spanish, Italian
   */
  language?: string;

  /**
   * Speech rate multiplier (0.5 - 2.0, default: 1.0)
   */
  speed?: number;

  /**
   * Pitch adjustment in semitones (-20 to 20, default: 0)
   */
  pitch?: number;

  /**
   * Output audio format
   */
  outputFormat?: 'wav' | 'mp3' | 'ogg';

  /**
   * Whether to stream the audio output
   */
  stream?: boolean;

  /**
   * Whether to include word-level timing information for lip-sync
   */
  includeWordTimings?: boolean;

  /**
   * Per-call tags for usage events.
   * Merged over any global `usageTags` from provider options.
   */
  usageTags?: Record<string, string>;
}

/**
 * Options for voice cloning from audio samples
 */
export interface VoiceCloneOptions {
  /**
   * Model to use for voice cloning
   */
  model?: string;

  /**
   * Audio sample for cloning (3+ seconds recommended)
   * Can be a Buffer or base64-encoded string
   */
  sampleAudio: Buffer | string;

  /**
   * MIME type of the sample audio (e.g., 'audio/wav', 'audio/mp3')
   */
  sampleMimeType?: string;

  /**
   * Name for the cloned voice profile
   */
  name?: string;

  /**
   * Description of the voice
   */
  description?: string;

  /**
   * Language of the voice sample
   */
  language?: string;
}

/**
 * Options for voice design via natural language description
 */
export interface VoiceDesignOptions {
  /**
   * Model to use for voice design
   */
  model?: string;

  /**
   * Natural language description of the desired voice
   * e.g., "warm female voice with slight British accent, professional news anchor tone"
   */
  description: string;

  /**
   * Primary language for the voice
   */
  language?: string;

  /**
   * Target gender for the voice
   */
  gender?: 'male' | 'female' | 'neutral';
}

/**
 * Word timing information for lip-sync alignment
 */
export interface WordTiming {
  /**
   * The word or phoneme
   */
  word: string;

  /**
   * Start time in seconds
   */
  start: number;

  /**
   * End time in seconds
   */
  end: number;
}

/**
 * Response from text-to-speech synthesis
 */
export interface TTSResponse {
  /**
   * Generated audio data
   */
  audio: Buffer;

  /**
   * MIME type of the audio (e.g., 'audio/wav', 'audio/mp3')
   */
  mimeType: string;

  /**
   * Duration of the audio in seconds
   */
  duration: number;

  /**
   * Word-level timing information for lip-sync (if requested)
   */
  wordTimings?: WordTiming[];

  /**
   * Model used for generation
   */
  model?: string;

  /**
   * Sample rate in Hz (e.g., 22050, 44100)
   */
  sampleRate?: number;
}

/**
 * Voice profile information
 */
export interface Voice {
  /**
   * Unique identifier for the voice
   */
  id: string;

  /**
   * Human-readable name for the voice
   */
  name: string;

  /**
   * Primary language of the voice (ISO code)
   */
  language: string;

  /**
   * Gender of the voice
   */
  gender?: 'male' | 'female' | 'neutral';

  /**
   * Description of the voice characteristics
   */
  description?: string;

  /**
   * Whether this is a cloned voice
   */
  isCloned?: boolean;

  /**
   * Whether this was designed via natural language
   */
  isDesigned?: boolean;

  /**
   * URL to a sample of this voice (if available)
   */
  sampleUrl?: string;

  /**
   * Provider-specific voice data/embedding
   */
  voiceData?: Record<string, any>;
}

/**
 * Options for listing available voices
 */
export interface VoiceListOptions {
  /**
   * Filter by language
   */
  language?: string;

  /**
   * Filter by gender
   */
  gender?: 'male' | 'female' | 'neutral';

  /**
   * Include cloned voices
   */
  includeCloned?: boolean;

  /**
   * Include designed voices
   */
  includeDesigned?: boolean;
}
