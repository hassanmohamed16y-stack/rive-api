# Meta Conversions API (server-side Purchase)

Off by default. The store sends a separate **ads consent** box value (`adsConsent`, unchecked by default) with the order; the backend stores it on the order.
No consent, no event.

## What is sent
- One `Purchase` per order, only when the order is **paid** (card paid, transfer confirmed, or cash on delivery collected) and not cancelled / refunded / expired.
- `event_id` is `purchase-<orderNumber>`: the browser pixel must use the same id so Meta counts the sale once.
- E-mail (lower-case) and phone (digits, `20…`) are SHA-256 hashed on the server; value and currency (EGP) are sent. Nothing else about the customer.
- Never twice for the same order (`Order.metaPurchaseSentAt`). A refund or cancel after the event was sent sends nothing.

## Turn it on (owner)
1. Events Manager: copy the **Pixel (dataset) id** and create a **Conversions API access token**.
2. In the backend host's variables set `META_PIXEL_ID`, `META_CAPI_ACCESS_TOKEN` (secret) and `META_CAPI_ENABLED=true`. To try first, also set `META_CAPI_TEST_EVENT_CODE` (from Test Events) and check the event shows there; remove it afterwards.
3. Redeploy the backend.
4. Schedule `POST /api/v1/internal/meta-capi-sweep` with the header `x-internal-cron-secret` every 1–2 minutes (same scheduler and secret as the reservation expiry).

Failures are logged as a WARN without customer data and retried by the next sweep; they never touch the order or the payment. Orders older than 7 days are not sent (Meta rejects them).
Migration `20261216000000_order_meta_capi` adds three columns; its rollback is in `prisma/rollback`.
