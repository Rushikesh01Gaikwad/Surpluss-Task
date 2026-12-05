import { calculateBackoffMs } from '../../src/worker/backoff';

describe('calculateBackoffMs', () => {
  it('grows exponentially by attempt number and caps at maxDelayMs', () => {
    expect(calculateBackoffMs(1, 1000, 10000, 0, () => 0)).toBe(1000);
    expect(calculateBackoffMs(2, 1000, 10000, 0, () => 0)).toBe(2000);
    expect(calculateBackoffMs(3, 1000, 10000, 0, () => 0)).toBe(4000);
    expect(calculateBackoffMs(4, 1000, 10000, 0, () => 0)).toBe(8000);
    expect(calculateBackoffMs(5, 1000, 10000, 0, () => 0)).toBe(10000);
  });

  it('adds bounded positive jitter without exceeding maxDelayMs', () => {
    expect(calculateBackoffMs(1, 1000, 10000, 0.2, () => 0.5)).toBe(1100);
    expect(calculateBackoffMs(5, 1000, 10000, 0.2, () => 0.99)).toBe(10000);
  });
});
