import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { loadConfig } from '../config/env';
import { DatabaseService } from '../database/database.service';
import { CreateWebhookDto } from './dto/create-webhook.dto';

export type WebhookStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type AttemptResult = 'running' | 'succeeded' | 'failed' | 'crashed';

export interface ProcessingAttemptDto {
  id: string;
  eventId: string;
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  errorMessage: string | null;
}

export interface WebhookEventDto {
  id: string;
  eventId: string;
  type: string;
  orderId: string;
  payload: Record<string, unknown>;
  status: WebhookStatus;
  attemptCount: number;
  maxAttempts: number;
  nextRunAt: string | null;
  lockedBy: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  attempts: ProcessingAttemptDto[];
}

export interface WebhooksSummaryDto {
  total: number;
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  processedOrdersCount: number;
}

export const WEBHOOK_EVENTS_CHANNEL = 'webhook_events_ready';

@Injectable()
export class WebhooksService {
  private readonly config = loadConfig();

  constructor(private readonly db: DatabaseService) {}

  async ingestWebhook(dto: CreateWebhookDto): Promise<{
    accepted: true;
    eventId: string;
    duplicate: boolean;
  }> {
    const rawOrderId = dto.data?.orderId;
    const orderId =
      typeof rawOrderId === 'string' && rawOrderId.trim().length > 0
        ? rawOrderId.trim()
        : dto.eventId;

    const fullPayload = {
      eventId: dto.eventId,
      type: dto.type,
      data: dto.data,
    };

    const result = await this.db.query<{ event_id: string }>(
      `
      INSERT INTO webhook_events (
        event_id,
        event_type,
        payload,
        order_id,
        status,
        max_attempts,
        next_run_at
      )
      VALUES ($1, $2, $3::jsonb, $4, 'pending', $5, NOW())
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
      `,
      [
        dto.eventId,
        dto.type,
        JSON.stringify(fullPayload),
        orderId,
        this.config.maxAttempts,
      ],
    );

    const inserted = (result.rowCount ?? 0) > 0;
    if (inserted) {
      await this.db.notify(WEBHOOK_EVENTS_CHANNEL);
    }

    return {
      accepted: true,
      eventId: dto.eventId,
      duplicate: !inserted,
    };
  }

