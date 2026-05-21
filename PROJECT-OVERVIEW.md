# Project Overview & Operations Guide

Multi-tenant restaurant order platform: Node.js + TypeScript + Prisma 7 + PostgreSQL + Redis + BullMQ, with a Next.js dashboard.

This document is a developer-facing summary of how the system is structured, how to run it, what each module does, and the answers to the most common questions that have come up.

---

## 1. Architecture — the four moving parts

| Piece | What it is | Default port | Source |
|-------|------------|--------------|--------|
| **API** | Express HTTP server | `3000` | `src/index.ts` |
| **Worker** | BullMQ background processor (same codebase, no HTTP) | — | `src/worker.ts` |
| **Frontend** | Next.js 14 dashboard (separate package) | `3001` | `frontend/` |
| **Infra** | PostgreSQL + Redis | `5432` / `6379` | `docker-compose.yml` |

The API and worker share the **same code** and the **same database**. The API receives requests and enqueues jobs in Redis; the worker consumes those jobs.

```
Client ─HTTP─► API (port 3000) ─enqueue─► Redis ─consume─► Worker
                  │                                            │
                  └──────────► PostgreSQL ◄──────────────────  ┘
```

---

## 2. Running locally (development)

### 2.1 Backend (API + Worker)

```bash
cp .env.example .env
docker compose up -d postgres redis     # only the infra
npm install
npx prisma migrate deploy
npm run dev                             # terminal 1 — API on :3000
npm run dev:worker                      # terminal 2 — Worker
```

Health check: `curl http://localhost:3000/health`

### 2.2 Frontend (Next.js dashboard, port 3001)

The frontend is a **separate Next.js app** under `frontend/`. From the repo root:

```bash
cd frontend
cp .env.example .env.local              # only the first time
npm install                             # only the first time
npm run dev                             # http://localhost:3001
```

> ⚠️ `npm run dev` at the **repository root** starts the API, not the frontend.

**Frontend modes** (set in `frontend/.env.local`):

```
NEXT_PUBLIC_API_URL=http://localhost:3000
NEXT_PUBLIC_DEMO_MODE=true              # true = mocks, false = real API
```

Set `NEXT_PUBLIC_DEMO_MODE=false` to test against the real backend. Restart `npm run dev` after editing.

### 2.3 Production-style run (full Docker stack)

```bash
docker compose up --build
```

This starts everything: `postgres` + `redis` + `app` + `worker`.

---

## 3. The `docker-compose` services explained

| Service | Role |
|---------|------|
| **`app`** | The HTTP API container — runs `dist/index.js` (compiled). Equivalent to `npm run dev` in production form. Applies migrations on startup. |
| **`worker`** | BullMQ background processor — runs `dist/worker.js`. **Does not** expose HTTP. Equivalent to `npm run dev:worker`. |
| **`postgres`** | Database (state). |
| **`redis`** | Queue broker + cache. |

### `npm run dev:worker` vs. the Docker `worker` container

Same process (`src/worker.ts`), different execution:

| | `npm run dev:worker` | Docker `worker` |
|---|---------------------|-----------------|
| Source | `src/worker.ts` via `tsx watch` | Compiled `dist/worker.js` |
| Hot reload | yes | no |
| Used for | Development | Production |

**Use one or the other**, never both at the same time against the same Redis — they'd race for jobs.

For development, stop the `app` + `worker` containers and run `npm run dev` / `npm run dev:worker` on the host. Postgres + Redis stay up in Docker.

---

## 4. The worker — what does it actually do?

`src/worker.ts` subscribes to two BullMQ queues backed by Redis:

| Queue | Purpose |
|-------|---------|
| **`inbound-events`** | Processes incoming webhooks (`POST /webhooks/whatsapp`, `/twilio/whatsapp`, `/ifood`, `/99food`) asynchronously. For WhatsApp it also runs the conversation/order flow (greeting → name → address → menu → order). |
| **`default`** | Generic background jobs. |

**API enqueues, worker executes** — that's why both need Postgres and Redis. There is no outbound worker that calls the tenant's comanda system; the local app pulls orders from the API on its own schedule.

---

## 5. HTTP routes by module

All authenticated endpoints require either an `x-api-key` header (per-tenant key) **or** a Bearer JWT (SaaS user flow via `/auth`). Local development can bypass auth with `DEV_AUTH_BYPASS=true` (ignored in production).

### `/auth` and `/saas/*` — SaaS user login & onboarding

User-level (not tenant-level) authentication. Used by the dashboard.

### `/tenants` — tenant CRUD

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/tenants` | Create a tenant. Returns `apiKey`. |
| `GET` | `/tenants/me` | Current tenant info. |

### `/whatsapp/accounts` — Twilio WhatsApp credentials per tenant

Each tenant stores their own Twilio credentials. **Smoke-test these with curl / Postman — no UI yet.**

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/whatsapp/accounts` | Create / upsert (`accountSid`, `authToken`, `whatsappFrom`, `isActive`). |
| `GET` | `/whatsapp/accounts` | List (auth token masked, only `authTokenConfigured` returned). |
| `PATCH` | `/whatsapp/accounts/:id` | Partial update. Empty strings for required fields → `400`. |
| `POST` | `/whatsapp/accounts/:id/test-send` | Smoke send through Twilio using stored creds. Body: `{ to, message }`. |

