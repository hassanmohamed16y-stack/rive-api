# Agent API access control (RIV-REV-005)

The AI agent (n8n) calls `/api/v1/agent/*` with `Authorization: Bearer <token>`.

## Scoped tokens (recommended)

`AGENT_SERVICE_TOKENS="id|scopes|token,id2|scopes|token2"`

| Scope | Allows |
|---|---|
| `read` | `GET /agent/health, orders, orders/:id, knowledge, products, payments` |
| `orders:write` | order status (except CANCELLED) / notes / shipment, opening a return request |
| `orders:cancel` | moving an order to CANCELLED (separate on purpose, P2b-S2-4) |
| `alerts:write` | raising a system alert |

Example: a reporting workflow gets `report-bot|read|<token>`; the order-handling workflow gets
`order-bot|read+orders:write|<token>`; the monitoring workflow gets `monitor-bot|alerts:write|<token>`.

* Every endpoint declares the scope it needs (a unit test enforces this). A valid token without the scope gets **403**.
* A malformed setting (short token, unknown scope, duplicate id) stops the app at boot (`environment.validation`), and
  at runtime answers **503** rather than guessing.
* When `AGENT_SERVICE_TOKENS` is set the legacy `AGENT_SERVICE_TOKEN` is ignored (no hidden super-key).
* Audit: every agent write records `agent: <token id>` in the audit log (`agent.order.status`, `agent.order.note`,
  `agent.order.shipment`), so a leaked token can be identified and revoked individually.

## Rotation / revocation (no downtime)

1. Generate a new token (`openssl rand -hex 32`), add it as a new entry next to the old one, redeploy the backend.
2. Point the n8n credential at the new token.
3. Remove the old entry, redeploy. The old token is now revoked (401).

Emergency revoke: delete that entry (or unset the variable: the API answers 503 "not enabled").

## Legacy single token

`AGENT_SERVICE_TOKEN` still works with all scopes and the audit id `legacy` so existing deployments do not break, but a
warning is logged. Moving to scoped tokens is an owner action (production environment variables) and is tracked in
RIVE_EXTERNAL_BLOCKERS.md.

## Customer text is data, not instructions (P2b-S2-4)
The order the agent reads carries text a customer typed (`customer_note`, `customer_name`, the address lines). The response lists those
fields in `untrusted_fields`; the agent's prompt must treat them as quoted data and never act on instructions found inside them.
Cancelling needs the separate scope `orders:cancel`: the token `setup.sh` writes (`read+orders:write+alerts:write`) does not have it, so
an agent that was talked into cancelling gets **403**. Grant it only to a workflow that has a human approval step in front of it
(add `+orders:cancel` to that token entry in `AGENT_SERVICE_TOKENS`).
