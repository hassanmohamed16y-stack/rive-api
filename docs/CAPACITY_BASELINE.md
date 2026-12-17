# Capacity baseline (local, measured)

**How to read this:** a baseline to compare against later, not a promise about the real server. It was measured on one shared 4-core / 16 GB
sandbox where the load generator (`autocannon`) ran on the **same machine** as the stack, with a tiny database (3 orders, 1 product). A real
2 vCPU VPS with real data will differ. Re-run on the staging server before launch and replace the figures below.

Reproduce: `bash deploy/local-stack.sh up && bash deploy/local-stack.sh fixture`, then
`DURATION=15 NODE_PATH=<dir containing node_modules/autocannon> node deploy/load-baseline.mjs` (it refuses nothing, so only run it against a local stack).
Container limits as in `docker-compose.yml` (backend 768 MB / 1 CPU, store 768 MB / 1 CPU, postgres 1 GB / 1 CPU).

## Results (15 s per scenario, 2026-12-15)

| Scenario | Connections | Requests/s | p50 | p97.5 | p99 | Errors | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Store home (cached by Next) | 20 | 331 | 65 ms | 112 ms | 153 ms | 0 | 4,962 x 2xx |
| Store shop list (server-rendered each time) | 20 | 64 | 294 ms | 497 ms | 783 ms | 0 | the slowest public page; each hit calls the API |
| API products list, one client address | 10 | 1,215 answered | 6 ms | 27 ms | 57 ms | 0 | **19,325 of 19,445 answered 429**: the per-address limit held (only 120 got through in 15 s, about 8 per second) |
| API live probe | 20 | 1,351 | 11 ms | 52 ms | 74 ms | 0 | 20,265 x 2xx |
| Store home, heavy | 100 | 350 | 218 ms | 972 ms | 2,407 ms | 0 | 5,252 x 2xx; latency grows but nothing fails or times out |

Memory during the run: Caddy 20-41 MB, store 60-92 MB, backend 135-192 MB, Postgres 80-85 MB, n8n 169 MB, admin 6 MB. CPU of every container stayed below
the limits (no container was ever near its 1 CPU / memory cap). Zero timeouts and zero connection errors in all five scenarios.

## What it means (rough, to be re-measured)

- Cached store pages: about 330-350 requests/s. If one visitor loads a page every ~10 s, that is roughly 3,000 visitors browsing at the same moment.
- The shop listing is the first bottleneck: about 64 requests/s, so roughly 600 visitors browsing the list at the same time before latency passes one second.
  Candidate fixes (not done here): cache the listing for a few seconds in the store, or ISR with revalidation.
- The API limit is per client address. Several shoppers behind one mobile-carrier address share it; the limit values are in `docs/ENV_VARIABLES.md`
  (`THROTTLE_*`). Watch the 429 rate in monitoring during the first campaign.
- Not measured: checkout under load (needs unique customers: the one-pending-order-per-phone rule blocks repeat orders), admin usage, image uploads, n8n workflows, a database with real data.

## Not measured / not proven

Real VPS hardware, real network latency, TLS handshake cost at scale (the generator reuses connections), Cloudflare in front, a database with years of orders.

## Product search on a large catalogue (P4, measured locally)

`GET /products?search=` is public. Since T9 it folded the stored text per row on every request (no index could help), so it was a CPU cost
a visitor could multiply. Measured with `bash scripts/bench-search-local.sh 6000` (throw-away PostgreSQL 16, 4-core sandbox, 6,000 synthetic
Arabic products with 40-word descriptions; database part of the request only, `pgbench` 20 s per row, term matching ~all rows / a term that matches nothing):

| Query | Clients | tps | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- |
| before (fold per row, seq scan) | 1 | 6.5 | 139.6 ms | 191.6 ms | 193.8 ms |
| before | 10 | 24.1 | 412.4 ms | **549.7 ms** | 579.3 ms |
| after (`"searchText"` + trigram index) | 1 | 286 | 3.4 ms | 4.9 ms | 5.2 ms |
| after | 10 | 1,088 | 8.4 ms | **16.9 ms** | 21.7 ms |
| after, term that matches nothing | 10 | 32,054 | 0.3 ms | 0.5 ms | 0.8 ms |

At 50,000 products (same method): before, 10 clients, p95 675 ms and ~24 tps; after, p95 17 ms and ~1,060 tps (a term matching nothing: p95 0.4 ms).
The fix is migration `20261218000000_product_search_text` (stored generated column, same fold as `foldArabic`) + `20261218000100_product_search_text_index`
(trigram GIN, `CONCURRENTLY`), rollbacks in `prisma/rollback/`. Terms of 1-2 characters cannot use a trigram index; they scan the stored text without folding it (cheap).
A real server has different CPU and a network between the app and the database: use these as ratios, not promises. Add the search URL to the Cloudflare rate-limit rule anyway (section 4 of `DEPLOY_STAGING.md`).

## "On sale" filter (A7)

`hasDiscount` was two steps: a query for every discounted product id, then the list query with `id IN (...)` (thousands of ids). It is now one condition on a generated column (`compareAtPrice > price`, kept by PostgreSQL) with a partial index on live discounted products. Measured on 50,000 products (2,500 discounted): id query 19-21 ms (seq scan) plus the big IN list, versus the list query alone 0.07 ms (first page) and the count 1.4 ms (index-only). Adding the column rewrote the table once: 8.8 s at 50,000 products on a small test machine, so run the migration in a quiet minute. Forward, rollback, forward was run on real PostgreSQL 16.
