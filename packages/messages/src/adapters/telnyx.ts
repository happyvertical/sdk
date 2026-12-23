import { BaseMessageClient } from '../shared/base.js';
import {
  AuthenticationError,
  ConnectionError,
  InvalidMessageError,
  MessageNotFoundError,
  MessagingError,
  RateLimitError,
  SendError,
} from '../shared/errors.js';
import type {
  FetchOptions,
  Message,
  MessageClientCapabilities,
  SendOptions,
  SmsDeliveryStatus,
  SmsMessage,
  SmsMessageClient,
  SmsSendResult,
  TelnyxOptions,
} from '../shared/types.js';

const provider = 'telnyx';
const endpoint = 'https://api.telnyx.com/v2/messages';
const e164 = /^\+[1-9]\d{1,14}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const replayKey = /^[A-Za-z0-9_-]{1,255}$/;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorCodes(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  return errors.flatMap((error: unknown) => {
    const code = asObject(error)?.code;
    return typeof code === 'string' && /^\d{5}$/.test(code) ? [code] : [];
  });
}

function destination(data: Record<string, unknown>) {
  return Array.isArray(data.to) && data.to.length === 1
    ? asObject(data.to[0])
    : undefined;
}

function normalizeStatus(status: unknown): SmsDeliveryStatus {
  switch (status) {
    case 'queued':
    case 'sending':
      return 'queued';
    case 'sent':
    case 'delivered':
      return status;
    case 'sending_failed':
    case 'delivery_failed':
      return 'failed';
    case 'delivery_unconfirmed':
      return 'unconfirmed';
    default:
      return 'unknown';
  }
}

function invalidResponse(): MessagingError {
  return new MessagingError(
    'Telnyx returned an invalid message response',
    'INVALID_PROVIDER_RESPONSE',
    provider,
  );
}

