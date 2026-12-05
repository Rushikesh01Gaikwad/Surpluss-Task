import { executeSimulation } from '../../src/worker/simulation';

describe('executeSimulation', () => {
  it('succeeds when simulate is absent or ok', async () => {
    await expect(executeSimulation(undefined, 1)).resolves.toBeUndefined();
    await expect(executeSimulation('ok', 1)).resolves.toBeUndefined();
  });

  it('honours fail_then_succeed:N based on attempt number', async () => {
    await expect(executeSimulation('fail_then_succeed:2', 1)).rejects.toThrow(
      /attempt 1/,
    );
    await expect(executeSimulation('fail_then_succeed:2', 2)).rejects.toThrow(
      /attempt 2/,
    );
    await expect(
      executeSimulation('fail_then_succeed:2', 3),
    ).resolves.toBeUndefined();
    await expect(
      executeSimulation('fail_then_succeed:0', 1),
    ).resolves.toBeUndefined();
  });

  it('always fails for always_fail regardless of attempt number', async () => {
    await expect(executeSimulation('always_fail', 1)).rejects.toThrow(
      /always_fail/,
    );
    await expect(executeSimulation('always_fail', 99)).rejects.toThrow(
      /always_fail/,
    );
  });

  it('delays for slow:N seconds and supports abort signals', async () => {
    const start = Date.now();
    await expect(executeSimulation('slow:0.06', 1)).resolves.toBeUndefined();
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('lease lost')), 25);
    await expect(
      executeSimulation('slow:5', 1, controller.signal),
    ).rejects.toThrow(/lease lost/);
  });

  it('rejects malformed or unknown simulate directives', async () => {
    await expect(
      executeSimulation('fail_then_succeed:-1', 1),
    ).rejects.toThrow(/Invalid simulate/);
    await expect(executeSimulation('unknown_mode', 1)).rejects.toThrow(
      /Unknown simulate/,
    );
  });
});
