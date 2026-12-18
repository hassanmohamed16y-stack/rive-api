# متغيرات البيئة (ENV_VARIABLES)

> **ملف مولَّد** من `scripts/env-registry.json` بالأمر `npm run docs:env` — لا تعدّله يدويًا. الحارس `npm run check:env` (يعمل في CI) يفشل إن اختلف هذا الملف أو `.env.example` أو compose أو الكود عن السجل.
> القيم في عمود «مثال» أمثلة غير سرية فقط؛ لا تضع أسرارًا حقيقية في أي ملف أو commit.

عدد المتغيرات: 127. «سر؟ نعم» = لا تظهره في لوج أو محادثة أو commit.

## مطلوبة (16)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `ADMIN_FRONTEND_URL` | backend | Allowed admin dashboard origin (CORS). | `https://admin.example.com` | لا | نعم |
| `ADMIN_INITIAL_PASSWORD` | backend | Password of the admin account created by seeding. | `<strong password>` | نعم | نعم |
| `CLOUDINARY_API_KEY` | backend | Cloudinary API key. | `<key>` | نعم | نعم |
| `CLOUDINARY_API_SECRET` | backend | Cloudinary API secret. | `<secret>` | نعم | نعم |
| `CLOUDINARY_CLOUD_NAME` | backend | Cloudinary cloud name for image uploads. | `<cloud name>` | لا | نعم |
| `DATABASE_URL` | backend | PostgreSQL connection string used by Prisma (pooled URL in production). | `postgresql://user:password@host:5432/db?schema=public` | نعم | نعم |
| `EMAIL_FROM_ADDRESS` | backend | Verified sender address. | `no-reply@example.com` | لا | نعم |
| `EMAIL_PROVIDER_API_KEY` | backend | Email provider (Resend) API key for password reset and transactional email. | `re_<key>` | نعم | نعم |
| `FRONTEND_URL` | backend | Allowed storefront origin(s), comma separated (CORS). | `https://example.com` | لا | نعم |
| `INTERNAL_CRON_SECRET` | backend | Shared secret that authenticates /api/v1/internal/* cron calls. | `<openssl rand -hex 32>` | نعم | نعم |
| `JWT_EXPIRATION` | backend | Access-token lifetime; capped at 1h in code. | `15m` | لا | نعم |
| `JWT_SECRET` | backend | Signs access tokens (min 32 chars). | `<openssl rand -base64 32>` | نعم | نعم |
| `PAYMOB_API_KEY` | backend | Paymob API secret key. | `<from Paymob dashboard>` | نعم | — |
| `PAYMOB_HMAC_SECRET` | backend | Verifies Paymob webhook signatures. | `<from Paymob dashboard>` | نعم | — |
| `PAYMOB_INTEGRATION_ID_CARD` | backend | Paymob card integration id (no built-in default). | `<integration id>` | لا | — |
| `SEED_ADMIN_EMAIL` | backend | Email of the first admin account created by seeding. No default: the owner chooses it (setup.sh asks). | `owner@example.test` | لا | نعم |

## مطلوبة عند استخدام الميزة (3)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `EMAIL_PROVIDER_API_URL` | backend | Email provider HTTP endpoint used by the customer email-send path (503 when unset). | `https://api.resend.com/emails` | لا | — |
| `PUBLIC_API_URL` | backend | Public origin of this API (Paymob webhooks). Required before enabling cards. | `https://api.example.com` | لا | نعم |
| `TWO_FACTOR_ENCRYPTION_KEY` | backend | AES-256-GCM key for TOTP secrets at rest (32 bytes, base64 or hex). Also protects generated Web Push keys. | `<openssl rand -hex 32>` | نعم | نعم |

## اختيارية (68)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `ADMIN_ALERT_EMAIL` | backend | Recipient of operational alert emails; alerts are skipped when empty. | `owner@example.com` | لا | — |
| `ADMIN_EMAIL` | scripts | Admin account targeted by scripts/disable-2fa.ts and scripts/reset-admin-password.ts (falls back to SEED_ADMIN_EMAIL; there is no built-in address). | `admin@example.com` | لا | — |
| `ADMIN_THROTTLE_LIMIT` | backend | Per-minute limit for admin routes (default 120). | `120` | لا | — |
| `AGENT_BASE_URL` | backend | n8n base URL; events go to {AGENT_BASE_URL}/webhook/rive-events. | `https://n8n.example.com` | لا | نعم |
| `AGENT_EVENTS_ENABLED` | backend | true sends backend events to n8n (needs AGENT_BASE_URL and RIVE_AGENT_WEBHOOK_SECRET). | `false` | لا | نعم |
| `AGENT_EVENTS_TEST` | backend | true flags every event as a test so reports ignore it. | `false` | لا | نعم |
| `AGENT_SERVICE_TOKEN` | backend | Legacy all-scope token for /api/v1/agent/*. Ignored when AGENT_SERVICE_TOKENS is set. | `<openssl rand -hex 32>` | نعم | نعم |
| `AGENT_SERVICE_TOKENS` | backend | Preferred scoped agent tokens: id\|scope+scope\|token,id2\|scope\|token2. Set it only together with switching n8n to the new token. | — | نعم | نعم |
| `AUTH_COOKIE_SAMESITE` | backend | strict (default) or none, for dashboard cookie sessions when admin and API do not share a registrable domain. | `strict` | لا | — |
| `AUTH_COOKIE_SECURE` | backend | true forces the Secure cookie flag locally (HTTPS tests). Always on outside development/test. | — | لا | — |
| `CUSTOMER_REGISTRATION_ENABLED` | backend | Customer account sign-up (POST /auth/register). Closed unless this is exactly "true": the shop launches as guest-only. Existing accounts can still log in. | `false` | لا | — |
| `DIRECT_DATABASE_URL` | backend | Direct (non-pooled) connection used by the Prisma CLI (migrate, read in prisma.config.ts). | `postgresql://user:password@host:5432/db?schema=public` | نعم | نعم |
| `DATABASE_POOL_MAX` | backend | Max database connections per process (Prisma 7 pg driver). Default: connection_limit from DATABASE_URL, else 10. | `10` | لا | — |
| `DATABASE_CONNECT_TIMEOUT_MS` | backend | Give up opening a database connection after this many ms. Default 5000. | `5000` | لا | — |
| `DATABASE_IDLE_TIMEOUT_MS` | backend | Close a database connection unused for this many ms. Default 30000. | `30000` | لا | — |
| `FRAUD_BLOCKED_PHONES` | backend | Comma-separated phone numbers that always score 100 in flag mode (digits compared). Empty by default. | — | لا | — |
| `FRAUD_HIGH_COD_EGP` | backend | Cash-on-delivery total (EGP) from a phone with no delivered order that counts as a risk signal (default 5000). | `5000` | لا | — |
| `FRAUD_MIN_SCORE` | backend | Score at which an order is flagged in flag mode (default 50). | `50` | لا | — |
| `FRAUD_RULES_MODE` | backend | Anti-fraud rules: off (default) does nothing; flag adds an internal note to suspicious new orders. Never blocks an order. | `off` | لا | — |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | backend | Google service-account JSON for the Sheets sync. | — | نعم | — |
| `GOOGLE_SHEET_ID` | backend | Spreadsheet id for the Sheets sync. | — | لا | — |
| `GUEST_COD_RESERVATION_MINUTES` | backend | Minutes a guest (no account) cash-on-delivery order holds its stock, coupon use and confirmation messages before the expiry job releases it unless staff confirmed it (default 60; a whole number 1-10080, anything else falls back to 60). | `60` | لا | — |
| `META_APP_SECRET` | backend | Verifies Meta/WhatsApp webhook signatures (X-Hub-Signature-256). | — | نعم | — |
| `META_CAPI_ACCESS_TOKEN` | backend | Meta Conversions API access token (set only in the host's secret store). | — | نعم | — |
| `META_CAPI_BASE_URL` | backend | Meta Graph API base URL; leave unset in production (only tests point it at a local mock). | — | لا | — |
| `META_CAPI_ENABLED` | backend | Meta Conversions API (server-side Purchase). Off unless exactly true; also needs the pixel id and token. | `false` | لا | — |
| `META_CAPI_TEST_EVENT_CODE` | backend | Meta Test Events code; while set, events show only in Events Manager Test Events. Empty in production. | — | لا | — |
| `META_PAGE_ACCESS_TOKEN` | backend | Replies to Meta Messenger/Instagram conversations. | — | نعم | — |
| `META_PIXEL_ID` | backend | Meta pixel (dataset) id that receives the server-side Purchase events. | — | لا | — |
| `META_VERIFY_TOKEN` | backend | Meta webhook verify token (no built-in default). | — | نعم | — |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE` | deploy | Set in docker-compose.yml on the n8n service only. false today because the workflows read secrets with $env; becomes true after they use n8n credentials (docs/DEPLOY_STAGING.md section 6). _(غير مستخدم: consumed by the n8n container, not by this repository's code)_ | `false` | لا | — |
| `NEON_API_KEY` | backend | Lets /health report Neon backup status. | — | نعم | — |
| `NEON_PROJECT_ID` | backend | Neon project id for the backup health check. | — | لا | — |
| `NODE_ENV` | backend | Environment mode. Anything other than development/test is treated as a real deployment and enforces the required variables. | `production` | لا | نعم |
| `PAYMOB_CARD_PAYMENTS_ENABLED` | backend | Card gate. Exactly the text true turns card checkout and confirmation on; any other value keeps them OFF. Must stay false until the sandbox check in PAYMOB_ORDER_ASSOCIATION.md passes. | `false` | لا | — |
| `PAYMOB_PARTIAL_REFUND_RECONCILE` | backend | NEW-5. Exactly the text true makes the payment reconciliation compare the refunded amount Paymob reports with the confirmed refunds recorded here (so a partial refund known to both sides is no longer a mismatch). Differences are only reported, never recorded automatically. UNCONFIRMED against the real provider: keep false until the Paymob sandbox check in docs/DAY_ONE_SERVER_CHECKLIST.md section 10 passes. | `false` | لا | — |
| `RETURN_AUTO_CLOSE_ON_REFUND` | backend | NEW-6. Exactly the text true closes an APPROVED return by itself when the refund made for it is CONFIRMED (also when a person resolves an unclear refund as refunded). Stock is not touched again. UNCONFIRMED against the real provider: keep false until the Paymob sandbox check in docs/DAY_ONE_SERVER_CHECKLIST.md section 10 passes. | `false` | لا | — |
| `PAYMOB_PUBLIC_KEY` | backend | Paymob public key for the checkout; derived from the API key when empty. | — | لا | — |
| `PAYMOB_WEBHOOK_THROTTLE_LIMIT` | backend | Per-minute, per-IP limit of the Paymob callback route (default 120; a positive whole number, anything else falls back to 120). | `120` | لا | — |
| `PORT` | backend | HTTP port (default 3000). | `3000` | لا | نعم |
| `PUBLIC_READ_THROTTLE_LIMIT` | backend | Per-minute limit for public read routes (default 120). | `120` | لا | — |
| `RIVE_AGENT_WEBHOOK_SECRET` | backend | HMAC secret shared with the n8n receiver (min 32 chars). | `<openssl rand -hex 32>` | نعم | نعم |
| `RIVE_LOCAL_BUILD_CA` | scripts | Local stack only, behind a TLS-inspecting proxy: CA bundle file the image builds should trust. _(غير مستخدم: read only by deploy/local-stack.sh and deploy/local-browser-check.mjs (local test tooling, not scanned))_ | `/path/to/ca-bundle.crt` | لا | — |
| `RIVE_LOCAL_BUILD_PROXY` | scripts | Local stack only: proxy URL the image builds should use. _(غير مستخدم: read only by deploy/local-stack.sh and deploy/local-browser-check.mjs (local test tooling, not scanned))_ | `http://127.0.0.1:3128` | لا | — |
| `RIVE_LOCAL_DOMAIN` | scripts | Domain of the local full-stack test (deploy/local-stack.sh). Needs a registrable name such as rive.test. _(غير مستخدم: read only by deploy/local-stack.sh and deploy/local-browser-check.mjs (local test tooling, not scanned))_ | `rive.test` | لا | — |
| `SEED_FORCE` | scripts | Lets the seed (prisma/seed-logic.ts) reseed a non-empty database. | — | لا | — |
| `SENTRY_DSN` | backend | Sentry error reporting; off when empty. | `https://<key>@o0.ingest.sentry.io/0` | نعم | — |
| `SITE_DOMAIN` | n8n | Domain checked by the P4-07 site-health workflow; falls back to N8N_HOST without the n8n. prefix. | `example.com` | لا | — |
| `STORE_BUILD_USE_STUB_API` | deploy | Set to 1 only for the FIRST build of a server (no API exists yet to prerender the store from); setup.sh does this. Normal updates leave it unset. | `1` | لا | — |
| `STORE_REVALIDATE_SECRET` | backend | Must equal the store's REVALIDATE_SECRET. | — | نعم | — |
| `STORE_REVALIDATE_URL` | backend | Storefront revalidation endpoint called after admin edits; both URL and secret empty = pages refresh on their timer. | `http://store:3000/api/revalidate` | لا | — |
| `TELEGRAM_BOT_TOKEN` | backend | Owner notifications bot token; set together with TELEGRAM_OWNER_CHAT_ID. | — | نعم | نعم |
| `TELEGRAM_OWNER_CHAT_ID` | backend | Owner's numeric Telegram chat id. | — | لا | نعم |
| `TELEGRAM_WEBHOOK_BASE_URL` | backend | Public base URL the Telegram webhook is registered to (when the backend is called through an internal host). | `https://api.example.com` | لا | نعم |
| `THROTTLE_SKIP_INTERNAL` | backend | true exempts loopback/internal callers (the store rendering server-side) from rate limits. | `true` | لا | نعم |
| `TRUST_PROXY_HOPS` | backend | How many reverse proxies stand in front of the API; the rate limiter uses the address this gives. 1 = Caddy (default), 2 = Cloudflare + Caddy, 0 = none. Must be a whole number 0-10 or the app refuses to start; the API port must be reachable only through the proxy. | `1` | لا | نعم |
| `TURNSTILE_PROTECT_LOGIN` | backend | true also protects staff sign-in (needs the dashboard widget). | — | لا | — |
| `TURNSTILE_SECRET` | backend | Cloudflare Turnstile secret; bot check is off while empty. setup.sh / setup-lite.sh ask for it (optional); the store needs the matching site key. | — | نعم | — |
| `WEB_PUSH_PRIVATE_KEY` | backend | VAPID private key (bring-your-own only). | — | نعم | — |
| `WEB_PUSH_PUBLIC_KEY` | backend | VAPID public key; leave empty to let the backend generate and store a pair. | — | لا | — |
| `WEB_PUSH_SUBJECT` | backend | mailto: or https URL identifying the push sender (default FRONTEND_URL). | `mailto:owner@example.com` | لا | — |
| `WHATSAPP_ACCESS_TOKEN` | backend | WhatsApp Cloud API token. WHATSAPP_TOKEN is the older alias. | — | نعم | — |
| `WHATSAPP_PHONE_NUMBER_ID` | backend | WhatsApp Cloud API phone number id. | — | لا | — |
| `WHATSAPP_TEMPLATE_LANGUAGE` | backend | Template language code (default ar). | `ar` | لا | — |
| `WHATSAPP_TEMPLATE_ORDER_CREATED` | backend | Approved template name for order-created messages (outbox is not activated). | — | لا | — |
| `WHATSAPP_TEMPLATE_PAYMENT_VERIFIED` | backend | Approved template name for payment-verified messages. | — | لا | — |
| `WHATSAPP_TOKEN` | backend | Legacy alias of WHATSAPP_ACCESS_TOKEN (still read as a fallback). | — | نعم | — |
| `WHATSAPP_VERIFY_TOKEN` | backend | WhatsApp webhook verify token (no built-in default). | — | نعم | — |

## للنشر (Docker/n8n/النسخ الاحتياطي) (28)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `ACME_EMAIL` | deploy | Email for TLS certificates (Caddy). | `owner@example.com` | لا | — |
| `AGENT_N8N_TOKEN` | deploy | The scoped agent token handed to n8n as AGENT_SERVICE_TOKEN; must equal the token inside AGENT_SERVICE_TOKENS for id "n8n". | `<openssl rand -hex 32>` | نعم | نعم |
| `ALLOWED_TEST_RECIPIENTS` | deploy | n8n allow-list of test recipients while SEND_MODE is restricted. | — | لا | — |
| `ALLOW_TEST_MODE` | deploy | n8n: 'true' lets the workflows run in their demo/test mode (test owner id, test thresholds, payload clock). Empty or false = production behaviour: demo runs answer REJECTED_NOT_CONFIGURED. Set it only on a throwaway n8n. | — | لا | — |
| `ANTHROPIC_API_KEY` | deploy | n8n workflows' Anthropic API key. | — | نعم | — |
| `ANTHROPIC_MODEL` | deploy | n8n workflows' model id. | — | لا | — |
| `BACKUP_PASSPHRASE` | deploy | Encrypts backups made by the cron container (deploy/docker-compose.yml). | — | نعم | — |
| `BACKUP_RCLONE_REMOTE` | deploy | rclone remote the encrypted backups are copied to. | — | لا | — |
| `BOSTA_API_KEY` | deploy | Bosta shipping API key used by n8n workflows. | — | نعم | — |
| `BOSTA_AUTO_CREATE` | deploy | n8n: create Bosta shipments automatically when true. | — | لا | — |
| `BOSTA_WEBHOOK_SECRET` | deploy | Verifies Bosta webhooks in n8n. | — | نعم | — |
| `DOMAIN` | deploy | Root domain; compose builds api./admin./n8n. hosts from it. | `example.com` | لا | نعم |
| `GUEST_SESSION_SECRET` | deploy | Signs the store's guest session cookie (HMAC). At least 32 random characters, server side only (never NEXT_PUBLIC_). Required in production: the store answers 503 on every guest route without it (setup.sh and update.sh generate it). Once set, only signed ids are accepted. Generate: openssl rand -hex 32. | — | نعم | نعم |
| `N8N_DB_PASSWORD` | deploy | Password of the limited Postgres role "n8n" that owns only the n8n database (full stack). Created by deploy/postgres-init/01-n8n.sh; existing servers: deploy/n8n-db-role.sh. | `<openssl rand -hex 24>` | نعم | نعم |
| `N8N_ENCRYPTION_KEY` | deploy | n8n credentials encryption key. | `<generated by deploy/setup.sh>` | نعم | — |
| `N8N_UI_ALLOWED_IPS` | deploy | Space separated IPs/CIDRs allowed to open the n8n editor on n8n.<domain>; empty = nobody (webhooks stay reachable). | `203.0.113.7` | لا | نعم |
| `N8N_VERSION` | deploy | Exact tested n8n image tag (never latest); compose refuses to start when empty. See N8N_HARDENING.md. | `<tag>` | لا | نعم |
| `NEXT_PUBLIC_SEND_UTM` | deploy | Build argument for the store image (UTM forwarding, default true). | `true` | لا | — |
| `CSP_NONCE` | deploy | Build argument for the store image (script policy). Empty (default) = unchanged. report = a nonce-based policy is sent as Report-Only next to the current one; true = the nonce-based policy is enforced. Both non-empty values render every store page per request. Read at build time: change it, then rebuild the store image. Rollback: empty it and rebuild. | — | لا | — |
| `NODE_OPTIONS` | deploy | Node runtime flags set in deploy/docker-compose.lite.yml (memory cap for the small VPS). | `--max-old-space-size=512` | لا | — |
| `POSTGRES_DB` | backend | Postgres container database name (root docker-compose.yml). | `rive_backend` | لا | — |
| `POSTGRES_PASSWORD` | backend | Postgres container password; also builds DATABASE_URL in deploy/docker-compose.yml. | `<generated by deploy/setup.sh>` | نعم | نعم |
| `POSTGRES_USER` | backend | Postgres container user (root docker-compose.yml). | `postgres` | لا | — |
| `SEND_MODE` | deploy | n8n send gate (P1-13); empty = sending is forbidden. | — | لا | — |
| `GUEST_TRUST_PROXY_HOPS` | deploy | Store gateway only: how many reverse proxies stand in front of the store, used to find the visitor address for the guest rate limits. 1 = Caddy (default), 2 = Cloudflare + Caddy. Keep it equal to TRUST_PROXY_HOPS. | `1` | لا | نعم |
| `VISIT_COUNTER_ENABLED` | deploy | Store only: turns the anonymous visit counter on (true) or off (false, default). It counts only visitors who pressed agree in the consent banner and shows the banner (with its own wording) even when there is no Meta Pixel. Keep false until the privacy text (docs/PRIVACY_AND_RETENTION.md section 7) has been read by the owner's lawyer. | `false` | لا | نعم |
| `BOSTA_API_BASE` | deploy | Bosta API base URL written into the n8n gateway workflow at import (default https://app.bosta.co/api/v2); only changed to point at a mock. | — | لا | — |
| `ANTHROPIC_API_URL` | deploy | Anthropic messages URL written into the n8n P3-01 workflow at import (default https://api.anthropic.com/v1/messages); only changed to point at a mock. | — | لا | — |

## تضعها المنصة (9)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `HEROKU` | platform | Set by the hosting platform; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `N8N_HOST` | n8n | Set by deploy compose for n8n; read by workflows via $env. | `n8n.example.com` | لا | — |
| `RAILWAY_ENVIRONMENT` | platform | Set by Railway; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `RAILWAY_PROJECT_ID` | platform | Set by Railway; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `RAILWAY_SERVICE_ID` | platform | Set by Railway; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `RAILWAY_STATIC_URL` | platform | Set by Railway; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `RENDER` | platform | Set by the hosting platform; marks a cloud deployment (treated as non-local). Never set by hand. | — | لا | — |
| `RIVE_API_URL` | n8n | Set by deploy compose for n8n: internal backend URL used by workflows. | `http://backend:3000` | لا | — |
| `VERCEL` | platform | Set by Vercel; src/main.ts skips app.listen() on it. Never set by hand. | — | لا | — |

## للاختبار فقط (1)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `RUN_DATABASE_INTEGRATION_TESTS` | backend | true runs the database integration test suites (needs an isolated local database). _(غير مستخدم: read only by spec files)_ | `false` | لا | — |

## قديمة / غير مستخدمة (2)

| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |
|---|---|---|---|---|---|
| `GOOGLE_SERVICE_ACCOUNT` | backend | Older alias of GOOGLE_SERVICE_ACCOUNT_JSON (still read as a fallback). | — | نعم | — |
| `PAYMOB_IFRAME_ID` | backend | Asked by deploy/setup*.sh and kept in .env.example, but no code reads it. _(غير مستخدم: asked by setup scripts only; no code reads it (cleanup candidate))_ | — | لا | — |

## ملاحظات
- `deploy/.env` تولّده `deploy/setup.sh` / `setup-lite.sh` وتمرره compose للباك إند عبر `env_file`، لذلك أي متغير فيه يصل الحاوية حتى لو لم يُذكر في compose.
- Prisma يقرأ `DATABASE_URL` و`DIRECT_DATABASE_URL` من `prisma/schema.prisma`.
- الإنتاج لا يبدأ إن غاب أحد المتغيرات «المطلوبة» (انظر `src/config/environment.validation.ts`).
