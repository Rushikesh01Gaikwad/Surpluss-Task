export async function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (ms <= 0) {
    return;
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Operation aborted');
  }

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error('Operation aborted'),
      );
    };

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function executeSimulation(
  simulate: unknown,
  attemptNumber: number,
  signal?: AbortSignal,
): Promise<void> {
  if (simulate === undefined || simulate === null || simulate === '' || simulate === 'ok') {
    return;
  }

  if (typeof simulate !== 'string') {
    throw new Error(`Invalid simulate value type: ${typeof simulate}`);
  }

  const trimmed = simulate.trim();
  if (trimmed === 'ok') {
    return;
  }

  if (trimmed === 'always_fail') {
    throw new Error(
      `Simulated permanent failure (always_fail) on attempt ${attemptNumber}`,
    );
  }

  if (trimmed.startsWith('fail_then_succeed:')) {
    const countRaw = trimmed.slice('fail_then_succeed:'.length);
    const failCount = Number.parseInt(countRaw, 10);
    if (!/^\d+$/.test(countRaw) || !Number.isFinite(failCount) || failCount < 0) {
      throw new Error(`Invalid simulate directive: '${trimmed}'`);
    }
    if (attemptNumber <= failCount) {
      throw new Error(
        `Simulated temporary failure (fail_then_succeed:${failCount}) on attempt ${attemptNumber}`,
      );
    }
    return;
  }

  if (trimmed.startsWith('slow:')) {
    const secondsRaw = trimmed.slice('slow:'.length);
    const seconds = Number.parseFloat(secondsRaw);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`Invalid simulate directive: '${trimmed}'`);
    }
    await sleepWithAbort(Math.round(seconds * 1000), signal);
    return;
  }

  throw new Error(`Unknown simulate directive: '${trimmed}'`);
}
