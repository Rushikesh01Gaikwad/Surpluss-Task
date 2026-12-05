import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { DatabaseService } from '../../src/database/database.service';
import { WorkerService } from '../../src/worker/worker.service';

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 15000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Reliable Webhook Processor Integration (PostgreSQL)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const activeWorkers: WorkerService[] = [];

  beforeAll(async () => {
    process.env.MAX_ATTEMPTS = '2';
    process.env.RETRY_BASE_DELAY_MS = '100';
    process.env.RETRY_MAX_DELAY_MS = '300';
    process.env.LEASE_DURATION_MS = '800';
    process.env.HEARTBEAT_INTERVAL_MS = '200';
    process.env.WORKER_POLL_INTERVAL_MS = '80';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.query(
      'TRUNCATE TABLE processing_attempts, processed_orders, webhook_events CASCADE',
    );
  });

  afterEach(async () => {
    while (activeWorkers.length > 0) {
      const worker = activeWorkers.pop();
      if (worker) {
        await worker.stop();
      }
    }
  });

  afterAll(async () => {
    await app.close();
  });

  function spawnWorker(
    workerId: string,
    overrides: Partial<{
      leaseDurationMs: number;
      heartbeatIntervalMs: number;
      workerConcurrency: number;
    }> = {},
  ): WorkerService {
    const worker = new WorkerService(db, {
      workerId,
      maxAttempts: 2,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 300,
      leaseDurationMs: overrides.leaseDurationMs ?? 800,
      heartbeatIntervalMs: overrides.heartbeatIntervalMs ?? 200,
      workerPollIntervalMs: 80,
      workerConcurrency: overrides.workerConcurrency ?? 3,
    });
    activeWorkers.push(worker);
    return worker;
  }

  it('deduplicates simultaneous deliveries and writes exactly one processed_orders row keeping the first payload', async () => {
    const w1 = spawnWorker('test-worker-1');
    const w2 = spawnWorker('test-worker-2');
    await Promise.all([w1.start(), w2.start()]);

    const deliveries = Array.from({ length: 20 }, (_, index) =>
      request(app.getHttpServer())
        .post('/webhooks')
        .send({
          eventId: 'evt_concurrent_dup',
          type: 'order.created',
          data: {
            orderId: index === 0 ? 'ORD-FIRST' : `ORD-LATER-${index}`,
            customerId: 'CUS-1',
            simulate: 'ok',
          },
        }),
    );

    const responses = await Promise.all(deliveries);
    for (const res of responses) {
      expect(res.status).toBe(202);
      expect(res.body.accepted).toBe(true);
    }

    await waitForCondition(async () => {
      const res = await db.query<{ status: string }>(
        `SELECT status FROM webhook_events WHERE event_id = 'evt_concurrent_dup'`,
      );
      return res.rows[0]?.status === 'completed';
    });

    const orders = await db.query<{ order_id: string; event_id: string }>(
      `SELECT order_id, event_id FROM processed_orders WHERE event_id = 'evt_concurrent_dup'`,
    );
    expect(orders.rowCount).toBe(1);

    const events = await db.query<{ order_id: string; payload: { data: { orderId: string } } }>(
      `SELECT order_id, payload FROM webhook_events WHERE event_id = 'evt_concurrent_dup'`,
    );
    expect(events.rowCount).toBe(1);

    // Exactly one of the concurrent requests arrived first; processed_orders must match the stored event
    expect(orders.rows[0].order_id).toBe(events.rows[0].order_id);

    const attempts = await db.query<{ attempt_number: number; result: string }>(
      `SELECT attempt_number, result FROM processing_attempts WHERE event_id = 'evt_concurrent_dup'`,
    );
    expect(attempts.rowCount).toBe(1);
    expect(attempts.rows[0]).toEqual({ attempt_number: 1, result: 'succeeded' });
  });

  it('retries up to cap, marks permanently failed, and supports manual retry without resetting attempt numbers', async () => {
    const w1 = spawnWorker('test-worker-retry');
    await w1.start();

    const ingestRes = await request(app.getHttpServer())
      .post('/webhooks')
      .send({
        eventId: 'evt_retry_budget',
        type: 'order.created',
        data: {
          orderId: 'ORD-RETRY',
          customerId: 'CUS-2',
          simulate: 'fail_then_succeed:4',
        },
      });
    expect(ingestRes.status).toBe(202);

    // Budget is 2 -> attempts 1 and 2 fail -> status becomes 'failed'
    await waitForCondition(async () => {
      const res = await db.query<{ status: string; attempt_count: number }>(
        `SELECT status, attempt_count FROM webhook_events WHERE event_id = 'evt_retry_budget'`,
      );
      return res.rows[0]?.status === 'failed' && res.rows[0]?.attempt_count === 2;
    });

    // First manual retry adds fresh budget (+2 -> max_attempts = 4); attempts 3 & 4 also fail
    const retry1 = await request(app.getHttpServer()).post(
      '/webhooks/evt_retry_budget/retry',
    );
    expect(retry1.status).toBe(200);
    expect(retry1.body.maxAttempts).toBe(4);

    await waitForCondition(async () => {
      const res = await db.query<{ status: string; attempt_count: number }>(
        `SELECT status, attempt_count FROM webhook_events WHERE event_id = 'evt_retry_budget'`,
      );
      return res.rows[0]?.status === 'failed' && res.rows[0]?.attempt_count === 4;
    });

    // Second manual retry adds fresh budget (+2 -> max_attempts = 6); attempt 5 succeeds!
    const retry2 = await request(app.getHttpServer()).post(
      '/webhooks/evt_retry_budget/retry',
    );
    expect(retry2.status).toBe(200);
    expect(retry2.body.maxAttempts).toBe(6);

    await waitForCondition(async () => {
      const res = await db.query<{ status: string }>(
        `SELECT status FROM webhook_events WHERE event_id = 'evt_retry_budget'`,
      );
      return res.rows[0]?.status === 'completed';
    });

    const attempts = await db.query<{ attempt_number: number; result: string }>(
      `SELECT attempt_number, result FROM processing_attempts WHERE event_id = 'evt_retry_budget' ORDER BY attempt_number ASC`,
    );
    expect(attempts.rows).toEqual([
      { attempt_number: 1, result: 'failed' },
      { attempt_number: 2, result: 'failed' },
      { attempt_number: 3, result: 'failed' },
      { attempt_number: 4, result: 'failed' },
      { attempt_number: 5, result: 'succeeded' },
    ]);

    const orders = await db.query(
      `SELECT * FROM processed_orders WHERE event_id = 'evt_retry_budget'`,
    );
    expect(orders.rowCount).toBe(1);
  });

  it('recovers from worker crash after lease expiry without duplicating processed_orders even if row was already written', async () => {
    const staleLockToken = crypto.randomUUID();

    // Simulate a worker that crashed AFTER writing processed_orders but BEFORE marking event completed
    await db.query(
      `
      INSERT INTO webhook_events (
        event_id, event_type, payload, order_id, status,
        attempt_count, max_attempts, locked_by, lock_token, lease_expires_at
      )
      VALUES (
        'evt_crash_after_business',
        'order.created',
        '{"eventId":"evt_crash_after_business","type":"order.created","data":{"orderId":"ORD-CRASH","simulate":"ok"}}'::jsonb,
        'ORD-CRASH',
        'processing',
        1,
        5,
        'crashed-worker-1',
        $1::uuid,
        NOW() - INTERVAL '5 seconds'
      )
      `,
      [staleLockToken],
    );

    await db.query(
      `
      INSERT INTO processing_attempts (event_id, attempt_number, worker_id, lock_token, started_at, result)
      VALUES ('evt_crash_after_business', 1, 'crashed-worker-1', $1::uuid, NOW() - INTERVAL '10 seconds', 'running')
      `,
      [staleLockToken],
    );

    await db.query(
      `
      INSERT INTO processed_orders (order_id, event_id, processed_at)
      VALUES ('ORD-CRASH', 'evt_crash_after_business', NOW() - INTERVAL '6 seconds')
      `,
    );

    const recoveryWorker = spawnWorker('recovery-worker-2');
    await recoveryWorker.start();

    await waitForCondition(async () => {
      const res = await db.query<{ status: string }>(
        `SELECT status FROM webhook_events WHERE event_id = 'evt_crash_after_business'`,
      );
      return res.rows[0]?.status === 'completed';
    });

    const orders = await db.query(
      `SELECT * FROM processed_orders WHERE event_id = 'evt_crash_after_business'`,
    );
    expect(orders.rowCount).toBe(1);

    const attempts = await db.query<{
      attempt_number: number;
      worker_id: string;
      result: string;
    }>(
      `SELECT attempt_number, worker_id, result FROM processing_attempts WHERE event_id = 'evt_crash_after_business' ORDER BY attempt_number ASC`,
    );
    expect(attempts.rows).toEqual([
      {
        attempt_number: 1,
        worker_id: 'crashed-worker-1',
        result: 'crashed',
      },
      {
        attempt_number: 2,
        worker_id: 'recovery-worker-2',
        result: 'succeeded',
      },
    ]);
  });

  it('processes slow events longer than lease timeout without duplicate execution via heartbeats', async () => {
    // Lease is 500ms, heartbeat is 150ms, slow duration is 1.2s (> 2x lease timeout)
    const w1 = spawnWorker('hb-worker-1', {
      leaseDurationMs: 500,
      heartbeatIntervalMs: 150,
    });
    const w2 = spawnWorker('hb-worker-2', {
      leaseDurationMs: 500,
      heartbeatIntervalMs: 150,
    });
    await Promise.all([w1.start(), w2.start()]);

    await request(app.getHttpServer())
      .post('/webhooks')
      .send({
        eventId: 'evt_slow_longer_than_lease',
        type: 'order.created',
        data: {
          orderId: 'ORD-SLOW-LEASE',
          simulate: 'slow:1.2',
        },
      });

    await waitForCondition(async () => {
      const res = await db.query<{ status: string }>(
        `SELECT status FROM webhook_events WHERE event_id = 'evt_slow_longer_than_lease'`,
      );
      return res.rows[0]?.status === 'completed';
    });

    const attempts = await db.query<{ attempt_number: number; result: string }>(
      `SELECT attempt_number, result FROM processing_attempts WHERE event_id = 'evt_slow_longer_than_lease'`,
    );
    expect(attempts.rowCount).toBe(1);
    expect(attempts.rows[0]).toEqual({ attempt_number: 1, result: 'succeeded' });
  });
});
