/** biome-ignore-all lint/style/useNamingConvention: Fixtures mirror Telnyx's JSON field names. */
import { describe, expect, it, vi } from 'vitest';
import {
  getMessageClient,
  isSmsOptions,
  type Message,
  TelnyxAdapter,
  type TelnyxOptions,
} from '../src/index.js';

const from = '+12025550101';
const to = '+12025550102';
const endpoint = 'https://api.telnyx.com/v2/messages';
const id = 'b0c7e8cb-6227-4c74-9f32-c7f80c30934b';
const options = {
  type: 'sms',
  provider: 'telnyx',
  apiKey: 'stub-only',
  from,
} satisfies TelnyxOptions;
const message: Message = {
  from: { address: from },
  to: [{ address: to }],
  content: 'Stub SMS with a sensitive link',
};

function record(status?: string) {
  return {
    id,
    direction: 'outbound',
    type: 'SMS',
    from: { phone_number: from },
    to: [{ phone_number: to, status }],
    text: message.content,
    received_at: '2026-12-22T12:00:00Z',
  };
}

describe('Telnyx SMS', () => {
  it('registers a stateless outbound client without HTTP calls', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = await getMessageClient({ ...options, fetch });

    expect(isSmsOptions(options)).toBe(true);
    expect(client).toBeInstanceOf(TelnyxAdapter);
    expect(client.getAdapter()).toBe('sms');
    expect(client.getCapabilities()).toMatchObject({
      send: true,
      receive: false,
    });
    expect(client.isConnected()).toBe(false);
    await client.connect();
    expect(client.isConnected()).toBe(true);
    await client.disconnect();
    expect(client.isConnected()).toBe(false);
    await expect(client.fetch()).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
    await expect(client.getThread(id)).rejects.toMatchObject({
      code: 'NOT_SUPPORTED',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [{ apiKey: undefined }, 'AUTHENTICATION_ERROR'],
    [{ apiKey: '' }, 'AUTHENTICATION_ERROR'],
    [{ apiKey: 'bad\nkey' }, 'AUTHENTICATION_ERROR'],
    [{ provider: undefined }, 'INVALID_CONFIG'],
    [{ provider: 'unsupported' }, 'INVALID_CONFIG'],
    [{ from: '2025550101' }, 'INVALID_CONFIG'],
  ])('validates invalid configuration case %#', async (overrides, code) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      getMessageClient({ ...options, ...overrides, fetch } as TelnyxOptions),
    ).rejects.toMatchObject({ code, provider: 'telnyx' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { to: undefined },
    { to: [] },
    { to: [{ id: to }] },
    { to: [{ address: '+1 (202) 555-0102' }] },
    { to: [{ address: '+02025550102' }] },
    { to: [{ address: `${to}\n` }] },
    { to: [{ address: '+1234567890123456' }] },
    { to: [{ address: to }, { address: '+12025550103' }] },
    { to: [{ address: from }] },
    { from: { address: to } },
    { content: ' ' },
    { html: '<b>No</b>' },
    { attachments: [{ contentType: 'image/png', size: 1 }] },
  ] satisfies Partial<Message>[])('rejects unsupported send input case %#', async (overrides) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = await getMessageClient({ ...options, fetch });
    await expect(
      client.send({ ...message, ...overrides }),
    ).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'changed:value',
    'has spaces',
    'bad\n',
    'a'.repeat(256),
  ])('rejects an invalid idempotency key case %#', async (idempotencyKey) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = await getMessageClient({ ...options, fetch });
    await expect(
      client.send(message, { idempotencyKey }),
    ).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends plain text and returns an acceptance without raw response data', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ data: record('queued') }));
    const client = await getMessageClient({ ...options, fetch });

    const result = await client.send({ ...message, from: {} });
    const [url, request] = fetch.mock.calls[0];
    const headers = new Headers(request?.headers);
    expect(url).toBe(endpoint);
    expect(request).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(headers.get('Authorization')).toBe('Bearer stub-only');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.has('Idempotency-Key')).toBe(false);
    expect(JSON.parse(String(request?.body))).toEqual({
      from,
      to,
      text: message.content,
      type: 'SMS',
    });
    expect(result).toEqual({
      success: true,
      messageId: id,
      deliveryStatus: 'queued',
      timestamp: expect.any(Date),
    });
  });

  it('leaves retry with the caller and replays an identical request after a lost acknowledgement', async () => {
    const idempotencyKey = 'opaque-operation-1';
    let acceptedBody: BodyInit | null | undefined;
    let acceptances = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
      expect(new Headers(request?.headers).get('Idempotency-Key')).toBe(
        idempotencyKey,
      );
      if (acceptances === 0) {
        acceptedBody = request?.body;
        acceptances += 1;
        throw new Error(message.content);
      }
      expect(request?.body).toBe(acceptedBody);
      return Response.json(
        { data: record('queued') },
        {
          headers: { 'Idempotent-Replayed': 'true' },
        },
      );
    });
    const client = await getMessageClient({ ...options, fetch });

    await expect(
      client.send(message, { idempotencyKey }),
    ).rejects.toMatchObject({
      code: 'CONNECTION_ERROR',
      cause: undefined,
      message: 'Could not complete the Telnyx request',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const restartedClient = await getMessageClient({ ...options, fetch });
    await expect(
      restartedClient.send(message, { idempotencyKey }),
    ).resolves.toMatchObject({
      messageId: id,
      deliveryStatus: 'queued',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(acceptances).toBe(1);
  });

  it.each([
    ['queued', 'queued'],
    ['sending', 'queued'],
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['sending_failed', 'failed'],
    ['delivery_failed', 'failed'],
    ['delivery_unconfirmed', 'unconfirmed'],
    ['new_provider_status', 'unknown'],
    [undefined, 'unknown'],
  ])('normalizes readback state %s to %s', async (providerStatus, deliveryStatus) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({
        data: {
          ...record(providerStatus),
          errors: [{ code: '30003', detail: message.content }],
        },
      }),
    );
    const client = await getMessageClient({ ...options, fetch });

    await expect(client.getMessage(id)).resolves.toEqual({
      id,
      from: { address: from },
      to: [{ address: to }],
      content: message.content,
      timestamp: new Date('2026-12-22T12:00:00Z'),
      deliveryStatus,
      deliveryErrorCodes: ['30003'],
    });
    expect(fetch).toHaveBeenCalledWith(
      `${endpoint}/${id}`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('allows status readback when message text and timestamps are absent', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({
        data: { ...record('delivered'), text: null, received_at: 'invalid' },
      }),
    );
    const client = await getMessageClient({ ...options, fetch });
    await expect(client.getMessage(id)).resolves.toMatchObject({
      content: '',
      timestamp: undefined,
      deliveryStatus: 'delivered',
      deliveryErrorCodes: [],
    });
  });

  it.each([
    { direction: 'inbound' },
    { type: 'MMS' },
    { from: { phone_number: '+12025550103' } },
  ])('limits readback to outbound SMS from the configured sender case %#', async (fields) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      Response.json({
        data: { ...record('delivered'), ...fields },
      }),
    );
    const client = await getMessageClient({ ...options, fetch });
    await expect(client.getMessage(id)).rejects.toMatchObject({
      code: 'MESSAGE_NOT_FOUND',
    });
  });

  it.each([
    [401, undefined, 'AUTHENTICATION_ERROR'],
    [409, '10036', 'IDEMPOTENCY_IN_PROGRESS'],
    [422, '10027', 'IDEMPOTENCY_CONFLICT'],
    [422, '10015', 'SEND_ERROR'],
    [403, '40300', 'SMS_BLOCKED'],
    [403, '40305', 'SEND_ERROR'],
    [429, undefined, 'RATE_LIMIT'],
    [503, '10016', 'CONNECTION_ERROR'],
  ])('normalizes HTTP %d with provider code %s as %s', async (status, providerCode, code) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { errors: [{ code: providerCode, detail: message.content }] },
          { status, headers: { 'Retry-After': '20' } },
        ),
      );
    const client = await getMessageClient({ ...options, fetch });
    const rejection = client.send(message);
    await expect(rejection).rejects.toMatchObject({
      code,
      provider: 'telnyx',
      cause: undefined,
    });
    await expect(rejection).rejects.not.toThrow(message.content);
    if (status === 429)
      await expect(rejection).rejects.toMatchObject({ retryAfter: 20 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'AUTHENTICATION_ERROR'],
    [404, 'MESSAGE_NOT_FOUND'],
    [502, 'CONNECTION_ERROR'],
  ])('normalizes unsuccessful readback HTTP %d with a non-JSON body', async (status, code) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(message.content, { status }));
    const client = await getMessageClient({ ...options, fetch });
    await expect(client.getMessage(id)).rejects.toMatchObject({ code });
  });

  it('rejects malformed provider acceptance and untrusted readback IDs', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: 'missing-valid-identifier' } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...record('delivered'),
            id: '00000000-0000-0000-0000-000000000000',
          },
        }),
      );
    const client = await getMessageClient({ ...options, fetch });

    await expect(client.getMessage('not-a-uuid')).rejects.toMatchObject({
      code: 'INVALID_MESSAGE',
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.send(message)).rejects.toMatchObject({
      code: 'INVALID_PROVIDER_RESPONSE',
    });
    await expect(client.getMessage(id)).rejects.toMatchObject({
      code: 'INVALID_PROVIDER_RESPONSE',
    });
  });
});
