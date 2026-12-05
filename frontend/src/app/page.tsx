'use client';

import React, { useCallback, useEffect, useState } from 'react';

type WebhookStatus = 'pending' | 'processing' | 'completed' | 'failed';
type AttemptResult = 'running' | 'succeeded' | 'failed' | 'crashed';

interface ProcessingAttempt {
  id: string;
  eventId: string;
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  errorMessage: string | null;
}

interface WebhookEvent {
  id: string;
  eventId: string;
  type: string;
  orderId: string;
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
  attempts: ProcessingAttempt[];
}

interface Summary {
  total: number;
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  processedOrdersCount: number;
}

const STATUS_BADGE: Record<
  WebhookStatus | AttemptResult,
  { bg: string; color: string; border: string }
> = {
  pending: { bg: '#fff8c5', color: '#7d4e00', border: '#d4a72c' },
  processing: { bg: '#ddf4ff', color: '#0969da', border: '#54aeff' },
  running: { bg: '#ddf4ff', color: '#0969da', border: '#54aeff' },
  completed: { bg: '#dafbe1', color: '#116329', border: '#4ac26b' },
  succeeded: { bg: '#dafbe1', color: '#116329', border: '#4ac26b' },
  failed: { bg: '#ffebe9', color: '#cf222e', border: '#ff8182' },
  crashed: { bg: '#fbefff', color: '#8250df', border: '#c297ff' },
};

function formatTime(value: string | null): string {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleTimeString();
}

