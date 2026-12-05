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

const STATUS_STYLE: Record<
  WebhookStatus | AttemptResult,
  { bg: string; color: string; border: string }
> = {
  pending: { bg: '#fef9c3', color: '#854d0e', border: '#fde047' },
  processing: { bg: '#dbeafe', color: '#1d4ed8', border: '#93c5fd' },
  running: { bg: '#dbeafe', color: '#1d4ed8', border: '#93c5fd' },
  completed: { bg: '#dcfce7', color: '#15803d', border: '#86efac' },
  succeeded: { bg: '#dcfce7', color: '#15803d', border: '#86efac' },
  failed: { bg: '#fee2e2', color: '#b91c1c', border: '#fca5a5' },
  crashed: { bg: '#f3e8ff', color: '#7e22ce', border: '#d8b4fe' },
};

function formatTime(value: string | null): string {
  if (!value) return '-';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleTimeString();
}

function formatDuration(start: string, end: string | null): string {
  if (!end) return 'running';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms)) return '-';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function StatusBadge({ status }: { status: WebhookStatus | AttemptResult }) {
  const s = STATUS_STYLE[status];
  return (
    <span
      className="badge"
      style={{ background: s.bg, color: s.color, borderColor: s.border }}
    >
      <span className="badge-dot" />
      {status}
    </span>
  );
}

