export function buildFetchSignal(
  timeout: number | undefined,
  signal: AbortSignal | null | undefined,
): AbortSignal | undefined {
  if (timeout == null) {
    return signal ?? undefined;
  }

  const timeoutSignal = AbortSignal.timeout(timeout);
  if (!signal) {
    return timeoutSignal;
  }

  return AbortSignal.any([signal, timeoutSignal]);
}
