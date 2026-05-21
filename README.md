# Restaurant order platform

Multi-tenant Node.js + TypeScript service. PostgreSQL (Prisma 7) + Redis (BullMQ), tenant-scoped auth (`x-api-key` and Bearer JWT), structured logging, Docker.

Core capabilities:

- Idempotent inbound webhook pipeline (`/webhooks/whatsapp`, `/webhooks/ifood`, `/webhooks/99food`)
- WhatsApp conversation → catalog → order flow via Twilio (tenant-scoped credentials)
- **Sync API** for the local comanda app:
  - **Orders are pulled** from this API (`GET /comanda/orders/pending`) and status reported back
  - **Categories and products are pushed** by the local app (`POST /comanda/sync/{categories,products}`) so the API can drive the WhatsApp menu
- Operator order-lifecycle transitions (accept, ready, delivering, delivered, cancelled) with history
- Next.js dashboard for tenants (under `frontend/`)

> The local comanda system runs on each restaurant's own machine (Firebird DB on disk). **The API never reaches that database directly** — and cannot, because it's not network-reachable. All integration is JSON sync: the local app calls the API to push catalog data and pull orders.

## Prerequisites

- Node.js 20+
- Docker (optional, for the compose stack)

## Project layout (the four moving parts)

| Piece | What it is | Default port | Source |
|-------|------------|--------------|--------|
| **API** | Express HTTP server | `3000` | `src/index.ts` |
| **Worker** | BullMQ background processor (same codebase) | — | `src/worker.ts` |
| **Frontend** | Next.js 14 dashboard (separate package) | `3001` | `frontend/` |
| **Infra** | PostgreSQL + Redis | `5432` / `6379` | `docker-compose.yml` |

