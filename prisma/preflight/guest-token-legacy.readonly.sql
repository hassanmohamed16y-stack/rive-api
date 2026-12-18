-- RIV-REV-065: READ-ONLY impact analysis of legacy guest access tokens (no expiry date). Changes nothing.
-- Run on a copy or a read-only session; see docs/GUEST_TOKEN_LEGACY_DECISION.md.

-- 1. How many guest orders carry a token that never expires?
SELECT count(*) AS legacy_never_expire
  FROM "Order"
 WHERE "userId" IS NULL AND "guestAccessTokenHash" IS NOT NULL AND "guestAccessTokenExpiresAt" IS NULL;

-- 2. Age distribution (how many would expire at once under each option)
SELECT CASE
         WHEN "createdAt" > now() - interval '30 days'  THEN 'a) <30d'
         WHEN "createdAt" > now() - interval '90 days'  THEN 'b) 30-90d'
         WHEN "createdAt" > now() - interval '180 days' THEN 'c) 90-180d'
         WHEN "createdAt" > now() - interval '365 days' THEN 'd) 180-365d'
         ELSE 'e) >365d' END AS age_bucket,
       count(*) AS orders,
       count(*) FILTER (WHERE "status" IN ('PENDING','CONFIRMED','PAID','PROCESSING','SHIPPED')) AS still_open
  FROM "Order"
 WHERE "userId" IS NULL AND "guestAccessTokenHash" IS NOT NULL AND "guestAccessTokenExpiresAt" IS NULL
 GROUP BY 1 ORDER BY 1;

-- 3. Open orders whose customer may still need the token (retry payment / upload transfer proof / cancel)
SELECT count(*) AS open_orders_needing_token
  FROM "Order"
 WHERE "userId" IS NULL AND "guestAccessTokenHash" IS NOT NULL AND "guestAccessTokenExpiresAt" IS NULL
   AND "status" IN ('PENDING','CONFIRMED','PAID','PROCESSING','SHIPPED');
