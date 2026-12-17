FROM node:22-alpine AS builder

# Update Alpine system packages to their latest patched versions immediately
# after pulling the base image, to pick up security fixes for base image
# libraries (e.g. openssl/libcrypto3) flagged by vulnerability scanners.
# Explicitly install openssl so Prisma runtime detection works as expected.
RUN apk update && apk upgrade --no-cache && apk add --no-cache openssl

WORKDIR /app

# Prisma 7 has no native query-engine binary to download (it uses a WASM query compiler plus the `pg` driver),
# so there is nothing to checksum and no PRISMA_* engine setting. The client is generated here, at build time, never at container start.

# Upgrade all packages to latest to avoid pinning to a version that
# will become outdated and vulnerable again. This keeps OpenSSL/libssl
# patched automatically on every rebuild.
RUN apk update && apk upgrade --no-cache

COPY package*.json ./
RUN npm ci

COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts

# Explicitly (re-)generate the Prisma Client (into src/generated/prisma) in its own layer, right after the schema is
# copied in. This layer only invalidates when prisma/schema.prisma changes. Prisma 7 no longer generates on `npm ci`.
RUN npx prisma generate

COPY tsconfig*.json ./
COPY src ./src
COPY scripts ./scripts

# `npm run build` runs `prisma generate` followed by `nest build`, so the
# Prisma Client and query engine binaries are generated here at build time.
RUN NODE_OPTIONS=--max-old-space-size=3072 npm run build
# Keep the Prisma CLI (a dev dependency) at the exact locked version: the
# entrypoint runs `npx prisma migrate deploy`, and without it npx would fetch
# whatever Prisma is newest, which may not match this schema/client.
RUN PRISMA_VERSION=$(node -p "require('prisma/package.json').version") \
  && npm prune --omit=dev \
  && npm install --no-save --omit=dev --no-audit --no-fund "prisma@${PRISMA_VERSION}"

FROM node:22-alpine AS runner

# Update Alpine system packages to their latest patched versions immediately
# after pulling the base image, to pick up security fixes for base image
# libraries (e.g. openssl/libcrypto3) flagged by vulnerability scanners.
RUN apk update && apk upgrade --no-cache

WORKDIR /app

# Prisma's query engine needs OpenSSL to detect libssl at runtime; without
# it Prisma logs "failed to detect the libssl/openssl" warnings/errors.
# Upgrade all packages to latest to avoid pinning to a version that
# will become outdated and vulnerable again. This keeps OpenSSL/libssl
# patched automatically on every rebuild.
RUN apk update && apk upgrade --no-cache && apk add --no-cache openssl

ENV NODE_ENV=production
ENV PORT=3000

COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/scripts ./scripts
COPY .env.example ./.env.example

# The generated Prisma Client is compiled into dist/src/generated/prisma (copied above with dist). The runtime parts
# of the client and the driver adapter live in node_modules/@prisma.
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

COPY entrypoint.sh ./entrypoint.sh

RUN chmod +x ./entrypoint.sh

EXPOSE 3000

# Runs as the unprivileged `node` user. The old note about Railway needing root is obsolete: generate-time writes
# to node_modules/@prisma happen in the builder stage, and at run time nothing in /app is written (checked: `prisma migrate
# deploy` and the server both run as an unprivileged user on a read-only copy of this tree; only HOME and /tmp need to be
# writable). The tree stays owned by root, so a compromised process cannot modify the code it runs.
USER node

# Runtime only applies migrations and starts the app; `prisma generate` is
# never invoked here.
ENTRYPOINT ["./entrypoint.sh"]
