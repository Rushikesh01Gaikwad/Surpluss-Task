export function calculateBackoffMs(
  attemptNumber: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterRatio = 0.2,
  randomFn: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, attemptNumber);
  const exponential = Math.min(
    maxDelayMs,
    baseDelayMs * Math.pow(2, safeAttempt - 1),
  );
  const jitter = Math.floor(exponential * jitterRatio * randomFn());
  return Math.min(maxDelayMs, exponential + jitter);
}