Error responses include both a human-readable `error` and a stable `code` (e.g. `WHATSAPP_ACCOUNT_NOT_FOUND`, `WHATSAPP_TEST_SEND_TO_REQUIRED`). Missing body / invalid JSON returns `400`, not `500`.

### `/webhooks/*` — inbound endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/webhooks/whatsapp` | Meta Cloud API shape (legacy). |
| `POST` | `/webhooks/twilio/whatsapp` | Twilio WhatsApp inbound (current). |
| `POST` | `/webhooks/ifood` | iFood event ingestion. |
| `POST` | `/webhooks/99food` | 99food event ingestion. |

Each handler is idempotent on `(tenant_id, source, external_event_id)` — duplicate deliveries return 200 with `duplicate: true` and **don't** re-enqueue.

### `/orders` — order lifecycle

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/orders/pending-confirmation` | Operator queue of `PENDING_CONFIRMATION` orders. |
| `PATCH` | `/orders/:id/confirm` | Move to `ORDER_RECEIVED` or `ORDER_ACCEPTED`. |
| `PATCH` | `/orders/:id/accept` | Accept an order (flags it ready to be pulled by the comanda app). |

### `/comanda/*` — JSON sync API for the local comanda system

The API **never** connects to the tenant's Firebird DB (it isn't reachable). Instead, integration is two-way JSON:

- **Orders flow API → local app**: the local app polls `/comanda/orders/pending`, reads details from `/comanda/orders/:id`, and reports status changes back via `PATCH /comanda/orders/:id/status`.
- **Catalog flows local app → API**: the local app pushes categories and products via `POST /comanda/sync/{categories,products}`. The API stores them in Postgres so the WhatsApp menu and dashboard reflect the restaurant's real catalog.

All endpoints are tenant-scoped.

**Order pull + status reporting:**

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/comanda/orders/pending` | Pull orders in `PENDING_CONFIRMATION` / `ORDER_RECEIVED`. |
| `GET` | `/comanda/orders/:id` | One full order (customer + items + history). |
| `PATCH` | `/comanda/orders/:id/status` | Update status with transition validation. |
| `GET` | `/comanda/push-attempts` | List orders flagged ready for the local app to pull. |
| `POST` | `/comanda/push-attempts/:id/retry` | Re-flag a failed attempt as `PENDING`. |

**Catalog sync (local app → API):**

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/comanda/sync/categories` | Bulk upsert categories (matched by `externalId`). |
| `POST` | `/comanda/sync/products` | Bulk upsert products (matched by `externalId`); optional `categoryExternalId` link. |
| `GET` | `/comanda/catalog` | Read the current synced catalog. |
| `PATCH` | `/comanda/products/:id/availability` | Toggle product active/inactive. |

Sync errors always return both `error` (human-readable) and `code` (stable):
- `400 SYNC_INVALID_PAYLOAD` — missing `categories`/`products` array
- `400 SYNC_REQUIRED_FIELD` — missing required field (`externalId`, `name`, `price`)
- `400 SYNC_INVALID_FIELD` — wrong type
- `409 SYNC_DISPLAY_CODE_CONFLICT` — explicit `displayCode` clashes with another product

### `/products/*` — read-only product detail

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/products` | List products (`externalId`, `externalSource`, `syncMetadata`). |
| `GET` | `/products/:id` | One product. |
| `PATCH` | `/products/:id/mapping` | Edit `externalId` / `externalSource` / `syncMetadata` ad-hoc (normally written by the sync endpoint). |

> `externalSource` is now an informational label: `COMANDA` (set by sync), `MANUAL`, `UNKNOWN`. Old `FIREBIRD`/`MSSQL` values were removed.

### `/integrations/health` — read-only status

Returns "configured: yes/no" indicators for iFood and Twilio creds (based on `.env`).

---

## 6. WhatsApp branding (Twilio) — common question

**Sandbox (testing only):**
- All tenants share Twilio's sandbox number `+1 415 523 8886`.
- Customer must opt-in by sending `join <code>`.
- Messages appear as **"Twilio Sandbox"** — no restaurant branding.

**Production:**
- The tenant has their **own WhatsApp Business number** (purchased/ported through Twilio).
- That number is stored in `whatsappFrom` on the tenant's `/whatsapp/accounts` record.
- **Logo, verified display name, business description, category** are configured by the tenant in the **Twilio Sender Profile / WhatsApp Business Account**, and Meta approves the display name.
- The customer sees **the restaurant's brand** — not Twilio, not our platform.

Our API only stores Twilio credentials (`accountSid`, `authToken`, `whatsappFrom`) and sends/receives. Branding is **external** (Twilio + Meta).

---

## 7. Tenant Twilio architecture — one account per tenant

Each tenant connects their own Twilio account by calling `POST /whatsapp/accounts`:

```json
{
  "accountSid": "ACxxxxxxxx",
  "authToken": "xxxxxxxx",
  "whatsappFrom": "whatsapp:+55XXXXXXXXXXX",
  "isActive": true
}
```

- `whatsappFrom` is unique per tenant — the inbound webhook resolves the tenant from `AccountSid + To`, falling back to `AccountSid` alone, then `To`, then `x-api-key`.
- Outbound sends always use the **tenant's** credentials. The global `.env` Twilio creds are only used as a last-resort fallback for local development.

---

## 8. Local dev shortcuts

### Auth bypass for testing

In `.env`:
```
NODE_ENV=development
DEV_AUTH_BYPASS=true
DEV_TENANT_ID=<optional tenant uuid>
```

Localhost requests without `x-api-key` / `Authorization` resolve to that tenant. **Ignored when `NODE_ENV=production`.**

### Stop the Docker `app`/`worker`, run them on host

```bash
docker compose stop app worker          # leave postgres + redis up
npm run dev                             # API with hot reload
npm run dev:worker                      # worker with hot reload
```

---

## 9. Status vs. the original job description

**Done**
- Multi-tenant API with API-key and JWT auth
- Idempotent webhook ingestion pipeline (base for iFood / 99food / WhatsApp)
- Twilio multi-tenant WhatsApp (inbound + outbound + per-tenant credentials)
- WhatsApp conversational order flow (name → address → menu → order)
- Comanda JSON sync API — orders pulled from API, categories/products pushed to API
- Tenant dashboard skeleton (overview, orders, billing, settings partial)

**Pending UI** (no screens yet — test with curl/Postman)
- `/whatsapp/accounts/*`
- `/comanda/sync/*` and most `/comanda/*` (mapping page partial)

**Blocked on external credentials**
- **iFood**: 403 on OAuth — needs the merchant link / app authorization unblocked on the iFood portal.
- **99food**: no public API; needs partner access or aggregator credentials.

---

## 10. Recent fixes

| Commit | Description |
|--------|-------------|
| `87443ec` | **fix(whatsapp-accounts):** `PATCH` and `test-send` no longer return 500 when body is missing/`null`/malformed (now 400 with a clear `code`). PATCH rejects empty strings for required credentials. |
| `4fa88e3` | **docs(readme):** project layout, frontend setup, worker explanation, curl examples for the WhatsApp account routes. |
| `561fcc7` | **docs(readme):** reorder phases ascending; drop the Firebird/MSSQL direct-connect scope from the docs. |
| `728f3cc` | **feat(comanda):** replace the Firebird/MSSQL connectors with a JSON sync API. Adds `Category` model, `POST /comanda/sync/{categories,products}`, deletes `legacy_connectors`/`legacy_integrations` modules, `node-firebird`/`mssql` deps, and the `LEGACY_*` env vars. Order accept now writes a `ClientPushAttempt` row instead of calling an outbound connector. |

---

## 11. Quick curl reference

```bash
API_KEY="..."   # from POST /tenants

# Create tenant
curl -sS -X POST http://localhost:3000/tenants \
  -H "content-type: application/json" \
  -d '{"name":"Demo Restaurant"}'

# Configure tenant Twilio
curl -sS -X POST http://localhost:3000/whatsapp/accounts \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"accountSid":"ACxxx","authToken":"xxx","whatsappFrom":"whatsapp:+5511999999999","isActive":true}'

# Test-send through Twilio (uses stored creds)
curl -sS -X POST http://localhost:3000/whatsapp/accounts/ACCOUNT_ID/test-send \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"to":"whatsapp:+5511999999999","message":"hello from tenant"}'

# Pull pending orders (comanda integration)
curl -sS http://localhost:3000/comanda/orders/pending -H "x-api-key: $API_KEY"

# Accept order (flags it ready to be pulled by the local app)
curl -sS -X PATCH http://localhost:3000/comanda/orders/ORDER_ID/status \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"status":"ORDER_ACCEPTED"}'

# List orders flagged ready for the local app to pull (audit)
curl -sS http://localhost:3000/comanda/push-attempts -H "x-api-key: $API_KEY"

# Push catalog from the local app: categories
curl -sS -X POST http://localhost:3000/comanda/sync/categories \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"categories":[
    {"externalId":"cat-1","name":"Pizzas","active":true,"displayOrder":1}
  ]}'

# Push catalog from the local app: products
curl -sS -X POST http://localhost:3000/comanda/sync/products \
  -H "content-type: application/json" \
  -H "x-api-key: $API_KEY" \
  -d '{"products":[
    {"externalId":"prod-101","categoryExternalId":"cat-1","name":"Margherita","price":"45.00","active":true}
  ]}'
```
