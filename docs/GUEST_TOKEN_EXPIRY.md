# Guest access token expiry (campaign 2)

* New guest orders: `Order.guestAccessTokenExpiresAt = placed at + 90 days` (`GUEST_TOKEN_TTL_DAYS`). After that instant the token is refused everywhere the ownership
  check is used (view, cancel, retry payment, transfer proof) with the same answer as a wrong token (404/403 per route). `POST /orders/track` (order number + phone) is unaffected, so a customer can always look an order up again.
* Existing orders: `guestAccessTokenExpiresAt` is NULL = **never expires**, exactly as before. Nobody loses access when this is deployed.
* The column is added by `20261118000000_guest_token_expiry` (additive, nullable). Rollback: `prisma/rollback/20261118000000_guest_token_expiry.down.sql`.

## Optional, deliberate backfill (NOT part of the migration, NOT run; needs the owner's approval)
Give old tokens a date so they too expire, without cutting anyone off suddenly: expire them 90 days after the order, but never earlier than 30 days after the deploy.

```sql
-- review first (read only)
SELECT count(*) FROM "Order" WHERE "userId" IS NULL AND "guestAccessTokenHash" IS NOT NULL AND "guestAccessTokenExpiresAt" IS NULL;
-- the change (run in one transaction, after a backup)
UPDATE "Order"
   SET "guestAccessTokenExpiresAt" = GREATEST("createdAt" + interval '90 days', now() + interval '30 days')
 WHERE "userId" IS NULL AND "guestAccessTokenHash" IS NOT NULL AND "guestAccessTokenExpiresAt" IS NULL;
```

## Storefront
The cookie keeps entries for 30 days from the last order placed in that browser; an entry whose token expired simply gets the backend's refusal and the customer can use "track by phone". There is no "refresh token" call: a sliding renewal would defeat the point.