API and worker share the same code and database. The worker does **not** listen on HTTP — it consumes queues. See [Worker process](#worker-process).

## Local development — API + worker

1. Copy the environment file (required before `npm install`, because `postinstall` runs `prisma generate`):

   `cp .env.example .env` (POSIX) or `copy .env.example .env` (Windows)

2. Start PostgreSQL and Redis:

   `docker compose up -d postgres redis`

3. Install dependencies and apply migrations:

   `npm install`

   `npx prisma migrate deploy`

4. Run API and worker in separate terminals (both from the repo root):

   `npm run dev`           — starts the API on `http://localhost:3000`

   `npm run dev:worker`    — starts the queue worker

5. Health check:

   `curl http://localhost:3000/health`

## Local development — Frontend (Next.js dashboard)

The frontend is a **separate Next.js app** under [frontend/](frontend/) and runs on port **3001**. From the repository root:

```bash
cd frontend
cp .env.example .env.local      # only the first time
npm install                     # only the first time
npm run dev                     # starts http://localhost:3001
```

> ⚠️ `npm run dev` at the **repository root** starts the API, not the frontend. The frontend script lives inside `frontend/`.

### Frontend modes — demo vs. live API

`frontend/.env.local` controls how the dashboard talks to the backend:

```
NEXT_PUBLIC_API_URL=http://localhost:3000   # base URL of the Express API
NEXT_PUBLIC_DEMO_MODE=true                  # true = mocked data, false = real API
```

- `NEXT_PUBLIC_DEMO_MODE=true` (default): the dashboard uses the in-memory mocks in [frontend/lib/api.ts](frontend/lib/api.ts). The backend does **not** need to be running.
- `NEXT_PUBLIC_DEMO_MODE=false`: every call hits `NEXT_PUBLIC_API_URL`. The API and worker must be running, and the user must be authenticated (Bearer JWT from the `/auth` flow).

Restart `npm run dev` after editing `.env.local` so Next.js picks up the change.

### What's covered by the UI today

The dashboard currently has screens for auth/onboarding, orders, integrations health, billing, and tenant users. The **tenant WhatsApp account endpoints** (`POST/GET/PATCH /whatsapp/accounts`, `POST /whatsapp/accounts/:id/test-send`) and most `/comanda` endpoints **do not yet have a UI** — exercise them with `curl`, Postman, or Insomnia using the examples in the sections below.

## Onboarding a tenant

Create a tenant (no API key required):

```bash
curl -X POST http://localhost:3000/tenants \
  -H "content-type: application/json" \
  -d '{"name":"Demo Restaurant"}'
```

The response includes `apiKey`. Send it on every protected request as header `x-api-key`. For JWT-protected `/saas/*` routes, use the `/auth` flow to obtain a Bearer token.

### Local-only auth bypass (development)

For quick local testing, set in `.env`:

```
NODE_ENV=development
DEV_AUTH_BYPASS=true
DEV_TENANT_ID=<optional tenant id; defaults to the first tenant in the DB>
```

Localhost requests without `x-api-key` / `Authorization` headers are resolved to that tenant. **Ignored when `NODE_ENV=production`** — see [src/modules/auth/middleware.ts](src/modules/auth/middleware.ts).

## Docker (app + postgres + redis + worker)

```bash
docker compose up --build
```

The `app` service runs migrations and starts the HTTP server on port 3000. The `worker` service runs `dist/worker.js` against the same Postgres/Redis.

### Bringing up just the infrastructure

If you're developing the API/worker with `npm run dev` / `npm run dev:worker` on the host, only start the dependencies in Docker:

```bash
docker compose up -d postgres redis
```

## Worker process

`src/worker.ts` is a BullMQ consumer — it does **not** expose HTTP. It subscribes to two queues, both backed by Redis:

| Queue | Purpose |
|-------|---------|
| `default` | Generic background jobs (used by the Phase 1 order smoke job). |
| `inbound-events` | Asynchronous processing of webhooks ingested by `POST /webhooks/*` (WhatsApp/Twilio, iFood, 99food). For WhatsApp it also runs the conversation/order flow. |

### `npm run dev:worker` vs. the Docker `worker` container

They run the **same process** (`src/worker.ts`). The difference is execution context:

| | `npm run dev:worker` | Docker `worker` service |
|---|---------------------|-------------------------|
| Source | `src/worker.ts` via `tsx watch` | Compiled `dist/worker.js` |
| Hot reload | yes | no (rebuild required) |
| Used for | Local development | Closer-to-production runs |

Use **one or the other** — never both at the same time against the same Redis. Two workers will race for jobs and you'll see duplicated/interleaved processing.

## Scripts

| Script | Description |
|--------|-------------|
| `npm run dev` | API with hot reload (tsx) |
| `npm run dev:worker` | Worker with hot reload |
| `npm run build` | TypeScript compile |
| `npm start` | Run compiled API |
| `npm run start:worker` | Run compiled worker |
| `npx prisma migrate deploy` | Apply migrations (CI / first install) |
| `npx prisma migrate dev` | Create migrations during development |
| `npx prisma db seed` | Seed demo catalog products per tenant |

---

## Phase 2 — Inbound webhooks (ingestion only)

Webhook routes:

- `POST /webhooks/whatsapp` (Twilio-shaped; see Phase 5 for tenant resolution)
- `POST /webhooks/ifood`
- `POST /webhooks/99food`

`POST /webhooks/ifood` and `POST /webhooks/99food` require `x-api-key` for tenant resolution. The Twilio WhatsApp webhook resolves tenant from the Twilio `AccountSid` / `To` fields and can fall back to `x-api-key`.

Each handler: **validate** body → **resolve** `external_event_id` (headers `x-external-event-id` or `x-idempotency-key` preferred, else channel-specific extraction, else deterministic `hash:<sha256>` of payload) → **insert** `inbound_events` (`RECEIVED`) → **enqueue** BullMQ job on queue `inbound-events` → **mark** row `QUEUED` → return **200** quickly (no heavy work in-controller). WhatsApp rows are then processed asynchronously by the worker.

### Expected response time

The HTTP handler only performs DB insert + Redis enqueue + a small status update. Under normal conditions this stays **well under 500 ms**. `express.json` payload limit is **5 MB**.

### Idempotent (duplicate) deliveries

Unique key: `(tenant_id, source, external_event_id)`.

- Duplicate triple → HTTP **200** with `{ "ok": true, "duplicate": true, "state": "DUPLICATE", "inboundEventId": "<existing row>" }`.
- No second BullMQ job is enqueued; the original event is **not** reprocessed.
- The original row keeps its own lifecycle (`QUEUED` → `PROCESSING` → `PROCESSED` / `FAILED`).

### curl examples

```bash
# WhatsApp (Twilio-shaped, here using the minimal Meta envelope as a smoke test)
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -H "x-external-event-id: wa-msg-001" \
  -d '{"object":"whatsapp_business_account","entry":[]}'

# iFood
curl -sS -X POST http://localhost:3000/webhooks/ifood \
  -H "content-type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -H "x-idempotency-key: ifood-event-123" \
  -d '{"id":"ifood-event-123","detail":"stub"}'

# 99food
curl -sS -X POST http://localhost:3000/webhooks/99food \
  -H "content-type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{"event_id":"nn-evt-1","payload":{}}'
```

Send the same request twice to see `duplicate: true`.

---

## Phase 3 — WhatsApp conversation + order flow

When the worker processes an `inbound_events` row with `source = WHATSAPP`, it runs the WhatsApp flow **after** generic normalization: inbound text is extracted, stored in `whatsapp_messages`, and `whatsapp_conversations` drives onboarding (name → address → item codes). Outbound replies go through Twilio (see Phase 5).

### Endpoints (require `x-api-key`)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/catalog` | List active products (auto-seeds demo pizzas if the tenant has none). |
| `GET` | `/orders/pending-confirmation` | Operator list of `PENDING_CONFIRMATION` orders. |
| `PATCH` | `/orders/:id/confirm` | Body optional: `{ "status": "ORDER_RECEIVED" }` (default) or `"ORDER_ACCEPTED"`. Writes `order_status_history`. |

### Step-by-step manual test (curl)

Set `API_KEY` from `POST /tenants`. Run **API + worker** from the repo root. Use a **new** `x-external-event-id` per simulated inbound message (idempotency). Payloads live under `scripts/wa-flow-*.json`.

```bash
# 1) First message (new customer) — expect greeting + NEEDS_NAME
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -H "x-external-event-id: wa-flow-001" \
  --data-binary @scripts/wa-flow-001.json

# 2) Name reply
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -H "x-external-event-id: wa-flow-002" \
  --data-binary @scripts/wa-flow-002.json

# 3) Address reply — expect menu in outbound logs / DB
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -H "x-external-event-id: wa-flow-003" \
  --data-binary @scripts/wa-flow-003.json

# 4) Item selection — codes "1,2" or "01 02" (see GET /catalog)
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -H "x-external-event-id: wa-flow-004" \
  --data-binary @scripts/wa-flow-004.json

# 5) Duplicate webhook (same x-external-event-id) -> duplicate: true, no new order
curl -sS -X POST http://localhost:3000/webhooks/whatsapp \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -H "x-external-event-id: wa-flow-004" \
  --data-binary @scripts/wa-flow-004.json

# 6) Pending confirmation (operator view)
curl -sS http://localhost:3000/orders/pending-confirmation -H "x-api-key: API_KEY"

# 7) Confirm an order (replace ORDER_ID with one from step 6)
curl -sS -X PATCH http://localhost:3000/orders/ORDER_ID/confirm \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{}'
```

---

## Phase 5 — Twilio WhatsApp integration (tenant-scoped credentials)

Each tenant stores its own Twilio account credentials. Outbound sends and inbound webhook routing use the tenant's credentials first; global `.env` Twilio values are used only as a local development fallback. If no credentials are available the send is simulated (`simulatedOutbound=true`).

### Account endpoints (require `x-api-key`)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/whatsapp/accounts` | Create / upsert tenant Twilio WhatsApp credentials. |
| `GET` | `/whatsapp/accounts` | List configured tenant account entries (auth token masked, returns `authTokenConfigured`). |
| `PATCH` | `/whatsapp/accounts/:id` | Partial update (`isActive`, Twilio SID / token, from number). |
| `POST` | `/whatsapp/accounts/:id/test-send` | Tenant-scoped smoke send using stored credentials. |

### curl examples

```bash
# 1. Create / upsert credentials for the tenant
curl -sS -X POST http://localhost:3000/whatsapp/accounts \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{
    "accountSid":"ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "authToken":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "whatsappFrom":"whatsapp:+5511999999999",
    "isActive":true
  }'

# 2. List (auth token is masked, only authTokenConfigured is returned)
curl -sS http://localhost:3000/whatsapp/accounts -H "x-api-key: API_KEY"

# 3. Partial update — only the fields you send are changed
curl -sS -X PATCH http://localhost:3000/whatsapp/accounts/ACCOUNT_ID \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{"isActive":false}'

# 4. Smoke send through Twilio using the stored credentials
curl -sS -X POST http://localhost:3000/whatsapp/accounts/ACCOUNT_ID/test-send \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{"to":"whatsapp:+5511999999999","message":"hello from tenant"}'
```

Error responses include both a human-readable `error` and a stable machine-readable `code` (e.g. `WHATSAPP_ACCOUNT_NOT_FOUND`, `WHATSAPP_TEST_SEND_TO_REQUIRED`). Missing body / invalid JSON returns `400`, not `500`.

### Tenant resolution for the Twilio inbound webhook

`POST /webhooks/twilio/whatsapp` resolves tenant in this order:

1. `AccountSid + To` (`whatsappFrom`) from the Twilio payload
2. `AccountSid`
3. `To` (`whatsappFrom`)
4. `x-api-key` fallback

### Outbound send behavior

- Outbound messages are always stored in `whatsapp_messages`.
- Tenant credentials are used first; global `.env` Twilio is only a local-dev fallback.
- Persistence fields on `whatsapp_messages.raw_payload`:
  - `simulatedOutbound` — `true` in mock mode, `false` on real Twilio send
  - `provider` — always `"twilio"`
  - `providerMessageId` — populated from Twilio `sid` on success
  - `providerStatusCode` — HTTP status from Twilio response
  - `providerError` — populated on failure (`provider`, `statusCode`, `errorMessage`, `raw`)

---

## Phase 6 — Comanda integration (JSON sync API)

The local comanda system runs on each restaurant's own machine, with a local Firebird database on disk. **The API never connects to that database directly** — it isn't reachable from the API host. The integration is purely JSON, in two directions:

1. **Orders flow from API → local app** — the API receives orders (WhatsApp, iFood, 99food), stores them in Postgres, and exposes them on `/comanda/orders/*`. The local app **polls** these endpoints and inserts the rows into its own tables. The local app also **reports status changes back** to the API.
2. **Catalog flows from local app → API** — the local app **pushes** categories and products to `/comanda/sync/*`. The API stores them in Postgres so the WhatsApp menu and dashboard always reflect the restaurant's real catalog.

All requests use `x-api-key`; every query/update is tenant-scoped.

### Order polling and status reporting

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/comanda/orders/pending` | Poll new orders in `PENDING_CONFIRMATION` / `ORDER_RECEIVED`. |
| `GET` | `/comanda/orders/:id` | Fetch one full order (customer, items, history). |
| `PATCH` | `/comanda/orders/:id/status` | Report a status transition (validated + history written). |
| `GET` | `/comanda/push-attempts` | List orders flagged ready for the local app to pull. |
| `POST` | `/comanda/push-attempts/:id/retry` | Re-flag an order so the local app picks it up again. |

### Catalog sync (local app → API)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/comanda/sync/categories` | Bulk upsert categories (by `externalId`). |
| `POST` | `/comanda/sync/products` | Bulk upsert products (by `externalId`), optionally linked to a category. |
| `GET` | `/comanda/catalog` | Read the current synced catalog. |
| `PATCH` | `/comanda/products/:id/availability` | Toggle `product.active` from the local side. |
| `GET` | `/customers` | List customers known by the platform. |
| `POST` | `/customers` | Upsert a customer (also used during WhatsApp onboarding). |

#### Sync payloads

Send arrays under the matching key. Keys not present on an item leave the column untouched on the existing row. Items are matched by `(tenant_id, externalId)`.

```bash
# Categories
curl -sS -X POST http://localhost:3000/comanda/sync/categories \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{
    "categories": [
      { "externalId": "cat-1", "name": "Pizzas",  "active": true, "displayOrder": 1 },
      { "externalId": "cat-2", "name": "Bebidas", "active": true, "displayOrder": 2 }
    ]
  }'

# Products (categoryExternalId is optional and matches an already-synced category)
curl -sS -X POST http://localhost:3000/comanda/sync/products \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{
    "products": [
      {
        "externalId": "prod-101",
        "categoryExternalId": "cat-1",
        "name": "Pizza Margherita",
        "description": "Molho, mussarela, manjericão",
        "price": "45.00",
        "active": true
      },
      {
        "externalId": "prod-102",
        "categoryExternalId": "cat-2",
        "name": "Coca-Cola 2L",
        "price": 12,
        "active": true
      }
    ]
  }'
```

Response:

```json
{
  "upserted": 2,
  "items": [
    { "externalId": "prod-101", "id": "uuid", "created": true,  "categoryId": "uuid" },
    { "externalId": "prod-102", "id": "uuid", "created": false, "categoryId": "uuid" }
  ]
}
```

Error responses always include a stable `code` and a human-readable `error`:

- `400 SYNC_INVALID_PAYLOAD` — body did not have the expected `categories`/`products` array
- `400 SYNC_REQUIRED_FIELD` — a required field (`externalId`, `name`, `price`) is missing
- `400 SYNC_INVALID_FIELD` — a field has the wrong type
- `409 SYNC_DISPLAY_CODE_CONFLICT` — the requested `displayCode` is already used by another product

### Allowed status transitions

```
PENDING_CONFIRMATION  -> ORDER_ACCEPTED
ORDER_RECEIVED        -> ORDER_ACCEPTED
ORDER_ACCEPTED        -> ORDER_READY
ORDER_READY           -> ORDER_DELIVERING
ORDER_DELIVERING      -> ORDER_DELIVERED
PENDING_CONFIRMATION  -> CANCELLED
ORDER_RECEIVED        -> CANCELLED
```

- **Idempotent**: requesting the current status is a no-op (no duplicate history row).
- **Invalid transition**: API returns `400` with a clear transition error.

### Integration logs

Every comanda action writes a row to `comanda_integration_logs` (pull pending, pull one, update status, update availability, success/error outcomes). Useful for auditing the local app's polling cadence and failures.

### curl examples

```bash
# Poll pending orders
curl -sS http://localhost:3000/comanda/orders/pending -H "x-api-key: API_KEY"

# Get one order
curl -sS http://localhost:3000/comanda/orders/ORDER_ID -H "x-api-key: API_KEY"

# Report a status transition from the local app
curl -sS -X PATCH http://localhost:3000/comanda/orders/ORDER_ID/status \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{"status":"ORDER_ACCEPTED"}'

# Toggle product availability from the local app
curl -sS -X PATCH http://localhost:3000/comanda/products/PRODUCT_ID/availability \
  -H "content-type: application/json" \
  -H "x-api-key: API_KEY" \
  -d '{"active":false}'

# Fetch the catalog
curl -sS http://localhost:3000/comanda/catalog -H "x-api-key: API_KEY"
```

---

## Phase 7 — Order push tracking

When an order transitions to `ORDER_ACCEPTED` (via `/orders/:id/accept` or `/comanda/orders/:id/status`), the API flags it as **ready to be pulled** by writing/updating a row in `client_push_attempts`. The local app uses `/comanda/orders/pending` plus `/comanda/push-attempts` to know what to pick up next.

### Attempt lifecycle

- **Unique key**: `(tenant_id, order_id)` — duplicate accepts don't create duplicate attempts.
- **States**: `PENDING` → `SUCCESS` / `FAILED`. The local app can mark an order as done by reporting status changes through `/comanda/orders/:id/status`.

### Endpoints (`x-api-key`)

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/comanda/push-attempts` | List orders flagged as ready for the local app. |
| `POST` | `/comanda/push-attempts/:id/retry` | Re-flag a failed attempt as `PENDING` so the local app picks it up again. |

There is **no outbound worker** that calls the local app — this is pull-only by design.

---

## Architecture notes

- **Tenancy**: `x-api-key` resolves a `Tenant` row; `tenant_id` is injected via `AsyncLocalStorage` and enforced in repositories/services.
- **Inbound pipeline**: webhooks persist `inbound_events` and enqueue `inbound-events` jobs; workers set `PROCESSED` / `FAILED`. For `WHATSAPP`, the worker also runs the conversation/order flow.
- **Queues**: BullMQ — `default` (Phase 1 smoke) and `inbound-events` (ingestion).
- **No direct DB connection to customer systems**: the local comanda DB (Firebird, on each customer's machine) is not network-reachable from the API. Integration is two-way JSON sync: orders are pulled from the API; categories and products are pushed to the API.
