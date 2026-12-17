# RIVÉ Backend Service (`rive-api`)

The RESTful API backend service for the **RIVÉ** luxury e-commerce platform. Built with [NestJS](https://nestjs.com/), [Prisma ORM](https://www.prisma.io/), and [PostgreSQL](https://www.postgresql.org/).

---

## 📌 Overview & Ecosystem Architecture

`rive-api` (the folder is called `rive-backend` on the server) serves as the centralized core API engine for the entire RIVÉ platform ecosystem:

- **Storefront Client (`rive-storefront`)**: Public customer-facing luxury e-commerce web application. Interacts with `rive-api` for product browsing, cart handling, checkout session creation, customer authentication, and order status tracking.
- **Admin Dashboard (`rive-dashboard`)**: Internal administrative web interface used by operations, managers, and admins. Interacts with `rive-api` for product management, category configuration, inventory management, order status transitions, refunds, and audit log inspection.
- **`rive-api` (This repository)**: Encapsulates all domain business logic, data persistence, payment processing via Paymob (card payments gate is OFF by default, plus COD / InstaPay / Vodafone Cash), media file uploads via Cloudinary, transactional emails via Resend, inventory reservations, order lifecycle management, and role-based security.

---

## 🛠️ Tech Stack & Key Dependencies

| Component / Layer | Technology | Key Details & Version |
|---|---|---|
| **Framework** | NestJS | Node.js enterprise backend framework (`^11.2.3`) |
| **Language** | TypeScript | Strictly typed Javascript (`^5.5.4`) |
| **ORM / Database Access** | Prisma ORM | Type-safe query builder & migrations (`^5.22.0`) |
| **Database Engine** | PostgreSQL | Relational Database |
| **Authentication** | Passport.js & JWT | Bearer tokens & Role-Based Access Control (RBAC) |
| **API Documentation** | OpenAPI / Swagger | Integrated interactive docs (`@nestjs/swagger ^11.4.7`) |
| **Payment Gateway** | Paymob (HTTP API, no SDK) | Card checkout (off by default: `PAYMOB_CARD_PAYMENTS_ENABLED`), webhooks, refunds. The old Stripe routes answer 400 "disabled". |
| **Storage & Uploads** | Cloudinary API | Image upload and transformations (`^2.11.0`) |
| **Transactional Email** | Resend HTTP API (plain `fetch`, no SDK) | Password reset & order verification |
| **Testing** | Jest & Supertest | Unit, integration & e-commerce E2E testing (`^30.0.0`) |
| **Containerization** | Docker | Production container image builds (`Dockerfile`) |

---

## 🚀 Local Setup & Development (From Scratch)

### 1. Prerequisites
- **Node.js**: Version `20.x` or higher (recommended LTS).
- **npm**: Version `10.x` or higher.
- **PostgreSQL**: Local instance running on port `5432` OR Docker installed.

### 2. Installation
Clone the repository and install dependencies:

```bash
git clone https://github.com/hassanmohamed16y-stack/rive-api.git
cd rive-api
npm ci
```

### 3. Environment Setup
Copy the environment template and edit `.env` for your local environment:

```bash
cp .env.example .env
```

Ensure `DATABASE_URL` points to a reachable PostgreSQL instance (e.g., `postgresql://postgres:postgres@localhost:5432/rive_backend?schema=public`).

### 4. Database Setup & Migration
Run Prisma migrations and seed the starting data (permissions, roles, the first admin account, closed-store settings, message templates and empty static pages; no products or demo data):

```bash
# Run database migrations
npx prisma migrate dev
npx prisma generate   # Prisma 7: migrate dev no longer generates the client

# Seed database (first run only: admin account and starting settings, no demo data)
npm run seed
```

### 5. Start Development Server
```bash
npm run start:dev
```
The server will start at `http://localhost:3000` (or `PORT` specified in `.env`).

---

## 🔐 Environment Variables Reference

Every variable the code reads is listed, with comments on what is required, in [.env.example](.env.example). In production the server **refuses to start** if a required variable is missing: the list is `productionRequiredVariables` in `src/config/environment.validation.ts` (database URL, `JWT_SECRET`, `JWT_EXPIRATION`, the Paymob keys and card integration id, both frontend URLs, Cloudinary x3, `ADMIN_INITIAL_PASSWORD`, the email key and sender, `INTERNAL_CRON_SECRET`). Never commit real values.

---

## 📂 Folder Structure

```
rive-api/
├── prisma/               # schema.prisma, migrations/ (never edit an existing one), rollback/ (manual), preflight/ (read-only SQL)
├── src/                  # one folder per domain (about 40): auth, orders, payment (Paymob), products, categories, customers, refunds,
│   │                     # returns, shipping-zones, coupons, notifications, telegram, push, agent-api / agent-events (AI agent link),
│   │                     # health, security, upload (Cloudinary), email, ... plus common/ (shared guards, filters, utils) and config/
│   ├── app.config.ts     # Global NestJS configuration (CORS, pipes, helmet, Swagger when enabled)
│   ├── app.module.ts     # Root module
│   └── main.ts           # Entry point
├── contracts/            # API contract artifacts shared with rive-dashboard / rive-storefront (generated; do not edit by hand)
├── scripts/              # helper scripts: see scripts/README.md
├── deploy/               # self-host deployment (docker compose, setup scripts, n8n workflows): see deploy/README.md
├── docs/                 # documentation: start at docs/INDEX.md
├── Dockerfile, entrypoint.sh   # container image; the entrypoint runs `prisma migrate deploy` then the server
├── openapi.json          # exported OpenAPI 3.0 spec (generated by `npm run export:openapi`)
└── package.json          # dependencies & npm scripts
```

---

## 🧪 Running Tests & Quality Checks

The repository includes test suites covering controllers, services, guards, security configurations, and payment webhooks.

```bash
# Run unit and integration tests
npm test

# Run tests in watch mode during active development
npm run test:watch

# Run ESLint code style and quality check
npm run lint

# Run TypeScript type safety verification
npm run typecheck

# Verify build compilation and Prisma client generation
npm run build
```

---

## 🚢 Deployment

The production path is documented in [deploy/README.md](deploy/README.md) (self-hosted VPS with docker compose; the database can be Neon PostgreSQL) and the runbooks `docs/RELEASE_RUNBOOK.md` and `docs/OPERATIONS_RUNBOOK.md`. The image is built from the repository `Dockerfile`; `entrypoint.sh` applies pending migrations (`prisma migrate deploy`) before starting `node dist/src/main.js`.

- Health: `GET /health/live` (liveness) and `GET /health/ready` (readiness); `GET /health` is the detailed report.
- Swagger UI at `/api/docs` is served only in local development/test environments (`isLocalOnlyEnvironment()` in `src/app.config.ts`); anywhere else it answers 404.

---

## 🔗 Important Links & References

- **Swagger API Documentation**: `http://localhost:3000/api/docs` (Local) / `/api/docs` (Environment-controlled)
- **OpenAPI 3.0 Specification**: [`openapi.json`](openapi.json)
- **Documentation index (start here)**: [docs/INDEX.md](docs/INDEX.md)
- **Architecture Specification**: [ARCHITECTURE.md](ARCHITECTURE.md)
- **Contributing Guidelines**: [CONTRIBUTING.md](CONTRIBUTING.md)
