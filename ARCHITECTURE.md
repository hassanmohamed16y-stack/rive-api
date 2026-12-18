# Architecture Overview — `rive-api`

This document provides a high-level architectural overview of `rive-api`, explaining data flow, component interactions, external service integrations, core business domain logic, and security mechanisms.

---

## 🏗️ 1. High-Level Data Flow

```
+------------------------+      +------------------------+
|  RIVÉ Storefront App   |      |  RIVÉ Admin Dashboard  |
|  (Customer Web Client) |      |  (Operations / Staff)  |
+-----------+------------+      +-----------+------------+
            |                               |
            | HTTP / REST (JSON)            | HTTP / REST (JSON)
            +---------------+---------------+
                            |
                            v
+--------------------------------------------------------+
|                      rive-backend                      |
|                                                        |
|  +--------------------------------------------------+  |
|  | Middleware & Guards                              |  |
|  | - Request Logging & IP Resolution (Trust Proxy)  |  |
|  | - Helmet Security Headers                        |  |
|  | - CORS Protection & Origin Validation            |  |
|  | - Throttler Guard (Rate Limiting)                |  |
|  | - JWT Authentication & RBAC Guard                |  |
|  +------------------------+-------------------------+  |
|                           |                            |
|  +------------------------v-------------------------+  |
|  | Controllers                                      |  |
|  | (Auth, Products, Orders, Payment, Categories...)   |  |
|  +------------------------+-------------------------+  |
|                           |                            |
|  +------------------------v-------------------------+  |
|  | Domain Services                                  |  |
|  | (OrdersService, ProductsService, PaymentService) |  |
|  +------------------------+-------------------------+  |
|                           |                            |
|  +------------------------v-------------------------+  |
|  | Prisma ORM & PostgreSQL Database                 |  |
|  +--------------------------------------------------+  |
+---------------------------+----------------------------+
                            |
           +----------------+----------------+
           |                |                |
           v                v                v
    +--------------+ +--------------+ +--------------+
    | Paymob API   | | Cloudinary   | | Resend API   |
    | (Payments)   | | (Media)      | | (Email)      |
    +--------------+ +--------------+ +--------------+
```

---

## 🔌 2. External Service Integrations

### A. Paymob Payment Processing (`PaymobService`)
- **Card payments are behind a gate**: `PAYMOB_CARD_PAYMENTS_ENABLED` must be exactly `true`; the default is OFF. Cash on delivery, bank transfer (InstaPay / Vodafone Cash) and refunds do not depend on it.
- **Checkout**: `POST /api/v1/payments/create-checkout-session` creates a Paymob intention for an order.
- **Webhook (`POST /api/v1/payments/paymob-webhook`)**: Paymob calls back; the HMAC (`PAYMOB_HMAC_SECRET`) is verified and the payment is tied to its order by the order id (see `docs/PAYMOB_ORDER_ASSOCIATION.md`). Reconciliation (`POST /api/v1/payments/reconcile` and a scheduled job) repairs payments whose webhook was missed.
- **Stripe is disabled**: `POST /payments/webhook` and `/payments/stripe-webhook` still exist but always answer 400 "Stripe payment gateway is disabled" (`PaymentService`). There is no Stripe SDK dependency.

### B. Cloudinary Asset Storage (`UploadService`)
- **Image Uploads**: Handles image uploads for product variants and catalog banners.
- **Validation**: Incoming files are validated for MIME type (`image/jpeg`, `image/png`, `image/webp`) and file size limits before stream uploading to Cloudinary.

### C. Resend Transactional Email (`EmailService`)
- **Email Delivery**: Uses Resend's HTTP API (`EMAIL_PROVIDER_API_KEY`) to deliver transactional emails.
- **Use Cases**: Password reset tokens, email verification tokens, and administrative notification triggers.

---

## ⚙️ 3. Core Domain Concepts & Mechanisms

### A. Inventory Reservation System
To prevent overselling luxury items during high-demand drops:
1. **Creation**: When an order is created (`OrdersService.create`), stock for each product variant is atomically decremented (`stock = stock - quantity`) within a Prisma database transaction.
2. **30-Minute Window**: A `reservationExpiresAt` timestamp is set to `Date.now() + 30 minutes`.
3. **Expiration & Stock Restoration**:
   - If payment is completed within 30 minutes, the order transitions to `PAID` and `reservationExpiresAt` is cleared.
   - If unpaid after 30 minutes or explicitly cancelled, the order transitions to `EXPIRED` or `CANCELLED`, and variant stock is atomically incremented (`stock = stock + quantity`) back to the inventory pool within a transaction.
4. **Hybrid Cron Expiry**:
   - **Inline On-Module Init**: Expires overdue pending reservations on application startup.
   - **External Scheduled Cron**: Periodically invokes `POST /api/v1/internal/expire-reservations` (secured via `INTERNAL_CRON_SECRET`) to process expired reservations across active instances.

### B. Order Lifecycle & State Machine
Valid order status transitions are strictly enforced by `OrdersService.assertTransition`:

```
               +--------------+
               |   PENDING    |
               +------+-------+
                      |
        +-------------+-------------+
        |             |             |
        v             v             v
  +-----------+ +-----------+ +-----------+
  |   PAID    | | CANCELLED | |  EXPIRED  |
  +-----+-----+ +-----------+ +-----------+
        |
        v
  +-----------+
  |  SHIPPED  |
  +-----+-----+
        |
        v
  +-----------+
  | DELIVERED |
  +-----------+
```

### C. Order Access Security & Ownership Isolation
- **Authenticated Orders**: Linked to `userId`. Can only be accessed by the user who created it or users with the `ADMIN` role.
- **Guest Orders**: Assigned a cryptographically secure 64-character hexadecimal `guestAccessToken`. Only a SHA-256 hash of it is stored (`guestAccessTokenHash`); the token itself is returned once, when the order is created. Access to guest orders requires providing `X-Order-Access-Token` (its hash is compared with the stored hash, timing-safe) or the `X-Guest-Session` header of a guest browser session that holds the order.
- **Enumeration Prevention**: Requesting an unowned or non-existent order returns identical `404 Not Found` error messages to prevent order existence enumeration attacks.

---

## 🔒 4. Security & Hardening Model

1. **Authentication & Authorization**:
   - Passwords hashed using `bcrypt` (salt rounds = 10).
   - JWT tokens signed with `JWT_SECRET` (minimum 32 characters in production).
   - Role-Based Access Control (`@Roles('ADMIN')`) enforced by `RolesGuard`.
2. **Network Security & Rate Limiting**:
   - `Helmet` sets secure HTTP headers (Content Security Policy, HSTS, frameguard).
   - `ThrottlerGuard` protects sensitive endpoints (e.g., login, password reset, checkout) against brute-force attacks.
   - `TRUST_PROXY_HOPS` configures Express trust proxy settings so client IP address extraction is accurate behind Nginx/ALB/Cloudflare proxies.