export class TelnyxAdapter
  extends BaseMessageClient
  implements SmsMessageClient
{
  readonly #apiKey: string;
  readonly #from: string;
  readonly #request: typeof fetch;

  constructor(options: TelnyxOptions) {
    super({ type: 'sms', logger: options.logger, debug: options.debug });
    if (options.provider !== provider) {
      throw new MessagingError(
        'Unsupported SMS provider',
        'INVALID_CONFIG',
        provider,
      );
    }
    if (
      typeof options.apiKey !== 'string' ||
      !/^[\x21-\x7E]+$/.test(options.apiKey)
    ) {
      throw new AuthenticationError(
        'A valid Telnyx API key is required',
        provider,
      );
    }
    if (typeof options.from !== 'string' || !e164.test(options.from)) {
      throw new MessagingError(
        'Telnyx sender must be an E.164 phone number',
        'INVALID_CONFIG',
        provider,
      );
    }
    this.#apiKey = options.apiKey;
    this.#from = options.from;
    this.#request = options.fetch ?? globalThis.fetch;
  }

  async send(message: Message, options?: SendOptions): Promise<SmsSendResult> {
    this.validateMessage(message);
    const to = message.to?.length === 1 ? message.to[0]?.address : undefined;
    if (typeof to !== 'string' || !e164.test(to)) {
      throw new InvalidMessageError(
        'SMS requires one E.164 recipient address',
        provider,
      );
    }
    if (to === this.#from) {
      throw new InvalidMessageError(
        'SMS recipient must differ from the sender',
        provider,
      );
    }
    if (
      message.from.address !== undefined &&
      message.from.address !== this.#from
    ) {
      throw new InvalidMessageError(
        'SMS sender address must match the configured sender',
        provider,
      );
    }
    if (
      typeof message.content !== 'string' ||
      !message.content.trim() ||
      message.html ||
      message.attachments?.length
    ) {
      throw new InvalidMessageError(
        'SMS requires plain text without attachments',
        provider,
      );
    }

    const headers = new Headers({ 'Content-Type': 'application/json' });
    const key = options?.idempotencyKey;
    if (key !== undefined) {
      if (typeof key !== 'string' || !replayKey.test(key)) {
        throw new InvalidMessageError(
          'Invalid Telnyx idempotency key',
          provider,
        );
      }
      headers.set('Idempotency-Key', key);
    }
    const data = await this.requestMessage({
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: this.#from,
        to,
        text: message.content,
        type: 'SMS',
      }),
    });
    return {
      success: true,
      messageId: data.id,
      timestamp: new Date(),
      deliveryStatus: normalizeStatus(destination(data)?.status),
    };
  }

  async getMessage(messageId: string): Promise<SmsMessage> {
    if (typeof messageId !== 'string' || !uuid.test(messageId)) {
      throw new InvalidMessageError(
        'Telnyx message ID must be a UUID',
        provider,
      );
    }
    const data = await this.requestMessage({ method: 'GET' }, messageId);
    if (data.id.toLowerCase() !== messageId.toLowerCase())
      throw invalidResponse();

    const from = asObject(data.from)?.phone_number;
    const recipient = destination(data);
    const to = recipient?.phone_number;
    if (
      data.direction !== 'outbound' ||
      data.type !== 'SMS' ||
      from !== this.#from
    ) {
      throw new MessageNotFoundError(messageId, provider);
    }
    if (typeof to !== 'string' || !e164.test(to)) throw invalidResponse();

    const receivedAt =
      typeof data.received_at === 'string' ? Date.parse(data.received_at) : NaN;
    return {
      id: data.id,
      from: { address: from },
      to: [{ address: to }],
      content: typeof data.text === 'string' ? data.text : '',
      timestamp: Number.isFinite(receivedAt) ? new Date(receivedAt) : undefined,
      deliveryStatus: normalizeStatus(recipient?.status),
      deliveryErrorCodes: errorCodes(data.errors),
    };
  }

  async fetch(_options?: FetchOptions): Promise<Message[]> {
    throw new MessagingError(
      'SMS inbox polling is unsupported',
      'NOT_SUPPORTED',
      provider,
    );
  }

  async getThread(_threadId: string): Promise<Message[]> {
    throw new MessagingError(
      'SMS thread lookup is unsupported',
      'NOT_SUPPORTED',
      provider,
    );
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  getCapabilities(): MessageClientCapabilities {
    return {
      send: true,
      receive: false,
      threads: false,
      channels: false,
      reactions: false,
      attachments: false,
      richText: false,
    };
  }

  getAdapter(): 'sms' {
    return 'sms';
  }

  private async requestMessage(
    init: RequestInit,
    messageId?: string,
  ): Promise<Record<string, unknown> & { id: string }> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.#apiKey}`);
    const url = messageId ? `${endpoint}/${messageId}` : endpoint;
    let response: Response;
    try {
      response = await this.#request(url, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      // A lost acknowledgement can leave the provider outcome unknown.
      throw new ConnectionError(
        'Could not complete the Telnyx request',
        provider,
      );
    }

    // Provider messages may echo sensitive inputs. Keep only structured codes.
    const body: unknown = await response.json().catch(() => undefined);
    const payload = asObject(body);
    if (!response.ok) {
      throw this.responseError(
        response,
        errorCodes(payload?.errors),
        messageId,
      );
    }
    const data = asObject(payload?.data);
    const id = data?.id;
    if (!data || typeof id !== 'string' || !uuid.test(id))
      throw invalidResponse();
    return { ...data, id };
  }

  private responseError(
    response: Response,
    codes: string[],
    messageId?: string,
  ): MessagingError {
    const status = response.status;
    if (status === 401) {
      return new AuthenticationError('Telnyx rejected the API key', provider);
    }
    if (status === 404 && messageId)
      return new MessageNotFoundError(messageId, provider);
    if (status === 429) {
      const header = response.headers.get('Retry-After');
      const seconds =
        header && /^\d+$/.test(header) ? Number(header) : undefined;
      return new RateLimitError(
        provider,
        Number.isSafeInteger(seconds) ? seconds : undefined,
      );
    }
    if (status === 408 || status >= 500) {
      return new ConnectionError(
        `Telnyx request failed (HTTP ${status})`,
        provider,
      );
    }
    if (!messageId && status === 409 && codes.includes('10036')) {
      return new MessagingError(
        'Telnyx is still processing the send',
        'IDEMPOTENCY_IN_PROGRESS',
        provider,
      );
    }
    if (!messageId && status === 422 && codes.includes('10027')) {
      return new MessagingError(
        'Telnyx idempotency key conflicts with a prior send',
        'IDEMPOTENCY_CONFLICT',
        provider,
      );
    }
    if (!messageId && codes.includes('40300')) {
      return new MessagingError(
        'Telnyx blocked the SMS send',
        'SMS_BLOCKED',
        provider,
      );
    }
    const detail = `Telnyx rejected the request (HTTP ${status})`;
    return messageId
      ? new MessagingError(detail, 'PROVIDER_ERROR', provider)
      : new SendError(detail, provider);
  }
}