function formatDuration(start: string, end: string | null): string {
  if (!end) return 'in progress';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms)) return '-';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export default function OperationsPage() {
  const [summary, setSummary] = useState<Summary>({
    total: 0,
    pending: 0,
    processing: 0,
    completed: 0,
    failed: 0,
    processedOrdersCount: 0,
  });
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [search, setSearch] = useState<string>('');
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  // Quick test event form
  const [newEventId, setNewEventId] = useState<string>('');
  const [newOrderId, setNewOrderId] = useState<string>('');
  const [newSimulate, setNewSimulate] = useState<string>('ok');
  const [sending, setSending] = useState<boolean>(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);

  const fetchEvents = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: '200' });
      if (statusFilter !== 'all') {
        params.set('status', statusFilter);
      }
      if (search.trim()) {
        params.set('search', search.trim());
      }
      const res = await fetch(`/api/webhooks?${params.toString()}`, {
        cache: 'no-store',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        summary: Summary;
        events: WebhookEvent[];
      };
      setSummary(data.summary);
      setEvents(data.events);
      setError(null);
    } catch (err) {
      setError(`Failed to load events: ${(err as Error).message}`);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, search]);

  useEffect(() => {
    void fetchEvents();
  }, [fetchEvents]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      void fetchEvents();
    }, 2000);
    return () => clearInterval(timer);
  }, [autoRefresh, fetchEvents]);

  const handleManualRetry = async (eventId: string) => {
    setRetryingId(eventId);
    try {
      const res = await fetch(
        `/api/webhooks/${encodeURIComponent(eventId)}/retry`,
        { method: 'POST' },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || `HTTP ${res.status}`);
      }
      await fetchEvents();
    } catch (err) {
      setError(`Manual retry failed for ${eventId}: ${(err as Error).message}`);
    } finally {
      setRetryingId(null);
    }
  };

  const handleSendTestEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    setSending(true);
    setSendFeedback(null);
    const id = newEventId.trim() || `evt_${Date.now()}`;
    const order = newOrderId.trim() || `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
    try {
      const res = await fetch('/api/webhooks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          eventId: id,
          type: 'order.created',
          data: {
            orderId: order,
            customerId: 'CUS-UI',
            simulate: newSimulate.trim() || 'ok',
          },
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.message || `HTTP ${res.status}`);
      }
      setSendFeedback(
        `Accepted ${id} (duplicate=${String(body.duplicate)})`,
      );
      setNewEventId('');
      setNewOrderId('');
      await fetchEvents();
    } catch (err) {
      setSendFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setSending(false);
    }
  };

  const toggleExpanded = (eventId: string) => {
    setExpandedIds((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
  };

  return (
    <main style={{ maxWidth: 1200, margin: '0 auto', padding: '24px 16px' }}>
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          marginBottom: 20,
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 24 }}>
            Reliable Webhook Processor — Operations
          </h1>
          <p style={{ margin: '4px 0 0', color: '#57606a', fontSize: 14 }}>
            Live event states, worker leases, attempt history, and manual retry
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <label style={{ fontSize: 14, display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            Auto-refresh (2s)
          </label>
          <button
            type="button"
            onClick={() => void fetchEvents()}
            disabled={loading}
            style={{
              padding: '6px 12px',
              borderRadius: 6,
              border: '1px solid #d0d7de',
              background: '#fff',
              cursor: 'pointer',
            }}
          >
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>

      {/* Summary cards */}
      <section
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: 12,
          marginBottom: 20,
        }}
      >
        {[
          { label: 'Total Events', value: summary.total },
          { label: 'Pending', value: summary.pending },
          { label: 'Processing', value: summary.processing },
          { label: 'Completed', value: summary.completed },
          { label: 'Failed', value: summary.failed },
          { label: 'Processed Orders', value: summary.processedOrdersCount },
        ].map((card) => (
          <div
            key={card.label}
            style={{
              background: '#fff',
              border: '1px solid #d0d7de',
              borderRadius: 8,
              padding: '12px 14px',
            }}
          >
            <div style={{ fontSize: 12, color: '#57606a' }}>{card.label}</div>
            <div style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>
              {card.value}
            </div>
          </div>
        ))}
      </section>

      {/* Quick send form */}
      <section
        style={{
          background: '#fff',
          border: '1px solid #d0d7de',
          borderRadius: 8,
          padding: 14,
          marginBottom: 16,
        }}
      >
        <form
          onSubmit={handleSendTestEvent}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 10,
            alignItems: 'center',
          }}
        >
          <strong style={{ fontSize: 14 }}>Send Webhook:</strong>
          <input
            type="text"
            placeholder="eventId (auto if blank)"
            value={newEventId}
            onChange={(e) => setNewEventId(e.target.value)}
            style={{
              padding: '6px 10px',
              border: '1px solid #d0d7de',
              borderRadius: 6,
              width: 190,
            }}
          />
          <input
            type="text"
            placeholder="orderId (auto if blank)"
            value={newOrderId}
            onChange={(e) => setNewOrderId(e.target.value)}
            style={{
              padding: '6px 10px',
              border: '1px solid #d0d7de',
              borderRadius: 6,
              width: 170,
            }}
          />
          <input
            type="text"
            placeholder="simulate (ok, slow:5, fail_then_succeed:2, always_fail)"
            value={newSimulate}
            onChange={(e) => setNewSimulate(e.target.value)}
            style={{
              padding: '6px 10px',
              border: '1px solid #d0d7de',
              borderRadius: 6,
              width: 240,
            }}
          />
          <button
            type="submit"
            disabled={sending}
            style={{
              padding: '6px 14px',
              borderRadius: 6,
              border: '1px solid #0969da',
              background: '#0969da',
              color: '#fff',
              cursor: 'pointer',
              fontWeight: 500,
            }}
          >
            {sending ? 'Sending...' : 'POST /webhooks'}
          </button>
          {sendFeedback && (
            <span style={{ fontSize: 13, color: '#57606a' }}>
              {sendFeedback}
            </span>
          )}
        </form>
      </section>

      {/* Filters */}
      <section
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 10,
          alignItems: 'center',
          marginBottom: 12,
        }}
      >
        {(['all', 'pending', 'processing', 'completed', 'failed'] as const).map(
          (status) => (
            <button
              key={status}
              type="button"
              onClick={() => setStatusFilter(status)}
              style={{
                padding: '5px 12px',
                borderRadius: 6,
                border: '1px solid #d0d7de',
                background: statusFilter === status ? '#1f2328' : '#fff',
                color: statusFilter === status ? '#fff' : '#1f2328',
                cursor: 'pointer',
                fontSize: 13,
                textTransform: 'capitalize',
              }}
            >
              {status}
            </button>
          ),
        )}
        <input
          type="text"
          placeholder="Filter by eventId or orderId..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{
            marginLeft: 'auto',
            padding: '6px 10px',
            border: '1px solid #d0d7de',
            borderRadius: 6,
            width: 250,
          }}
        />
      </section>

      {error && (
        <div
          style={{
            background: '#ffebe9',
            border: '1px solid #ff8182',
            color: '#cf222e',
            padding: '10px 14px',
            borderRadius: 6,
            marginBottom: 12,
            fontSize: 14,
          }}
        >
          {error}
        </div>
      )}

      {/* Events table */}
      <div
        style={{
          background: '#fff',
          border: '1px solid #d0d7de',
          borderRadius: 8,
          overflowX: 'auto',
        }}
      >
        <table
          style={{
            width: '100%',
            borderCollapse: 'collapse',
            fontSize: 14,
          }}
        >
          <thead>
            <tr style={{ background: '#f6f8fa', textAlign: 'left' }}>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Event
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Order
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                State
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Attempts
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Error
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Timestamps
              </th>
              <th style={{ padding: '10px 12px', borderBottom: '1px solid #d0d7de' }}>
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  style={{
                    padding: 24,
                    textAlign: 'center',
                    color: '#57606a',
                  }}
                >
                  No webhook events found.
                </td>
              </tr>
            ) : (
              events.map((ev) => {
                const badge = STATUS_BADGE[ev.status];
                const isExpanded = !!expandedIds[ev.eventId];
                return (
                  <React.Fragment key={ev.eventId}>
                    <tr style={{ borderBottom: '1px solid #eaeef2' }}>
                      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                        <div>
                          <code>{ev.eventId}</code>
                        </div>
                        <div style={{ fontSize: 12, color: '#57606a' }}>
                          {ev.type}
                        </div>
                      </td>
                      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                        <code>{ev.orderId}</code>
                      </td>
                      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '2px 8px',
                            borderRadius: 12,
                            fontSize: 12,
                            fontWeight: 600,
                            background: badge.bg,
                            color: badge.color,
                            border: `1px solid ${badge.border}`,
                          }}
                        >
                          {ev.status}
                        </span>
                        {ev.lockedBy && (
                          <div
                            style={{
                              fontSize: 12,
                              color: '#57606a',
                              marginTop: 4,
                            }}
                          >
                            worker: <code>{ev.lockedBy}</code>
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                        <div>
                          {ev.attemptCount} / {ev.maxAttempts}
                        </div>
                        <button
                          type="button"
                          onClick={() => toggleExpanded(ev.eventId)}
                          style={{
                            marginTop: 4,
                            padding: 0,
                            border: 'none',
                            background: 'none',
                            color: '#0969da',
                            cursor: 'pointer',
                            fontSize: 12,
                          }}
                        >
                          {isExpanded
                            ? `Hide history (${ev.attempts.length})`
                            : `Show history (${ev.attempts.length})`}
                        </button>
                      </td>
                      <td
                        style={{
                          padding: '10px 12px',
                          verticalAlign: 'top',
                          maxWidth: 280,
                          color: ev.lastError ? '#cf222e' : '#57606a',
                          fontSize: 13,
                        }}
                      >
                        {ev.lastError || '-'}
                      </td>
                      <td
                        style={{
                          padding: '10px 12px',
                          verticalAlign: 'top',
                          fontSize: 12,
                          color: '#57606a',
                        }}
                      >
                        <div>created: {formatTime(ev.createdAt)}</div>
                        {ev.status === 'pending' && ev.nextRunAt && (
                          <div>next: {formatTime(ev.nextRunAt)}</div>
                        )}
                        {ev.completedAt && (
                          <div>done: {formatTime(ev.completedAt)}</div>
                        )}
                      </td>
                      <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>
                        {ev.status === 'failed' ? (
                          <button
                            type="button"
                            onClick={() => void handleManualRetry(ev.eventId)}
                            disabled={retryingId === ev.eventId}
                            style={{
                              padding: '5px 10px',
                              borderRadius: 6,
                              border: '1px solid #cf222e',
                              background: '#fff',
                              color: '#cf222e',
                              cursor: 'pointer',
                              fontSize: 12,
                              fontWeight: 600,
                            }}
                          >
                            {retryingId === ev.eventId
                              ? 'Retrying...'
                              : 'Manual Retry'}
                          </button>
                        ) : (
                          <span style={{ fontSize: 12, color: '#57606a' }}>
                            -
                          </span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr style={{ background: '#f9fbfd' }}>
                        <td
                          colSpan={7}
                          style={{
                            padding: '10px 16px',
                            borderBottom: '1px solid #d0d7de',
                          }}
                        >
                          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                            Processing History for <code>{ev.eventId}</code>
                          </div>
                          {ev.attempts.length === 0 ? (
                            <div style={{ fontSize: 12, color: '#57606a' }}>
                              No processing attempts recorded yet.
                            </div>
                          ) : (
                            <table
                              style={{
                                width: '100%',
                                borderCollapse: 'collapse',
                                fontSize: 12,
                              }}
                            >
                              <thead>
                                <tr style={{ textAlign: 'left', color: '#57606a' }}>
                                  <th style={{ padding: '4px 8px' }}>Attempt #</th>
                                  <th style={{ padding: '4px 8px' }}>Worker</th>
                                  <th style={{ padding: '4px 8px' }}>Result</th>
                                  <th style={{ padding: '4px 8px' }}>Started</th>
                                  <th style={{ padding: '4px 8px' }}>Finished</th>
                                  <th style={{ padding: '4px 8px' }}>Duration</th>
                                  <th style={{ padding: '4px 8px' }}>Error</th>
                                </tr>
                              </thead>
                              <tbody>
                                {ev.attempts.map((att) => {
                                  const attBadge = STATUS_BADGE[att.result];
                                  return (
                                    <tr
                                      key={att.id}
                                      style={{ borderTop: '1px solid #eaeef2' }}
                                    >
                                      <td style={{ padding: '5px 8px' }}>
                                        #{att.attemptNumber}
                                      </td>
                                      <td style={{ padding: '5px 8px' }}>
                                        <code>{att.workerId}</code>
                                      </td>
                                      <td style={{ padding: '5px 8px' }}>
                                        <span
                                          style={{
                                            padding: '1px 6px',
                                            borderRadius: 10,
                                            background: attBadge.bg,
                                            color: attBadge.color,
                                            border: `1px solid ${attBadge.border}`,
                                            fontWeight: 600,
                                          }}
                                        >
                                          {att.result}
                                        </span>
                                      </td>
                                      <td style={{ padding: '5px 8px' }}>
                                        {formatTime(att.startedAt)}
                                      </td>
                                      <td style={{ padding: '5px 8px' }}>
                                        {formatTime(att.finishedAt)}
                                      </td>
                                      <td style={{ padding: '5px 8px' }}>
                                        {formatDuration(
                                          att.startedAt,
                                          att.finishedAt,
                                        )}
                                      </td>
                                      <td
                                        style={{
                                          padding: '5px 8px',
                                          color: att.errorMessage
                                            ? '#cf222e'
                                            : '#57606a',
                                        }}
                                      >
                                        {att.errorMessage || '-'}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}
