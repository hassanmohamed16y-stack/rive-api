# Storefront (Next.js): build, then run `next start`.
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_SEND_UTM=true
# Script policy (store lib/csp.ts). Empty = unchanged: 'unsafe-inline' allowed, pages cached. "report" = nonce policy as Report-Only.
# "true" = nonce policy enforced (pages rendered per request). Baked into the build, so changing it means rebuilding this image.
ARG CSP_NONCE=
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_SEND_UTM=$NEXT_PUBLIC_SEND_UTM
ENV CSP_NONCE=$CSP_NONCE
ENV NEXT_TELEMETRY_DISABLED=1
# Dev dependencies are kept: `next start` loads next.config.ts at runtime.
# Pages fetch the API while `next build` prerenders them. On a FIRST install (or a local test) no API is up yet, so the build would fail.
# USE_STUB_API=1 starts the empty-list stub (scripts/ci-stub-api.mjs) just for the build and points the build-time fetches at it
# (API_INTERNAL_URL is server-side only: the public NEXT_PUBLIC_API_URL baked into the browser code stays the real one). The pages are
# then regenerated from the real API by ISR. Normal updates keep USE_STUB_API=0 and prerender from the running API.
ARG USE_STUB_API=0
RUN if [ "$USE_STUB_API" = "1" ]; then \
      node scripts/ci-stub-api.mjs 4599 & STUB=$!; sleep 1; \
      API_INTERNAL_URL=http://127.0.0.1:4599 NODE_OPTIONS=--max-old-space-size=3072 npm run build; R=$?; \
      kill $STUB 2>/dev/null; exit $R; \
    else NODE_OPTIONS=--max-old-space-size=3072 npm run build; fi

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
# Owned by `node`: Next writes its page cache and fetch cache under .next at run time (ISR). Owned by root, every write failed
# with EACCES (26 errors in a simulation of this image), so cached pages and the data cache could not be refreshed on disk.
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=build /app/next.config.ts ./next.config.ts
# next.config.ts imports ./lib/csp (security headers); without it `next start` crashes at boot with MODULE_NOT_FOUND.
COPY --from=build /app/lib/csp.ts ./lib/csp.ts
USER node
EXPOSE 3000
CMD ["node_modules/.bin/next", "start", "-p", "3000", "-H", "0.0.0.0"]
