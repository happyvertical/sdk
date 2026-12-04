import { createHmac } from 'node:crypto';
import type { ForgejoWebhookHeaders } from './webhooks.js';

/** Exact webhook bytes and headers suitable for deterministic tests. */
export interface ForgejoWebhookFixture {
  rawBody: Uint8Array;
  headers: ForgejoWebhookHeaders;
}

/**
 * Produces exact, repeatable webhook bytes and headers for integration suites.
 * Pass the same delivery id for duplicates, or a new id with the same payload
 * for a provider redelivery.
 * @param options Secret, delivery identity, event name, optional event type
 * (defaults to the event name), and payload.
 * @returns Exact bytes and matching Forgejo delivery headers.
 */
export function createForgejoWebhookFixture(options: {
  secret: string;
  deliveryId: string;
  event: string;
  eventType?: string;
  payload: unknown;
}): ForgejoWebhookFixture {
  const rawBody = new TextEncoder().encode(JSON.stringify(options.payload));
  const signature = createHmac('sha256', options.secret)
    .update(rawBody)
    .digest('hex');
  return {
    rawBody,
    headers: {
      'x-forgejo-delivery': options.deliveryId,
      'x-forgejo-event': options.event,
      'x-forgejo-event-type': options.eventType ?? options.event,
      'x-forgejo-signature': signature,
      'x-hub-signature-256': `sha256=${signature}`,
    },
  };
}
