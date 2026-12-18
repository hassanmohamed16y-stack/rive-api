# Owner notifications on Telegram

Works without n8n. The backend sends straight to the owner's Telegram:

| When | Message |
|---|---|
| New order (website or manual) | 🛍️ number, total, payment, customer, city, phone, items, coupon, campaign |
| Payment succeeded / failed / refunded | 💳 / ⚠️ / ↩️ |
| Order cancelled or expired | ❌ who cancelled, was it paid |
| A size/color sells out | 📦 SKU |
| Admin login, failed login, lockout | 🔐 / 🚨 with IP |
| Every night (GitHub Actions, 20:30 UTC) | 📊 orders, revenue, online vs cash, cancelled, top product, sold-out count, vs yesterday |

The bot also answers the owner only: `مبيعات النهارده` (today so far), `حاله` (status). Anyone else gets no
reply and the owner is warned.

## Switch on
1. Vercel → rive-backend → Settings → Environment Variables (Production):
   - `TELEGRAM_BOT_TOKEN` = token from @BotFather
   - `TELEGRAM_OWNER_CHAT_ID` = owner's numeric chat id
2. Redeploy.
3. Deploy the new version (`deploy/update.sh`); pending migrations are applied when the API container starts (adds the `TelegramDelivery` table).

The 5-minute `expire-reservations` workflow also calls `/api/v1/internal/agent-events/dispatch`, which retries any
missed messages and points the bot's webhook at this backend (`/api/v1/telegram/webhook`, secret-token verified).

## How it works
Events are read from `AgentOutbox` (already written in the same transaction as each order/payment). Each event is
claimed in `TelegramDelivery` (unique per event), sent once, retried with backoff up to 5 times, and only events from the
last 2 hours are announced. Nothing here can fail an order: every call is time-capped and errors are logged only.
