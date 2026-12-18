# RIV-REV-065 / P2-B-004 — legacy guest access tokens (CLOSED)

**Status: closed (P3 batch 3.3).** The owner confirmed that there is no production database and no old orders (the Neon database was deleted for good), so there is no legacy data to protect, no backfill to run and no preflight numbers to collect.

## Decision and what the code does now
* `isOrderOwnedByActor` treats a guest token **without an expiry date** (NULL or absent) as **expired**. Only a token whose `guestAccessTokenExpiresAt` is in the future matches.
* Every new guest token is issued with an expiry: `guestTokenExpiryFrom()` = placed + 90 days (`GUEST_TOKEN_TTL_DAYS`), set in `OrdersService.create` for every guest order.
* The guest-session list (`GuestSessionsService.list`) also skips an order whose token has no expiry.
* Tests: `order-ownership.expiry.spec.ts` (E-03), `guest-sessions.p3-3.spec.ts`, DB `X-01` (new order gets ~90 days) and `X-03` (NULL expiry refused).

## Historical analysis (kept for the record)
The earlier options (leave as is / backfill with a floor / two-step / re-issue) and `prisma/preflight/guest-token-legacy.readonly.sql` applied only if old orders existed. They are not needed. If a database with pre-`20261118000000_guest_token_expiry` orders is ever restored, those orders' tokens will be refused and customers fall back to "track by phone" (`POST /orders/track`).

## What the code guarantees
* An expired or undated token is refused everywhere with the same answer as a wrong token.
* The token is stored only as a SHA-256 hash (`guestAccessTokenHash`, migration `20261223000000_guest_token_hash`); the plain value is returned once at creation. The hash is never returned in admin responses (RIV-REV-075) and never logged (RIV-REV-063).
