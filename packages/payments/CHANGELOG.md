# @happyvertical/payments

## 0.129.0

## 0.128.0

## 0.127.1

## 0.127.0

## 0.126.8

### Patch Changes

- SDK 0.126.7 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the SQLite open-transaction scaling and custody signature validation repairs. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/52768584535.

## 0.126.7

## 0.126.6

## 0.126.5

## 0.126.4

## 0.126.3

## 0.126.2

## 0.126.1

## 0.126.0

## 0.125.0

## 0.124.6

## 0.124.5

## 0.124.4

## 0.124.3

## 0.124.2

## 0.124.1

## 0.124.0

## 0.123.0

## 0.122.1

## 0.122.0

## 0.121.0

## 0.120.1

## 0.120.0

## 0.119.0

## 0.118.0

## 0.117.0

## 0.116.8

## 0.116.7

## 0.116.6

## 0.116.5

## 0.116.4

## 0.116.3

## 0.116.2

## 0.116.1

## 0.116.0

## 0.115.1

## 0.115.0

## 0.114.1

## 0.114.0

## 0.113.1

## 0.113.0

## 0.112.3

## 0.112.2

## 0.112.1

### Patch Changes

- SDK 0.112.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve atomic conditional file create and the vault output-storage isolation fix. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/43118715535.

## 0.112.0

## 0.111.11

## 0.111.10

## 0.111.9

## 0.111.8

## 0.111.7

## 0.111.6

## 0.111.5

## 0.111.4

## 0.111.3

## 0.111.2

## 0.111.1

## 0.111.0

## 0.110.1

## 0.110.0

## 0.109.0

### Minor Changes

- f16924f: Add optional typed reverse checkout reconciliation for existing Stripe PaymentIntent and Charge evidence, scoped to account and environment with fail-closed pagination and quote identity validation.

## 0.108.0

## 0.107.0

### Minor Changes

- 64190b0: Normalize signed connected-account dispute events and expose scoped authoritative dispute retrieval with payment identities, environment context, and balance-transaction evidence.

## 0.106.1

## 0.106.0

## 0.105.12

## 0.105.11

## 0.105.10

## 0.105.9

## 0.105.8

## 0.105.7

## 0.105.6

## 0.105.5

## 0.105.4

## 0.105.3

## 0.105.2

## 0.105.1

## 0.105.0

## 0.104.1

## 0.104.0

## 0.103.7

## 0.103.6

## 0.103.5

## 0.103.4

### Patch Changes

- SDK 0.103.3 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the ChatGPT plan provider and empty Matomo daily-row repair. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/38118252085.

## 0.103.3

## 0.103.2

## 0.103.1

### Patch Changes

- SDK 0.103.0 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Preserve the DuckDB upsert conflict-key repair for referenced parent rows. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37977913268.

## 0.103.0

## 0.102.7

## 0.102.6

## 0.102.5

## 0.102.4

## 0.102.3

## 0.102.2

## 0.102.1

## 0.102.0

## 0.101.3

### Patch Changes

- SDK 0.101.2 was published to the registry but its repository release never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37264164839.

## 0.101.2

## 0.101.1

### Patch Changes

- SDK 0.101.0 was partially published and never completed. Supersede that reserved version with a fresh fixed-family release, retaining all pending changes. Recovery evidence: https://github.com/happyvertical/sdk/actions/runs/37237977423.

## 0.101.0

## 0.100.3

## 0.100.2

## 0.100.1

## 0.100.0

## 0.99.1

## 0.99.0

## 0.98.0

## 0.96.1

## 0.96.0

## 0.95.0

## 0.94.1

## 0.94.0

## 0.93.0

### Minor Changes

- 96feb84: Add the provider-neutral `CryptoCheckoutGateway` port (hosted crypto checkouts priced in fiat: idempotent creation by `orderId`, normalized status and exceptions, exact fiat paid amounts, webhook verification returning ids only) and its BTCPay implementation `createBtcpayCheckoutGateway` in `@happyvertical/payments/btcpay`. Settlement follows the gateway's own confirmation policy (BTCPay `speedPolicy`); callers never count confirmations.

  `BtcpayInvoicePaymentMethod.paymentMethodPaid` is now optional: an absent value means BTCPay did not report it (it is no longer read as `'0'`), and the Greenfield 1.x `paid` alias is read. `listInvoices` accepts `includeArchived`.

  `getCheckout()` throws the new `CryptoCheckoutNotOwnedError` (new `PaymentErrorCode` `PAYMENT_NOT_OWNED`) for a checkout the gateway did not create — routine for store-scoped webhooks; acknowledge and ignore it. Code that switches exhaustively over `PaymentErrorCode` must handle the new member.

## 0.92.0

## 0.91.0

### Minor Changes

