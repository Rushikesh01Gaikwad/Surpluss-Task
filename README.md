# Reliable Webhook Processor

A TypeScript service built with **NestJS**, **Next.js**, and **PostgreSQL** that ingests webhook events, persists them before acknowledging (`202 Accepted`), and processes them reliably across concurrent background worker containers with duplicate protection, exponential backoff retries, lease-based crash recovery, attempt history, and manual retry.

---

## Quick Start (One Command)

From a clean clone:

```bash
docker compose up --build
```

This starts 5 services:
- `postgres` (`localhost:5432`) — PostgreSQL 16 database
- `api` (`http://localhost:3001`) — NestJS HTTP API (`POST /webhooks`, `GET /webhooks`, `POST /webhooks/:eventId/retry`, `GET /health`)
- `worker-1` — Background worker container (`WORKER_ID=worker-1`)
- `worker-2` — Background worker container (`WORKER_ID=worker-2`)
- `frontend` (`http://localhost:3000`) — Next.js Operations page

No manual database migration step is required: services automatically apply [`backend/src/database/migrations/001_init.sql`](backend/src/database/migrations/001_init.sql) on startup under a PostgreSQL advisory lock (`pg_advisory_lock`).

Optional environment variables are documented in [`.env.example`](.env.example).

---

## Architecture

```
POST /webhooks ──▶ NestJS API ──▶ INSERT INTO webhook_events ON CONFLICT (event_id) DO NOTHING
                                       │ (if inserted)
                                       ▼
                               NOTIFY webhook_events_ready
                                       │
          ┌────────────────────────────┴────────────────────────────┐
          ▼                                                         ▼
   worker-1 (NestJS)                                         worker-2 (NestJS)
   CLAIM: SELECT ... FOR UPDATE SKIP LOCKED                  CLAIM: SELECT ... FOR UPDATE SKIP LOCKED
   + set status='processing', lock_token, lease_expires_at   + heartbeat extends lease every 2.5s
          │
          ▼
   Atomic Commit (single PG transaction):
     1. UPDATE webhook_events SET status='completed' WHERE event_id=$1 AND lock_token=$2 AND status='processing'
     2. INSERT INTO processed_orders(order_id, event_id, processed_at) ON CONFLICT (event_id) DO NOTHING
     3. UPDATE processing_attempts SET result='succeeded', finished_at=NOW()
```

### How events move through the system
1. **Ingestion (`POST /webhooks`)**: Validates `eventId`, `type`, and `data`, then executes `INSERT INTO webhook_events ... ON CONFLICT (event_id) DO NOTHING`. Because the insert completes before responding, `202 Accepted` is only returned once the event is durable on disk. Simultaneous or repeated deliveries with the same `eventId` are ignored while keeping the first payload intact.
2. **Dispatch (`LISTEN/NOTIFY` + polling fallback)**: New inserts and manual retries emit `NOTIFY webhook_events_ready` so idle workers wake immediately. Workers also poll on `WORKER_POLL_INTERVAL_MS` (default `500ms`) so scheduled retry backoffs (`next_run_at`) and expired leases (`lease_expires_at`) are always picked up.
3. **Worker coordination (`FOR UPDATE SKIP LOCKED` + leases + heartbeats)**:
   - Workers claim one event at a time inside a transaction using `FOR UPDATE SKIP LOCKED` over rows that are either `status = 'pending' AND next_run_at <= NOW()` or `status = 'processing' AND lease_expires_at < NOW()`.
   - Claiming atomically assigns a fresh UUID `lock_token`, sets `locked_by`, sets `lease_expires_at = NOW() + LEASE_DURATION_MS`, increments `attempt_count`, marks any orphaned `'running'` attempt as `'crashed'`, and inserts a new `'running'` row in `processing_attempts`.
   - While executing (including `slow:N` longer than `LEASE_DURATION_MS`), the worker sends a heartbeat every `HEARTBEAT_INTERVAL_MS` (`2500ms`) extending `lease_expires_at` only if `lock_token` still matches.
   - On completion or failure, the final state transition checks `WHERE event_id = $1 AND lock_token = $2 AND status = 'processing'`. If `lock_token` changed (because another worker reclaimed an expired lease), the stale worker rolls back its transaction instead of corrupting state or inserting into `processed_orders`.
