import { TranslationError, redactErrorCause } from './errors.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_PER_ATTEMPT_TIMEOUT_MS = 20_000;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

export interface RetryDeps {
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Monotonic clock (ms) used strictly for deadline checks and elapsed durations. Defaults to `() => performance.now()`. */
  readonly now?: () => number;
  /** Wall-clock UTC epoch (ms) used strictly for RFC 7231 HTTP-date `Retry-After` deltas. Defaults to `Date.now`. */
  readonly wallNow?: () => number;
  readonly random?: () => number;
}

export interface FetchWithRetryOptions {
  readonly fetchFn?: typeof fetch;
  readonly url: string;
  readonly init?: RequestInit;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly maxRetries429: number;
  readonly maxRetriesTransient: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly perAttemptTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly onRateLimit?: (retryAfterMs: number) => void;
  readonly deps?: RetryDeps;
  readonly secrets?: readonly string[];
}

export interface FetchWithRetryResult {
  readonly status: number;
  readonly headers: Headers;
  readonly bodyText: string;
}

export function parseRetryAfter(header: string | null, wallNow: () => number = Date.now): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const parsedEpochMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedEpochMs)) return null;
  return Math.max(0, parsedEpochMs - wallNow());
}

export function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new TranslationError('ABORTED', 'Translation aborted'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TranslationError('ABORTED', 'Translation aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new TranslationError('INVALID_RESPONSE', `Response body exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let out = '';
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TranslationError('INVALID_RESPONSE', `Response body exceeded ${maxBytes} bytes`);
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

function isRedirectRejectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/redirect/i.test(err.message)) return true;
  if (err.cause instanceof Error && /redirect/i.test(err.cause.message)) return true;
  if (typeof err.cause === 'string' && /redirect/i.test(err.cause)) return true;
  return false;
}

function computeFullJitterDelay(
  baseMs: number,
  maxBackoffMs: number,
  attempt: number,
  random: () => number
): number {
  const ceiling = Math.min(maxBackoffMs, baseMs * Math.pow(2, attempt));
  return Math.floor(random() * ceiling);
}

export async function fetchWithRetry(options: FetchWithRetryOptions): Promise<FetchWithRetryResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const sleep = options.deps?.sleep ?? cancellableSleep;
  const now = options.deps?.now ?? (() => performance.now());
  const wallNow = options.deps?.wallNow ?? Date.now;
  const random = options.deps?.random ?? Math.random;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const perAttemptTimeoutMs = options.perAttemptTimeoutMs ?? DEFAULT_PER_ATTEMPT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const secrets = options.secrets ?? [];
  const { signal, deadlineMs, maxRetries429, maxRetriesTransient, onRateLimit } = options;

  let retries429 = 0;
  let retriesTransient = 0;

  while (true) {
    if (signal.aborted) {
      throw new TranslationError('ABORTED', 'Translation request aborted');
    }

    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) {
      throw new TranslationError('TIMEOUT', 'Translation deadline exceeded');
    }

    const attemptTimeoutMs = Math.min(perAttemptTimeoutMs, remainingMs);
    const attemptController = new AbortController();
    let attemptTimedOut = false;

    const onParentAbort = () => {
      attemptController.abort(signal.reason);
    };

    if (signal.aborted) {
      attemptController.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const attemptTimer = setTimeout(() => {
      attemptTimedOut = true;
      attemptController.abort(new TranslationError('TIMEOUT', 'Translation attempt timed out'));
    }, attemptTimeoutMs);

    let res: Response | undefined;
    try {
      res = await fetchFn(options.url, {
        ...options.init,
        signal: attemptController.signal,
      });

      if (res.type === 'opaqueredirect') {
        await res.body?.cancel().catch(() => {});
        throw new TranslationError('INVALID_ENDPOINT', 'Redirect rejected by translation policy');
      }

      if (res.status === 429) {
        const retryAfterHeader = res.headers.get('retry-after');
        await res.body?.cancel().catch(() => {});
        const parsedRetryAfterMs = parseRetryAfter(retryAfterHeader, wallNow);

        if (retries429 >= maxRetries429) {
          throw new TranslationError('RATE_LIMITED', 'HTTP 429: Too Many Requests (retry cap exhausted)', {
            statusCode: 429,
            ...(parsedRetryAfterMs !== null ? { retryAfterMs: parsedRetryAfterMs } : {}),
          });
        }

        const delayMs =
          parsedRetryAfterMs !== null
            ? parsedRetryAfterMs
            : computeFullJitterDelay(baseBackoffMs, maxBackoffMs, retries429, random);

        if (now() + delayMs >= deadlineMs) {
          throw new TranslationError('RATE_LIMITED', 'HTTP 429: Retry delay exceeds remaining deadline', {
            statusCode: 429,
            retryAfterMs: delayMs,
          });
        }

        onRateLimit?.(delayMs);
        retries429 += 1;
        await sleep(delayMs, signal);
        continue;
      }

      if (res.status >= 500 && res.status <= 599) {
        const status = res.status;
        await res.body?.cancel().catch(() => {});

        if (retriesTransient >= maxRetriesTransient) {
          throw new TranslationError('UPSTREAM_ERROR', `HTTP ${status}: Upstream translation error`, {
            statusCode: status,
          });
        }

        const delayMs = computeFullJitterDelay(baseBackoffMs, maxBackoffMs, retriesTransient, random);
        if (now() + delayMs >= deadlineMs) {
          throw new TranslationError('TIMEOUT', 'Retry delay exceeds remaining deadline', {
            statusCode: status,
          });
        }

        retriesTransient += 1;
        await sleep(delayMs, signal);
        continue;
      }

      const bodyText = await readResponseTextBounded(res, maxResponseBytes, attemptController.signal);
      return {
        status: res.status,
        headers: res.headers,
        bodyText,
      };
    } catch (err) {
      if (signal.aborted) {
        throw new TranslationError('ABORTED', 'Translation request aborted', {
          cause: err,
          secrets,
        });
      }

      if (err instanceof TranslationError) {
        if (
          err.code === 'INVALID_RESPONSE' ||
          err.code === 'INVALID_ENDPOINT' ||
          err.code === 'RATE_LIMITED' ||
          err.code === 'UPSTREAM_ERROR' ||
          err.code === 'ABORTED'
        ) {
          throw err;
        }
      }

      if (isRedirectRejectionError(err)) {
        throw new TranslationError('INVALID_ENDPOINT', 'Redirect rejected by translation policy', {
          cause: err,
          secrets,
        });
      }

      const isTimeout = attemptTimedOut || (err instanceof TranslationError && err.code === 'TIMEOUT');
      if (retriesTransient >= maxRetriesTransient || now() >= deadlineMs) {
        throw new TranslationError(
          isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          isTimeout ? 'Translation request timed out' : 'Network error during translation request',
          {
            cause: redactErrorCause(err, secrets),
            secrets,
          }
        );
      }

      const delayMs = computeFullJitterDelay(baseBackoffMs, maxBackoffMs, retriesTransient, random);
      if (now() + delayMs >= deadlineMs) {
        throw new TranslationError('TIMEOUT', 'Retry delay exceeds remaining deadline', {
          cause: redactErrorCause(err, secrets),
          secrets,
        });
      }

      retriesTransient += 1;
      await sleep(delayMs, signal);
    } finally {
      clearTimeout(attemptTimer);
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}
