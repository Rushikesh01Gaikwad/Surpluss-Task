import * as os from 'os';

export interface AppConfig {
  databaseUrl: string;
  apiPort: number;
  workerId: string;
  maxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  workerPollIntervalMs: number;
  workerConcurrency: number;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  return {
    databaseUrl:
      process.env.DATABASE_URL ||
      'postgresql://postgres:postgres@localhost:5432/webhooks',
    apiPort: parsePositiveInt(process.env.API_PORT, 3001),
    workerId:
      process.env.WORKER_ID || `${os.hostname()}-${process.pid}`,
    maxAttempts: parsePositiveInt(process.env.MAX_ATTEMPTS, 5),
    retryBaseDelayMs: parsePositiveInt(process.env.RETRY_BASE_DELAY_MS, 1000),
    retryMaxDelayMs: parsePositiveInt(process.env.RETRY_MAX_DELAY_MS, 30000),
    leaseDurationMs: parsePositiveInt(process.env.LEASE_DURATION_MS, 10000),
    heartbeatIntervalMs: parsePositiveInt(
      process.env.HEARTBEAT_INTERVAL_MS,
      2500,
    ),
    workerPollIntervalMs: parsePositiveInt(
      process.env.WORKER_POLL_INTERVAL_MS,
      500,
    ),
    workerConcurrency: parsePositiveInt(process.env.WORKER_CONCURRENCY, 5),
  };
}
