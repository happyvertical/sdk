import { ForgeError, type ForgeErrorCode } from '../forge/errors.js';
import type {
  ForgeRateLimit,
  ForgeResponse,
  ForgeTransport,
  ForgeTransportRequest,
} from '../forge/types.js';
import { trimTrailingSlashes } from '../trailing-slashes.js';

/** Fixed or lazily resolved Forgejo access token. */
export type ForgejoTokenSource = string | (() => string | Promise<string>);

/** Construction options for an authenticated Forgejo REST transport. */
export interface ForgejoTransportOptions {
  token: ForgejoTokenSource;
  /** API root of the instance, for example `https://host/api/v1`. */
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
}

function optionalInteger(value: string | null): number | undefined {
  if (value === null || !/^\s*\d+\s*$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** `Retry-After` is either delta seconds or an HTTP date. */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const seconds = optionalInteger(value);
  if (seconds !== undefined) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function responseRateLimit(headers: Headers): ForgeRateLimit | undefined {
  const limit = optionalInteger(headers.get('x-ratelimit-limit'));
  const remaining = optionalInteger(headers.get('x-ratelimit-remaining'));
  const reset = optionalInteger(headers.get('x-ratelimit-reset'));
  const retryAfter = retryAfterMs(headers.get('retry-after'));
  // Only an epoch timestamp is meaningful; some proxies send delta seconds.
  const resetAt =
    reset !== undefined && reset > 1_000_000_000
      ? new Date(reset * 1_000)
      : undefined;
  if (
    limit === undefined &&
    remaining === undefined &&
    resetAt === undefined &&
    retryAfter === undefined
  ) {
    return undefined;
  }
  return { limit, remaining, resetAt, retryAfterMs: retryAfter };
}

function errorCode(status: number, rateLimit?: ForgeRateLimit): ForgeErrorCode {
  if (status === 401) return 'AUTHENTICATION_FAILED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 422) return 'INVALID_INPUT';
  if (
    status === 429 ||
    (status === 403 &&
      (rateLimit?.remaining === 0 || rateLimit?.retryAfterMs !== undefined))
  ) {
    return 'RATE_LIMITED';
  }
  return 'PROVIDER_ERROR';
}

function configurationError(message: string): ForgeError {
  return new ForgeError(message, 'CONFIGURATION_ERROR', {
    provider: 'forgejo',
  });
}

/**
 * Authenticated Forgejo REST transport. The token is only ever sent to the
 * origin of `baseUrl`, and redirects are not followed.
 */
export class ForgejoTransport implements ForgeTransport {
  private readonly token: ForgejoTokenSource;
  private readonly baseUrl: string;
  private readonly origin: string;
  private readonly fetchImplementation: typeof globalThis.fetch;

  /**
   * Creates a Forgejo REST transport with fixed or lazy credentials.
   * @param options Token source, API root URL, and fetch override.
   * @throws {ForgeError} When `baseUrl` is missing or not a plain HTTP(S) URL.
   */
  constructor(options: ForgejoTransportOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw configurationError('Forgejo baseUrl must be an absolute URL');
    }
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      throw configurationError(
        'Forgejo baseUrl must be an HTTP(S) URL without credentials, query, or fragment',
      );
    }
    this.token = options.token;
    this.origin = url.origin;
    this.baseUrl = trimTrailingSlashes(url.href);
    this.fetchImplementation = options.fetch ?? globalThis.fetch;
  }

  /**
   * Executes one Forgejo REST request.
   * @param request Method, API-relative path, body, headers, and signal.
   * @returns Parsed data and metadata for this exact request. `X-Total-Count`
   * is reported as `metadata.pagination.totalCount`.
   * @throws {ForgeError} For transport, authentication, rate, or provider failures.
   */
  async request<T>(request: ForgeTransportRequest): Promise<ForgeResponse<T>> {
    const url = this.resolve(request.path);
    const token =
      typeof this.token === 'function' ? await this.token() : this.token;
    if (!token) throw configurationError('Forgejo token is empty');
    let response: Response;
    try {
      response = await this.fetchImplementation(url, {
        method: request.method,
        headers: {
          Accept: 'application/json',
          Authorization: `token ${token}`,
          'Content-Type': 'application/json',
          ...request.headers,
        },
        body:
          request.body === undefined ? undefined : JSON.stringify(request.body),
        redirect: 'manual',
        signal: request.signal,
      });
    } catch (cause) {
      throw new ForgeError(
        'Forgejo transport request failed',
        'TRANSPORT_ERROR',
        { cause, provider: 'forgejo', retryable: true },
      );
    }

    const requestId = response.headers.get('x-request-id') ?? undefined;
    const rateLimit = responseRateLimit(response.headers);
    let text: string;
    try {
      text = response.status === 204 ? '' : await response.text();
    } catch (cause) {
      throw new ForgeError(
        'Forgejo transport response body failed',
        'TRANSPORT_ERROR',
        {
          cause,
          provider: 'forgejo',
          status: response.status,
          requestId,
          rateLimit,
          retryable: true,
        },
      );
    }
    let data: unknown;
    try {
      data = text === '' ? undefined : JSON.parse(text);
    } catch {
      data = text;
    }

    if (!response.ok) {
      const code = errorCode(response.status, rateLimit);
      const providerMessage =
        typeof data === 'object' &&
        data !== null &&
        'message' in data &&
        typeof data.message === 'string'
          ? data.message
          : response.statusText;
      throw new ForgeError(
        `Forgejo API error: ${providerMessage.replaceAll(token, '[redacted]').slice(0, 300)}`,
        code,
        {
          provider: 'forgejo',
          status: response.status,
          requestId,
          rateLimit,
          details: text.includes(token) ? undefined : data,
          retryable: code === 'RATE_LIMITED' || response.status >= 500,
        },
      );
    }

    const totalCount = optionalInteger(response.headers.get('x-total-count'));
    return {
      data: data as T,
      metadata: {
        provider: 'forgejo',
        requestId,
        status: response.status,
        rateLimit,
        ...(totalCount === undefined
          ? {}
          : { pagination: { pages: 1, totalCount } }),
      },
    };
  }

  private resolve(path: string): string {
    const absolute = /^https?:\/\//i.test(path);
    let url: URL | undefined;
    if (absolute || path.startsWith('/')) {
      try {
        url = new URL(absolute ? path : `${this.baseUrl}${path}`);
      } catch {
        url = undefined;
      }
    }
    if (
      url === undefined ||
      url.origin !== this.origin ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new ForgeError(
        'Forgejo request path must be relative or on the configured origin',
        'INVALID_INPUT',
        { provider: 'forgejo' },
      );
    }
    return url.href;
  }
}
