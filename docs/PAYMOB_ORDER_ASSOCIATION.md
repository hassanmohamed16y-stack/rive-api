# Paymob: how a payment is tied to its order (C-01, Phase 5B)

## The rule

A Paymob webhook is matched to an order **only** by the signed `obj.order.id`:

1. When a checkout session is created, the backend reads the exact `intention_order_id` field of
   Paymob's Create Intention response and stores it in `Order.paymobOrderId`, in the same single
   `UPDATE` that stores the session (`paymentSessionId`) and the intention id (`paymobIntentionId`).
   If the field is missing, null, empty or not a plain identifier, **nothing is stored and no
   payment link is returned**. The generic `id` is never used in its place.
2. When a webhook arrives, the HMAC is verified first. The order is then looked up with
   `paymobOrderId = obj.order.id` (the value that is inside the signature).
3. `special_reference`, `order.merchant_order_id` and `merchant_order_id` are **not signed** by
   Paymob. They are only a cross-check: if one disagrees with the order found, the delivery is
   rejected and audited (`payment.paymob_webhook_rejected`, reason `unsigned_reference_mismatch`).
   They never choose an order.
4. Amount, currency, integration id, card order, session, transaction status and replay protection
   (`ProcessedPaymobEvent`, unique per transaction id) are checked as before.

A signed delivery that no order is tied to changes nothing, does not use up its transaction id, and
is recorded once per day for a person (`payment.paymob_callback_unassociated`).

## The gate: `PAYMOB_CARD_PAYMENTS_ENABLED`

Card checkout and card payment confirmation are **off** unless the variable is exactly `true`.

| State | Checkout (`create-checkout-session`, card orders) | Webhook (after the signature is verified) |
|---|---|---|
| off (default) | 503 `PAYMOB_CARD_PAYMENTS_DISABLED`, Paymob is not called | 503 `PAYMOB_CARD_PAYMENTS_DISABLED`, nothing read or written; Paymob delivers it again later |
| `true` | works | works |

COD, InstaPay, Vodafone Cash and refunds do not depend on it. The store shows "payment failed" for a
card order while the gate is off (the order stays PENDING and expires), so **do not deploy this with
the gate off to a store that still offers card payment without deciding what customers should see**.

Also removed: the built-in default integration id and the placeholder public key. A missing
`PAYMOB_INTEGRATION_ID_CARD` or public key is now a 503 configuration error.

## When card payment is offered and accepted

Card payment is **available** only when both switches are on:

1. the business switch `SiteSettings.cardPaymentEnabled` (dashboard → payment methods), and
2. the server gate `PAYMOB_CARD_PAYMENTS_ENABLED` (exactly `true`).

- `GET /api/v1/settings/site/public` returns `cardPaymentAvailable: boolean` (the two switches
  combined, computed in `src/payment/card-payments-gate.ts`). It is only a boolean: no gate value,
  key or payment configuration is exposed. The storefront shows the card option only when both
  `cardPaymentEnabled` and `cardPaymentAvailable` are `true`; a missing field means "not offered".
- `POST /api/v1/orders` refuses a card order (`paymentMethod: "ONLINE"`, also the default when the
  field is missing) with **400** `{ "code": "CARD_PAYMENT_UNAVAILABLE" }` while card payment is not
  available. The gate is checked before the transaction; the business switch at the top of the
  transaction, before anything is written. No order, stock reservation or coupon use is created,
  and the order is never turned into another payment method. A repeated idempotency key still
  returns the order that already exists.
- COD, InstaPay and Vodafone Cash do not depend on either switch.
- An order created while card payment was available keeps the behaviour in the table above if the
  gate is closed afterwards.

## Before turning the gate on (not done yet)

The sandbox must show, for several separate intentions, that `intention_order_id` (Create Intention
response) is exactly the value Paymob sends as `obj.order.id` in the webhook. Until then the secure
path is verified only against mocked fixtures. See the Phase 5A.1 report, items E1, E7, E8, E9.

## Legacy orders (created before this change)

Orders whose `paymobOrderId` is NULL are never paid or cancelled automatically from a webhook, and a
session created before this change is not handed out again (`PAYMOB_SESSION_NOT_ASSOCIATED`).

If a customer pays through such a session anyway:

1. The webhook is recorded as `payment.paymob_callback_unassociated` (entity `PaymobTransaction`,
   entity id = the Paymob transaction id). If its unsigned reference names a legacy card order and
   the signed amount, currency and integration fit that order, the order also gets a
   `payment.paymob_callback_needs_manual_review` entry.
2. A person checks the transaction in the Paymob dashboard (status, amount, the order reference).
3. If the payment is genuine, settle it from the admin order page with **Settle card payment**
   (`POST /api/v1/admin/orders/:id/settle-card-payment`, permission `orders.refund`). The backend asks
   Paymob itself and settles only a successful payment of exactly this order (same Paymob order id,
   reference, amount, currency, integration). A PENDING order becomes paid; an order that is already
   EXPIRED or CANCELLED stays closed but is recorded as paid with its transaction id (audit
   `payment.manual_settlement`; P3-NEW-8), so it can then be refunded whole with the normal Refund
   action (its stock is not put back a second time) or recreated by hand. A card order cannot
   be set to PAID through the status change (`ONLINE_PAYMENT_REQUIRES_PROVIDER_CONFIRMATION`).
4. A transaction id is never attached to a legacy order automatically.

## Known follow-ups (separate phases)

- PAY-N1: the `notification_url` sent to Paymob is built from `FRONTEND_URL` (the store's address),
  and the store has no route for it.
- PAY-N2 (done in batch 3.2, P2b-S1-002): reconciliation now asks Paymob for the transaction of an
  order that has a Paymob order id but no transaction id and repairs it through the normal verified
  path. An order with an intention but no stored Paymob order id still cannot be repaired automatically.
