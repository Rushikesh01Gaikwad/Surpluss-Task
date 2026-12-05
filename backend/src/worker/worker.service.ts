import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PoolClient } from 'pg';
import { AppConfig, loadConfig } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { WEBHOOK_EVENTS_CHANNEL } from '../webhooks/webhooks.service';
import { calculateBackoffMs } from './backoff';
import { executeSimulation } from './simulation';

export interface ClaimedEvent {
  id: string;
  eventId: string;
  eventType: string;
  orderId: string;
  payload: Record<string, unknown>;
  attemptCount: number;
  maxAttempts: number;
  lockToken: string;
  previousStatus: string;
}

@Injectable()
export class WorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger;
  private readonly config: AppConfig;
  private readonly activeJobs = new Set<Promise<void>>();
  private readonly activeControllers = new Set<AbortController>();
  private pollTimer: NodeJS.Timeout | null = null;
  private listenClient: PoolClient | null = null;
  private running = false;
  private draining = false;
  private drainRequested = false;

  constructor(
    private readonly db: DatabaseService,
    @Optional() overrides?: Partial<AppConfig>,
  ) {
    this.config = { ...loadConfig(), ...overrides };
    this.logger = new Logger(`WorkerService:${this.config.workerId}`);
  }

  get workerId(): string {
    return this.config.workerId;
  }

  async onModuleInit(): Promise<void> {
    await this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.logger.log(
      `Starting worker (concurrency=${this.config.workerConcurrency}, leaseMs=${this.config.leaseDurationMs}, heartbeatMs=${this.config.heartbeatIntervalMs}, maxAttempts=${this.config.maxAttempts})`,
    );

    await this.setupListener();

    this.pollTimer = setInterval(() => {
      void this.triggerDrain();
    }, this.config.workerPollIntervalMs);

    void this.triggerDrain();
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.logger.log('Stopping worker...');

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    for (const controller of this.activeControllers) {
      controller.abort(new Error('Worker shutting down'));
    }

    if (this.listenClient) {
      try {
        await this.listenClient.query(`UNLISTEN ${WEBHOOK_EVENTS_CHANNEL}`);
      } catch {
        // Ignore errors while closing listener
      }
      this.listenClient.release();
      this.listenClient = null;
    }

    if (this.activeJobs.size > 0) {
      await Promise.allSettled([...this.activeJobs]);
    }
    this.logger.log('Worker stopped');
  }

  private async setupListener(): Promise<void> {
    try {
      const client = await this.db.createDedicatedClient();
      client.on('notification', (msg) => {
        if (msg.channel === WEBHOOK_EVENTS_CHANNEL) {
          void this.triggerDrain();
        }
      });
      client.on('error', (err) => {
        this.logger.warn(`LISTEN client error: ${err.message}`);
      });
      await client.query(`LISTEN ${WEBHOOK_EVENTS_CHANNEL}`);
      this.listenClient = client;
    } catch (error) {
      this.logger.warn(
        `Could not establish LISTEN connection; falling back to polling: ${(error as Error).message}`,
      );
    }
  }

  async triggerDrain(): Promise<void> {
    if (!this.running) {
      return;
    }
    if (this.draining) {
      this.drainRequested = true;
      return;
    }

    this.draining = true;
    try {
      do {
        this.drainRequested = false;
        while (
          this.running &&
          this.activeJobs.size < this.config.workerConcurrency
        ) {
          const claimed = await this.claimNextEvent();
          if (!claimed) {
            break;
          }

          const jobPromise = this.processClaimedEvent(claimed).finally(() => {
            this.activeJobs.delete(jobPromise);
            if (this.running) {
              void this.triggerDrain();
            }
          });
          this.activeJobs.add(jobPromise);

          // Small yield between claims when multiple slots fill so peer workers
          // in other containers share small concurrent batches fairly.
          if (this.activeJobs.size < this.config.workerConcurrency) {
            await new Promise((r) => setTimeout(r, 15));
          }
        }
      } while (
        this.running &&
        this.drainRequested &&
        this.activeJobs.size < this.config.workerConcurrency
      );
    } catch (error) {
      this.logger.error(
        `Error in worker drain loop: ${(error as Error).message}`,
      );
    } finally {
      this.draining = false;
    }
  }

  async claimNextEvent(): Promise<ClaimedEvent | null> {
    const newLockToken = crypto.randomUUID();

    return this.db.withTransaction(async (client) => {
      const claimResult = await client.query<{
        id: string;
        event_id: string;
        event_type: string;
        order_id: string;
        payload: Record<string, unknown>;
        attempt_count: number;
        max_attempts: number;
        lock_token: string;
        previous_status: string;
      }>(
        `
        WITH candidate AS (
          SELECT id, status
          FROM webhook_events
          WHERE (status = 'pending' AND next_run_at <= NOW())
             OR (status = 'processing' AND lease_expires_at < NOW())
          ORDER BY
            CASE WHEN status = 'processing' THEN 0 ELSE 1 END,
            next_run_at ASC NULLS FIRST,
            created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE webhook_events w
        SET
          status = 'processing',
          locked_by = $1,
          lock_token = $2::uuid,
          lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'),
          attempt_count = w.attempt_count + 1,
          updated_at = NOW()
        FROM candidate
        WHERE w.id = candidate.id
        RETURNING
          w.id,
          w.event_id,
          w.event_type,
          w.order_id,
          w.payload,
          w.attempt_count,
          w.max_attempts,
          w.lock_token::text AS lock_token,
          candidate.status AS previous_status
        `,
        [this.config.workerId, newLockToken, this.config.leaseDurationMs],
      );

      if ((claimResult.rowCount ?? 0) === 0) {
        return null;
      }

      const row = claimResult.rows[0];

      if (row.previous_status === 'processing') {
        this.logger.warn(
          `Recovering event ${row.event_id} after expired lease (starting attempt ${row.attempt_count})`,
        );
        await client.query(
          `
          UPDATE processing_attempts
          SET
            result = 'crashed',
            finished_at = NOW(),
            error_message = COALESCE(error_message, 'Worker lease expired before completion (suspected crash)')
          WHERE event_id = $1 AND result = 'running'
          `,
          [row.event_id],
        );
      }

      await client.query(
        `
        INSERT INTO processing_attempts (
          event_id,
          attempt_number,
          worker_id,
          lock_token,
          started_at,
          result
        )
        VALUES ($1, $2, $3, $4::uuid, NOW(), 'running')
        `,
        [row.event_id, row.attempt_count, this.config.workerId, row.lock_token],
      );

      return {
        id: row.id,
        eventId: row.event_id,
        eventType: row.event_type,
        orderId: row.order_id,
        payload: row.payload,
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
        lockToken: row.lock_token,
        previousStatus: row.previous_status,
      };
    });
  }

  private async processClaimedEvent(claimed: ClaimedEvent): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.add(controller);

    let lostLease = false;
    const heartbeatTimer = setInterval(() => {
      void this.extendLease(claimed.eventId, claimed.lockToken).then((ok) => {
        if (!ok) {
          lostLease = true;
          controller.abort(
            new Error(
              `Lost lease for event ${claimed.eventId} (lock_token=${claimed.lockToken})`,
            ),
          );
        }
      });
    }, this.config.heartbeatIntervalMs);

    try {
      const data = claimed.payload?.data as Record<string, unknown> | undefined;
      const simulate = data?.simulate;

      this.logger.log(
        `Processing event=${claimed.eventId} order=${claimed.orderId} attempt=${claimed.attemptCount}/${claimed.maxAttempts} simulate=${String(simulate ?? 'ok')}`,
      );

      await executeSimulation(simulate, claimed.attemptCount, controller.signal);

      const committed = await this.markCompleted(claimed);
      if (committed) {
        this.logger.log(
          `Completed event=${claimed.eventId} on attempt=${claimed.attemptCount}`,
        );
      } else {
        this.logger.warn(
          `Skipped completion for event=${claimed.eventId}; lease lock_token changed before commit`,
        );
      }
    } catch (error) {
      const err = error as Error;
      if (lostLease) {
        this.logger.warn(
          `Aborted event=${claimed.eventId} due to lost lease: ${err.message}`,
        );
        return;
      }

      if (!this.running && controller.signal.aborted) {
        await this.releaseOnShutdown(claimed);
        return;
      }

      await this.markFailed(claimed, err.message);
    } finally {
      clearInterval(heartbeatTimer);
      this.activeControllers.delete(controller);
    }
  }

  private async extendLease(
    eventId: string,
    lockToken: string,
  ): Promise<boolean> {
    try {
      const res = await this.db.query(
        `
        UPDATE webhook_events
        SET
          lease_expires_at = NOW() + ($1 * INTERVAL '1 millisecond'),
          updated_at = NOW()
        WHERE event_id = $2 AND lock_token = $3::uuid AND status = 'processing'
        `,
        [this.config.leaseDurationMs, eventId, lockToken],
      );
      return (res.rowCount ?? 0) > 0;
    } catch (error) {
      this.logger.warn(
        `Heartbeat error for event=${eventId}: ${(error as Error).message}`,
      );
      return true;
    }
  }

  private async markCompleted(claimed: ClaimedEvent): Promise<boolean> {
    return this.db.withTransaction(async (client) => {
      const updated = await client.query(
        `
        UPDATE webhook_events
        SET
          status = 'completed',
          locked_by = NULL,
          lock_token = NULL,
          lease_expires_at = NULL,
          next_run_at = NULL,
          last_error = NULL,
          completed_at = NOW(),
          updated_at = NOW()
        WHERE event_id = $1 AND lock_token = $2::uuid AND status = 'processing'
        RETURNING event_id
        `,
        [claimed.eventId, claimed.lockToken],
      );

      if ((updated.rowCount ?? 0) === 0) {
        return false;
      }

      // Idempotent insert protects against duplicate rows even if a prior partial crash wrote processed_orders
      await client.query(
        `
        INSERT INTO processed_orders (order_id, event_id, processed_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (event_id) DO NOTHING
        `,
        [claimed.orderId, claimed.eventId],
      );

      await client.query(
        `
        UPDATE processing_attempts
        SET
          result = 'succeeded',
          finished_at = NOW(),
          error_message = NULL
        WHERE event_id = $1 AND lock_token = $2::uuid AND result = 'running'
        `,
        [claimed.eventId, claimed.lockToken],
      );

      return true;
    });
  }

  private async markFailed(
    claimed: ClaimedEvent,
    errorMessage: string,
  ): Promise<void> {
    const exhausted = claimed.attemptCount >= claimed.maxAttempts;
    const nextStatus = exhausted ? 'failed' : 'pending';
    const backoffMs = exhausted
      ? 0
      : calculateBackoffMs(
          claimed.attemptCount,
          this.config.retryBaseDelayMs,
          this.config.retryMaxDelayMs,
        );

    const committed = await this.db.withTransaction(async (client) => {
      const updated = await client.query(
        `
        UPDATE webhook_events
        SET
          status = $1,
          locked_by = NULL,
          lock_token = NULL,
          lease_expires_at = NULL,
          next_run_at = CASE
            WHEN $1 = 'pending' THEN NOW() + ($2 * INTERVAL '1 millisecond')
            ELSE NULL
          END,
          last_error = $3,
          updated_at = NOW()
        WHERE event_id = $4 AND lock_token = $5::uuid AND status = 'processing'
        RETURNING event_id
        `,
        [
          nextStatus,
          backoffMs,
          errorMessage,
          claimed.eventId,
          claimed.lockToken,
        ],
      );

      if ((updated.rowCount ?? 0) === 0) {
        return false;
      }

      await client.query(
        `
        UPDATE processing_attempts
        SET
          result = 'failed',
          finished_at = NOW(),
          error_message = $1
        WHERE event_id = $2 AND lock_token = $3::uuid AND result = 'running'
        `,
        [errorMessage, claimed.eventId, claimed.lockToken],
      );

      return true;
    });

    if (!committed) {
      this.logger.warn(
        `Skipped failure update for event=${claimed.eventId}; lease lock_token changed`,
      );
      return;
    }

    if (exhausted) {
      this.logger.error(
        `Event=${claimed.eventId} permanently failed after attempt ${claimed.attemptCount}/${claimed.maxAttempts}: ${errorMessage}`,
      );
    } else {
      this.logger.warn(
        `Event=${claimed.eventId} failed on attempt ${claimed.attemptCount}/${claimed.maxAttempts}; retrying in ${backoffMs}ms: ${errorMessage}`,
      );
    }
  }

  private async releaseOnShutdown(claimed: ClaimedEvent): Promise<void> {
    try {
      await this.db.withTransaction(async (client) => {
        const updated = await client.query(
          `
          UPDATE webhook_events
          SET
            status = 'pending',
            locked_by = NULL,
            lock_token = NULL,
            lease_expires_at = NULL,
            next_run_at = NOW(),
            updated_at = NOW()
          WHERE event_id = $1 AND lock_token = $2::uuid AND status = 'processing'
          `,
          [claimed.eventId, claimed.lockToken],
        );
        if ((updated.rowCount ?? 0) > 0) {
          await client.query(
            `
            UPDATE processing_attempts
            SET
              result = 'crashed',
              finished_at = NOW(),
              error_message = 'Worker shut down gracefully mid-attempt'
            WHERE event_id = $1 AND lock_token = $2::uuid AND result = 'running'
            `,
            [claimed.eventId, claimed.lockToken],
          );
        }
      });
    } catch (error) {
      this.logger.warn(
        `Failed to release event=${claimed.eventId} during shutdown: ${(error as Error).message}`,
      );
    }
  }
}