4. **Retries & Manual Retry**:
   - Failed attempts schedule `status = 'pending'` with `next_run_at = NOW() + backoff(attempt_count)` using exponential backoff with jitter (`RETRY_BASE_DELAY_MS` to `RETRY_MAX_DELAY_MS`).
   - Once `attempt_count >= max_attempts`, the event transitions to `status = 'failed'`.
   - `POST /webhooks/:eventId/retry` (or the "Manual Retry" button in the UI) adds a fresh budget by setting `max_attempts = attempt_count + MAX_ATTEMPTS` and `status = 'pending'` without resetting `attempt_count`, so attempt numbers continue increasing monotonically.

---

## Libraries

- **NestJS (`@nestjs/core`, `@nestjs/common`, `@nestjs/platform-express`)**: Required backend framework; also used via `NestFactory.createApplicationContext` for the standalone worker processes so configuration, database pooling, and graceful shutdown hooks are shared cleanly.
- **`pg` (node-postgres)**: Chosen over an ORM (Prisma/TypeORM) because worker correctness depends directly on PostgreSQL-specific primitives — `FOR UPDATE SKIP LOCKED`, `ON CONFLICT DO NOTHING`, `pg_advisory_lock`, `LISTEN/NOTIFY`, and server-side `NOW()` timestamp math — where explicit parameterized SQL avoids ORM abstraction leaks.
- **`class-validator` / `class-transformer`**: Standard NestJS DTO validation for `POST /webhooks`.
- **Next.js 14 (App Router + TypeScript)**: Single-page operations UI using a runtime API proxy route (`src/app/api/[...path]/route.ts`) so the browser avoids CORS and container-hostname issues.
- **Jest + Supertest**: Unit tests for backoff/simulation logic and real PostgreSQL integration tests for concurrency, duplicate protection, retries, and crash recovery.

---

## Correctness Guarantees

- **Zero lost accepted webhooks**: `POST /webhooks` awaits the PostgreSQL `INSERT` before returning `202 Accepted`.
- **Idempotent ingestion under simultaneous load**: `event_id UNIQUE` + `ON CONFLICT (event_id) DO NOTHING` guarantees the first payload wins even under parallel `POST /webhooks` bursts.
- **At-most-one `processed_orders` row per `eventId`**: Enforced at three layers: (1) `FOR UPDATE SKIP LOCKED` prevents two workers claiming the same row; (2) the `lock_token` check in `markCompleted` rolls back stale workers; (3) `processed_orders.event_id` is `PRIMARY KEY` and written via `INSERT ... ON CONFLICT (event_id) DO NOTHING` inside the completion transaction, so recovery after a partial crash never creates a second row.
- **Bounded crash recovery**: If a worker dies (`docker kill`), its heartbeats stop and the event becomes claimable within `LEASE_DURATION_MS` (`10s`).
- **Long-running `slow:N` events beyond `LEASE_DURATION_MS`**: Lease heartbeats keep the lease alive while the worker is healthy, preventing premature reclamation when `N * 1000 > LEASE_DURATION_MS`.

---

## Known Limitations

1. **Process freeze (`SIGSTOP` or synchronous CPU block) longer than `LEASE_DURATION_MS`**: If a worker process hangs without dying (so its heartbeat timer stops firing, yet it resumes later), a second worker will reclaim the event after `10s`. Both workers will execute the in-flight simulation concurrently for a brief overlap window, though the fencing token (`lock_token`) and `processed_orders` primary key prevent the stale worker from committing a duplicate business row.
2. **PostgreSQL as the queue**: `FOR UPDATE SKIP LOCKED` and polling scale comfortably into thousands of events/sec, but under extreme sustained throughput (tens of thousands of jobs/sec across dozens of workers), table/index vacuum pressure and polling queries would lag compared to a dedicated broker like Kafka or Redis Streams.
3. **Single `LISTEN` connection without automatic reconnect backoff loop**: If PostgreSQL restarts while workers stay up, workers continue working via the `500ms` polling fallback, though `LISTEN` instant wakeup is lost until the worker restarts.
4. **In-process concurrency cap**: Each worker container runs up to `WORKER_CONCURRENCY` (`5`) concurrent async jobs. With 2 containers, up to `10` `slow:N` events execute simultaneously; an 11th waits for a slot.

---

## Decisions (Where the Brief Was Open)