  async listWebhooks(filters?: {
    status?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<{
    summary: WebhooksSummaryDto;
    events: WebhookEventDto[];
  }> {
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 1000);
    const offset = Math.max(filters?.offset ?? 0, 0);

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (
      filters?.status &&
      ['pending', 'processing', 'completed', 'failed'].includes(filters.status)
    ) {
      params.push(filters.status);
      conditions.push(`w.status = $${params.length}`);
    }

    if (filters?.search && filters.search.trim().length > 0) {
      params.push(`%${filters.search.trim()}%`);
      conditions.push(
        `(w.event_id ILIKE $${params.length} OR w.order_id ILIKE $${params.length} OR w.event_type ILIKE $${params.length})`,
      );
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [summaryRes, eventsRes] = await Promise.all([
      this.db.query<{
        total: string;
        pending: string;
        processing: string;
        completed: string;
        failed: string;
        processed_orders_count: string;
      }>(`
        SELECT
          COUNT(*)::text AS total,
          COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
          COUNT(*) FILTER (WHERE status = 'processing')::text AS processing,
          COUNT(*) FILTER (WHERE status = 'completed')::text AS completed,
          COUNT(*) FILTER (WHERE status = 'failed')::text AS failed,
          (SELECT COUNT(*)::text FROM processed_orders) AS processed_orders_count
        FROM webhook_events
      `),
      this.db.query<{
        id: string;
        event_id: string;
        event_type: string;
        order_id: string;
        payload: Record<string, unknown>;
        status: WebhookStatus;
        attempt_count: number;
        max_attempts: number;
        next_run_at: Date | null;
        locked_by: string | null;
        lease_expires_at: Date | null;
        last_error: string | null;
        created_at: Date;
        updated_at: Date;
        completed_at: Date | null;
        attempts: Array<{
          id: string;
          event_id: string;
          attempt_number: number;
          worker_id: string;
          started_at: string;
          finished_at: string | null;
          result: AttemptResult;
          error_message: string | null;
        }>;
      }>(
        `
        SELECT
          w.id,
          w.event_id,
          w.event_type,
          w.order_id,
          w.payload,
          w.status,
          w.attempt_count,
          w.max_attempts,
          w.next_run_at,
          w.locked_by,
          w.lease_expires_at,
          w.last_error,
          w.created_at,
          w.updated_at,
          w.completed_at,
          COALESCE(
            (
              SELECT json_agg(
                json_build_object(
                  'id', a.id,
                  'event_id', a.event_id,
                  'attempt_number', a.attempt_number,
                  'worker_id', a.worker_id,
                  'started_at', a.started_at,
                  'finished_at', a.finished_at,
                  'result', a.result,
                  'error_message', a.error_message
                )
                ORDER BY a.attempt_number ASC
              )
              FROM processing_attempts a
              WHERE a.event_id = w.event_id
            ),
            '[]'::json
          ) AS attempts
        FROM webhook_events w
        ${whereClause}
        ORDER BY w.created_at DESC
        LIMIT $${params.length + 1}
        OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
    ]);

    const summaryRow = summaryRes.rows[0];
    const summary: WebhooksSummaryDto = {
      total: Number.parseInt(summaryRow?.total ?? '0', 10),
      pending: Number.parseInt(summaryRow?.pending ?? '0', 10),
      processing: Number.parseInt(summaryRow?.processing ?? '0', 10),
      completed: Number.parseInt(summaryRow?.completed ?? '0', 10),
      failed: Number.parseInt(summaryRow?.failed ?? '0', 10),
      processedOrdersCount: Number.parseInt(
        summaryRow?.processed_orders_count ?? '0',
        10,
      ),
    };

    const events: WebhookEventDto[] = eventsRes.rows.map((row) => ({
      id: row.id,
      eventId: row.event_id,
      type: row.event_type,
      orderId: row.order_id,
      payload: row.payload,
      status: row.status,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
      nextRunAt: row.next_run_at ? row.next_run_at.toISOString() : null,
      lockedBy: row.locked_by,
      leaseExpiresAt: row.lease_expires_at
        ? row.lease_expires_at.toISOString()
        : null,
      lastError: row.last_error,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      completedAt: row.completed_at ? row.completed_at.toISOString() : null,
      attempts: (row.attempts || []).map((a) => ({
        id: a.id,
        eventId: a.event_id,
        attemptNumber: a.attempt_number,
        workerId: a.worker_id,
        startedAt: a.started_at,
        finishedAt: a.finished_at,
        result: a.result,
        errorMessage: a.error_message,
      })),
    }));

    return { summary, events };
  }

  async getWebhookByEventId(eventId: string): Promise<{
    event: WebhookEventDto;
    processedOrder: {
      orderId: string;
      eventId: string;
      processedAt: string;
    } | null;
  }> {
    const res = await this.listWebhooks({ search: eventId, limit: 50 });
    const event = res.events.find((e) => e.eventId === eventId);
    if (!event) {
      throw new NotFoundException(`Webhook event '${eventId}' not found`);
    }

    const orderRes = await this.db.query<{
      order_id: string;
      event_id: string;
      processed_at: Date;
    }>(
      `SELECT order_id, event_id, processed_at FROM processed_orders WHERE event_id = $1`,
      [eventId],
    );

    const orderRow = orderRes.rows[0];
    return {
      event,
      processedOrder: orderRow
        ? {
            orderId: orderRow.order_id,
            eventId: orderRow.event_id,
            processedAt: orderRow.processed_at.toISOString(),
          }
        : null,
    };
  }

  async manualRetry(eventId: string): Promise<{
    eventId: string;
    status: WebhookStatus;
    attemptCount: number;
    maxAttempts: number;
  }> {
    const updated = await this.db.query<{
      event_id: string;
      status: WebhookStatus;
      attempt_count: number;
      max_attempts: number;
    }>(
      `
      UPDATE webhook_events
      SET
        status = 'pending',
        max_attempts = attempt_count + $1,
        next_run_at = NOW(),
        last_error = NULL,
        updated_at = NOW()
      WHERE event_id = $2 AND status = 'failed'
      RETURNING event_id, status, attempt_count, max_attempts
      `,
      [this.config.maxAttempts, eventId],
    );

    if ((updated.rowCount ?? 0) === 0) {
      const existing = await this.db.query<{ status: WebhookStatus }>(
        `SELECT status FROM webhook_events WHERE event_id = $1`,
        [eventId],
      );
      if ((existing.rowCount ?? 0) === 0) {
        throw new NotFoundException(`Webhook event '${eventId}' not found`);
      }
      throw new ConflictException(
        `Only permanently failed events can be manually retried (current status: '${existing.rows[0].status}')`,
      );
    }

    await this.db.notify(WEBHOOK_EVENTS_CHANNEL);

    const row = updated.rows[0];
    return {
      eventId: row.event_id,
      status: row.status,
      attemptCount: row.attempt_count,
      maxAttempts: row.max_attempts,
    };
  }

  async listProcessedOrders(limit = 100): Promise<{
    count: number;
    orders: Array<{
      orderId: string;
      eventId: string;
      processedAt: string;
    }>;
  }> {
    const safeLimit = Math.min(Math.max(limit, 1), 1000);
    const [countRes, rowsRes] = await Promise.all([
      this.db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM processed_orders`,
      ),
      this.db.query<{
        order_id: string;
        event_id: string;
        processed_at: Date;
      }>(
        `SELECT order_id, event_id, processed_at FROM processed_orders ORDER BY processed_at DESC LIMIT $1`,
        [safeLimit],
      ),
    ]);

    return {
      count: Number.parseInt(countRes.rows[0]?.count ?? '0', 10),
      orders: rowsRes.rows.map((r) => ({
        orderId: r.order_id,
        eventId: r.event_id,
        processedAt: r.processed_at.toISOString(),
      })),
    };
  }
}