- a99de1e: Add `@happyvertical/payments/btcpay`: a stateless BTCPay Greenfield client (`BtcpayClient`) for billing integrations — create, read, and list store invoices by `orderId`, read invoice payment methods and payments, and verify (`isValidBtcpayWebhookSignature`) and parse (`parseBtcpayWebhook`) webhooks. Errors are `BtcpayApiError` with HTTP status, Greenfield code, and retryability; they never include the API key.

  On-chain invoice payments expose their `transactionId` (parsed from the `<txid>-<vout>` payment id).

## 0.90.0

## 0.89.12

## 0.89.11

## 0.89.10

## 0.89.9

## 0.89.8

## 0.89.7

## 0.89.6

## 0.89.5

## 0.89.4

## 0.89.3

## 0.89.2

## 0.89.1

## 0.89.0

## 0.88.2

## 0.88.1

## 0.88.0

## 0.87.0

## 0.86.4

## 0.86.3

## 0.86.2

## 0.86.1

## 0.86.0

## 0.85.5

## 0.85.4

## 0.85.3

## 0.85.2

## 0.85.1

## 0.85.0

## 0.84.0

## 0.83.0

## 0.82.0

## 0.81.0

## 0.80.6

## 0.80.5

## 0.80.4

## 0.80.3

## 0.80.2

## 0.80.1

## 0.80.0

## 0.79.0

## 0.78.3

## 0.78.2

## 0.78.1

## 0.78.0

## 0.77.0

## 0.76.2

### Patch Changes

- f8af6d1: Fix `StripeAdapter.refundPayment` to read the refunded currency back from the Stripe Refund response (`readStripeResultCurrency(refund) ?? currency.toUpperCase()`) instead of always returning the requested/defaulted currency. Previously, a full refund of a payment whose currency differed from the adapter's `defaultCurrency` where the caller omitted `input.currency` could report the wrong `RefundResult.currency` (the adapter default rather than the actual refunded currency). This matches the read-back already done by `capturePayment` and `voidPayment`.

## 0.76.1

### Patch Changes

- c191a28: Fix `StripeAdapter.refundPayment` to read the refunded amount back from the Stripe refund response. `RefundResult.amount` now comes from `readSafeInteger(refund, 'amount') ?? input.amount` (mirroring `capturePayment`), so a full refund — where the caller supplies no `amount` — surfaces the amount Stripe actually refunded instead of `undefined`. Partial refunds are unaffected, since the response echoes the requested amount.

## 0.76.0

### Minor Changes

- 066af2f: Add saved-payment-method (card on file) support to the Stripe adapter. `createSetupSession` starts a hosted Checkout Session in `setup` mode so a buyer can save a card without being charged, and `getSetupResult` reads back the resulting reusable references (`cus_`/`pm_`) plus non-sensitive card display fields (brand / last4 / expiry) — never raw card data.

  Exposed as optional `PaymentBackend` methods (`createSetupSession?`/`getSetupResult?`) plus a `supportsSavedPaymentMethods` capability flag, so settlement-only backends are unaffected. Covered by unit tests for the session, the result parse, validation, and failure paths.

## 0.75.0

### Minor Changes

- 26a8743: Add the manual-capture card lifecycle to the Stripe adapter. `authorizePayment` creates a manual-capture PaymentIntent (holds funds without charging, returns `requires_capture`), `capturePayment` captures an authorized intent in full or part, and `voidPayment` cancels an uncaptured one. Refunds continue to use the existing `refundPayment`. `authorizePayment` is off-session by default (`offSession`, for charging a saved card while the buyer is absent — the primary use) and sends the `customer` when `providerCustomerId` is supplied, as Stripe requires for a customer-attached payment method.

  These are exposed as optional `PaymentBackend` methods (`authorizePayment?`/`capturePayment?`/`voidPayment?`) plus a `supportsManualCapture` capability flag, so settlement-only backends (crypto) are unaffected. Each op forwards an idempotency key and is covered by unit tests for success, failure, and validation paths.

  `parseWebhookEvent` now also maps the PaymentIntent lifecycle events **for intents this adapter created** (identified by a `quoteId` in metadata), so their webhook-driven consumers see terminal statuses: `payment_intent.succeeded` → `confirmed`, `payment_intent.canceled` / `payment_intent.payment_failed` → `failed`. PaymentIntents the adapter doesn't own — e.g. ones a Checkout Session created, which fire the same events with no `quoteId` — stay non-terminal (`processing`) and are handled via the `checkout.session.*` events, so a normal checkout doesn't emit a spurious, uncorrelatable terminal event. An auto-canceled (lapsed) hold maps to `expired` rather than `failed`. Terminal `failed`/`refunded` webhook statuses are now scoped to payment-in events (Checkout Session / PaymentIntent / Charge), so money-out events (`transfer.failed`, `payout.failed`, …) — which can carry a `quoteId` from `sendPayout` — are no longer miscorrelated as a payment failure.

## 0.74.11

## 0.74.10

## 0.74.9

## 0.74.8

## 0.74.7

## 0.74.6

## 0.74.5

## 0.74.4

## 0.74.3

## 0.74.2

## 0.74.1