- **PostgreSQL-backed queue over Redis/BullMQ**: Eliminates an extra stateful dependency and allows claiming, lease management, `processed_orders` insertion, and `processing_attempts` updates to participate in ACID PostgreSQL transactions.
- **10s lease + 2.5s heartbeat**: Keeps `docker kill` crash recovery fast (~10s) for evaluation while still letting `slow:N` events of any duration (`slow:30`, `slow:120`) finish cleanly without false expiry.
- **Fallback `orderId` when omitted**: If `data.orderId` is missing in a custom test payload, `order_id` defaults to `eventId` so `processed_orders(order_id, event_id, processed_at)` remains valid without rejecting arbitrary `data` test shapes.
- **Graceful `SIGTERM` vs `SIGKILL`**: On `docker kill` (`SIGKILL`), the lease expires and the peer worker recovers it as `'crashed'`. On graceful `SIGTERM` (`docker compose down`), in-flight jobs abort cleanly and immediately release back to `'pending'` rather than waiting 10s for lease expiry.

---

## What I'd Do Next (In Priority Order)

1. **Dead-letter alerting & metrics endpoint (`/metrics`)**: Export queue depth, oldest pending age, crash-recovery rate, and retry rates for Prometheus/alerting so silent permanent failures are surfaced immediately.
2. **LISTEN client auto-reconnect + backoff**: Re-establish the PostgreSQL `LISTEN` channel automatically after transient DB restarts.
3. **Batch claiming / table partitioning**: Claim batches of `N` ready rows per poll and partition `webhook_events` / `processing_attempts` by `created_at` if retention grows into millions of rows.
4. **Payload schema versioning & signature verification**: Add HMAC webhook signature verification and typed per-`type` payload handlers when moving beyond the assessment scope.

---

## Demonstration Scenarios

With `docker compose up --build` running, you can run any scenario using [`scripts/demo.sh`](scripts/demo.sh) (Linux/macOS/Git Bash) or [`scripts/demo.ps1`](scripts/demo.ps1) (PowerShell), or via `curl` directly:

### 1. Duplicate event (simultaneous)
```bash
for i in $(seq 1 10); do
  curl -s -X POST http://localhost:3001/webhooks \
    -H "Content-Type: application/json" \
    -d "{\"eventId\":\"evt_dup_1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-DUP-$i\",\"simulate\":\"ok\"}}" &
done
wait
curl -s http://localhost:3001/webhooks/evt_dup_1
```
Verify in DB (`processed_orders` has 1 row):
```bash
docker compose exec postgres psql -U postgres -d webhooks -c "SELECT * FROM processed_orders WHERE event_id = 'evt_dup_1';"
```

### 2. Temporary failure (`fail_then_succeed:2`)
```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt_temp_1","type":"order.created","data":{"orderId":"ORD-TEMP-1","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

### 3. Permanent failure (`always_fail`) + Manual Retry
```bash
curl -i -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt_perm_1","type":"order.created","data":{"orderId":"ORD-PERM-1","simulate":"always_fail"}}'
# After 5 attempts, status becomes 'failed'. Trigger manual retry:
curl -i -X POST http://localhost:3001/webhooks/evt_perm_1/retry
```

### 4. Parallel processing (`slow:5`)
```bash
for i in 1 2 3 4 5 6; do
  curl -s -X POST http://localhost:3001/webhooks \
    -H "Content-Type: application/json" \
    -d "{\"eventId\":\"evt_par_$i\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-PAR-$i\",\"simulate\":\"slow:5\"}}" > /dev/null
done
```
Check `http://localhost:3000` or `docker compose logs -f worker-1 worker-2` to observe both containers processing concurrently.

### 5. Worker crash (`docker kill`)
```bash
curl -s -X POST http://localhost:3001/webhooks \
  -H "Content-Type: application/json" \
  -d '{"eventId":"evt_crash_1","type":"order.created","data":{"orderId":"ORD-CRASH-1","simulate":"slow:10"}}'
sleep 2
# Find which worker holds the event, then kill it:
docker kill webhook-worker-1   # or webhook-worker-2
# Within ~10s, the surviving worker reclaims and completes evt_crash_1.
```

### 6. Stretch: Burst of 500 events
```bash
./scripts/demo.sh burst
# PowerShell:
# .\scripts\demo.ps1 -Scenario burst
```

---

## Running Tests

### Unit tests (no database required)
```bash
cd backend
npm install
npm run test:unit
```

### Integration tests (requires PostgreSQL)
Start Postgres (e.g., `docker compose up -d postgres`) and run:
```bash
cd backend
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/webhooks npm run test:integration
```
