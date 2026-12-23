# @happyvertical/messages

A common messaging API for Slack, Twitter/X, email, and SMS.

## Send SMS with Telnyx

Configure a server-side client with a deployment-supplied API key and a
Telnyx SMS-enabled sender number assigned to a messaging profile. The sender
and the single destination in `to[0].address` use E.164 format, including
the leading `+` and country code. Set `from.address` to the configured number
or pass an empty `from` object to use that number. Supply plain text in `content`.

```ts
import { getMessageClient } from '@happyvertical/messages';

const client = await getMessageClient({
  type: 'sms',
  provider: 'telnyx',
  apiKey: config.telnyxApiKey,
  from: config.smsSender,
});

const acceptance = await client.send(
  {
    from: {},
    to: [{ address: recipientPhone }],
    content: text,
  },
  { idempotencyKey: outboundOperationId },
);

const message = await client.getMessage(acceptance.messageId);
console.log(message.deliveryStatus);
```

`send` resolves with the Telnyx message UUID after API acceptance. Track the UUID
and poll `getMessage` for outbound SMS from the configured sender. The delivery
state can be `queued`, `sent`, `delivered`, `failed`, `unconfirmed`, or `unknown`.
`sent` represents carrier handoff. `unconfirmed` represents a finalized send
without a confirmation from the carrier. Readback includes any delivery error
codes and can contain the original message body. Persist the fields the
application needs for tracking and treat the message content as sensitive.
Telnyx's [message retrieval API](https://developers.telnyx.com/api-reference/messages/retrieve-a-message)
can retrieve messages for up to 10 days after creation.

The client uses stateless HTTPS. `connect` and `disconnect` track local lifecycle
state. Credentials are checked on the first provider request.

### Retry and consent

The client makes one HTTP request per call. Supply an opaque idempotency key
of 1–255 letters, digits, underscores, or hyphens to use the
[Telnyx send replay contract](https://developers.telnyx.com/api-reference/messages/send-a-message).
If an acknowledgement is lost, reuse the original key and identical text,
sender, and recipient under the same Telnyx organization within the provider's
24-hour successful-response replay window. A replay can return the original
delivery state. Poll using the returned UUID for the current state. Without an
idempotency key, or after the replay window, a repeated send may deliver a
duplicate. Keep the logical operation and replay decision in the application.

The adapter throws `MessagingError` subclasses for failures. Inspect `code`
when deciding what to do with an attempt.

- `CONNECTION_ERROR` or `INVALID_PROVIDER_RESPONSE` can leave send acceptance
  uncertain. Reconcile using the known provider UUID or the original bounded replay.
- `IDEMPOTENCY_IN_PROGRESS` means the original request is still processing.
  `IDEMPOTENCY_CONFLICT` means the key was used with a different payload.
- `RATE_LIMIT` can include `RateLimitError.retryAfter` in seconds.
  `AUTHENTICATION_ERROR` signals rejected or missing API credentials.
- `SMS_BLOCKED` surfaces Telnyx's documented `40300` rejection, which includes
  provider STOP blocks. Reconcile blocking and consent in the caller before
  attempting another send. `SEND_ERROR` covers other send rejections.
- `MESSAGE_NOT_FOUND` means the record is unavailable to this client.

The caller owns recipient eligibility, consent, suppression, rollout and retry
policy. Check consent and suppression before sending, including before any
replay. Telnyx also applies opt-outs at the messaging profile level.
[Telnyx messaging guide](https://developers.telnyx.com/docs/messaging/messages/send-message)

### Inbound delivery events and replies

Telnyx supports signed `message.sent`, `message.finalized` and `message.received`
events. An inbound integration needs verification against the original body
and timestamp, event-ID deduplication, account and messaging-profile binding,
and protection against out-of-order delivery updates. This adapter exposes
delivery readback over HTTPS. Inbound webhook handling and reply normalization
are separate integration work. [Telnyx webhooks](https://developers.telnyx.com/docs/messaging/messages/receiving-webhooks)