function AttemptHistory({
  eventId,
  attempts,
}: {
  eventId: string;
  attempts: ProcessingAttempt[];
}) {
  return (
    <div className="history-panel">
      <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
        Attempt History for <code>{eventId}</code>
      </div>
      {attempts.length === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--text-subtle)' }}>
          No processing attempts recorded yet.
        </div>
      ) : (
        <table className="history-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Worker</th>
              <th>Result</th>
              <th>Started</th>
              <th>Finished</th>
              <th>Duration</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((att) => (
              <tr key={att.id}>
                <td>#{att.attemptNumber}</td>
                <td>
                  <code>{att.workerId}</code>
                </td>
                <td>
                  <StatusBadge status={att.result} />
                </td>
                <td>{formatTime(att.startedAt)}</td>
                <td>{formatTime(att.finishedAt)}</td>
                <td>{formatDuration(att.startedAt, att.finishedAt)}</td>
                <td
                  style={{
                    color: att.errorMessage ? '#b91c1c' : 'var(--text-subtle)',
                  }}
                >
                  {att.errorMessage || '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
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
    const order =
      newOrderId.trim() || `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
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
      setSendFeedback(`Accepted ${id} (duplicate=${String(body.duplicate)})`);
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

  const kpiCards = [
    {
      label: 'Total Events',
      value: summary.total,
      sub: 'Unique ingested webhooks',
      accent: '#334155',
    },
    {
      label: 'Pending',
      value: summary.pending,
      sub: 'Queued / waiting retry',
      accent: '#eab308',
    },
    {
      label: 'Processing',
      value: summary.processing,
      sub: 'Active worker leases',
      accent: '#2563eb',
    },
    {
      label: 'Completed',
      value: summary.completed,
      sub: 'Finished cleanly',
      accent: '#16a34a',
    },
    {
      label: 'Failed',
      value: summary.failed,
      sub: 'Needs manual retry',
      accent: '#dc2626',
    },
    {
      label: 'Processed Orders',
      value: summary.processedOrdersCount,
      sub: 'Rows in processed_orders',
      accent: '#7c3aed',
    },
  ];

  return (
    <main className="ops-shell">
      <header className="ops-header">
        <div>
          <h1>Reliable Webhook Processor</h1>
          <p>
            Live webhook ingestion, concurrent worker leases, attempt history,
            and manual retry
          </p>
        </div>

        <div className="ops-header-actions">
          <label className="live-pill">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              style={{ display: 'none' }}
            />
            <span className={`live-dot ${autoRefresh ? '' : 'paused'}`} />
            {autoRefresh ? 'Live (2s)' : 'Paused'}
          </label>
          <button
            type="button"
            className="btn"
            onClick={() => void fetchEvents()}
            disabled={loading}
          >
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>

      {/* Summary KPI Cards */}
      <section className="kpi-grid">
        {kpiCards.map((card) => (
          <div
            key={card.label}
            className="kpi-card"
            style={{ ['--accent' as string]: card.accent }}
          >
            <div className="kpi-label">{card.label}</div>
            <div className="kpi-value">{card.value}</div>
            <div className="kpi-sub">{card.sub}</div>
          </div>
        ))}
      </section>

      {/* Quick Send Webhook Panel */}
      <section className="panel send-panel">
        <form onSubmit={handleSendTestEvent} className="send-form">
          <strong style={{ fontSize: 13.5, marginRight: 4 }}>
            Send Webhook
          </strong>
          <input
            type="text"
            className="input"
            placeholder="eventId (auto if blank)"
            value={newEventId}
            onChange={(e) => setNewEventId(e.target.value)}
            style={{ width: 185 }}
          />
          <input
            type="text"
            className="input"
            placeholder="orderId (auto if blank)"
            value={newOrderId}
            onChange={(e) => setNewOrderId(e.target.value)}
            style={{ width: 170 }}
          />
          <input
            type="text"
            className="input"
            placeholder="simulate (ok, slow:5, fail_then_succeed:2, always_fail)"
            value={newSimulate}
            onChange={(e) => setNewSimulate(e.target.value)}
            style={{ width: 250 }}
          />
          <button type="submit" className="btn btn-primary" disabled={sending}>
            {sending ? 'Sending...' : 'POST /webhooks'}
          </button>
          {sendFeedback && (
            <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
              {sendFeedback}
            </span>
          )}
        </form>
      </section>

      {/* Filters */}
      <section className="toolbar">
        <div className="segmented">
          {(['all', 'pending', 'processing', 'completed', 'failed'] as const).map(
            (status) => (
              <button
                key={status}
                type="button"
                className={`seg-btn ${statusFilter === status ? 'active' : ''}`}
                onClick={() => setStatusFilter(status)}
              >
                {status}
              </button>
            ),
          )}
        </div>

        <input
          type="text"
          className="input"
          placeholder="Filter by eventId or orderId..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ width: 260 }}
        />
      </section>

      {error && (
        <div className="error-box" style={{ marginBottom: 14 }}>
          {error}
        </div>
      )}

      {events.length === 0 ? (
        <div
          className="panel"
          style={{
            padding: 36,
            textAlign: 'center',
            color: 'var(--text-subtle)',
            fontSize: 14,
          }}
        >
          No webhook events found. Use the form above to send a test event.
        </div>
      ) : (
        <div className="panel table-wrap">
          <table className="ops-table">
            <thead>
              <tr>
                <th>Event</th>
                <th>Order</th>
                <th>State &amp; Worker</th>
                <th>Attempts</th>
                <th>Error</th>
                <th>Timestamps</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev) => {
                const isExpanded = !!expandedIds[ev.eventId];
                const pct = Math.min(
                  100,
                  Math.round(
                    (ev.attemptCount / Math.max(1, ev.maxAttempts)) * 100,
                  ),
                );
                const fillColor =
                  ev.status === 'completed'
                    ? '#16a34a'
                    : ev.status === 'failed'
                      ? '#dc2626'
                      : '#2563eb';
                return (
                  <React.Fragment key={ev.eventId}>
                    <tr className="event-row">
                      <td>
                        <div>
                          <code>{ev.eventId}</code>
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--text-subtle)',
                            marginTop: 3,
                          }}
                        >
                          {ev.type}
                        </div>
                      </td>
                      <td>
                        <code>{ev.orderId}</code>
                      </td>
                      <td>
                        <StatusBadge status={ev.status} />
                        {ev.lockedBy && (
                          <div
                            style={{
                              fontSize: 12,
                              color: 'var(--text-muted)',
                              marginTop: 5,
                            }}
                          >
                            worker: <code>{ev.lockedBy}</code>
                          </div>
                        )}
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>
                          {ev.attemptCount} / {ev.maxAttempts}
                        </div>
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{ width: `${pct}%`, background: fillColor }}
                          />
                        </div>
                        <div style={{ marginTop: 6 }}>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => toggleExpanded(ev.eventId)}
                          >
                            {isExpanded
                              ? `Hide history (${ev.attempts.length})`
                              : `Show history (${ev.attempts.length})`}
                          </button>
                        </div>
                      </td>
                      <td style={{ maxWidth: 260 }}>
                        {ev.lastError ? (
                          <div className="error-box">{ev.lastError}</div>
                        ) : (
                          <span style={{ color: 'var(--text-subtle)' }}>-</span>
                        )}
                      </td>
                      <td
                        style={{
                          fontSize: 12,
                          color: 'var(--text-muted)',
                          whiteSpace: 'nowrap',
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
                      <td>
                        {ev.status === 'failed' ? (
                          <button
                            type="button"
                            className="btn btn-danger-outline"
                            onClick={() => void handleManualRetry(ev.eventId)}
                            disabled={retryingId === ev.eventId}
                          >
                            {retryingId === ev.eventId
                              ? 'Retrying...'
                              : 'Manual Retry'}
                          </button>
                        ) : (
                          <span style={{ color: 'var(--text-subtle)' }}>-</span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td
                          colSpan={7}
                          style={{
                            padding: '10px 16px',
                            background: 'var(--surface-muted)',
                          }}
                        >
                          <AttemptHistory
                            eventId={ev.eventId}
                            attempts={ev.attempts}
                          />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
