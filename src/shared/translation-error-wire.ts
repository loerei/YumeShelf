import type { TranslationErrorCode } from '@yumeshelf/translator/types';

export const TRANSLATION_ERROR_WIRE_PREFIX = '[YUMESHELF_TRANSLATION_ERROR]';

export const VALID_TRANSLATION_ERROR_CODES: ReadonlySet<TranslationErrorCode> = new Set<TranslationErrorCode>([
  'AUTH_FAILED',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'INVALID_ENDPOINT',
  'INVALID_RESPONSE',
  'TIMEOUT',
  'NETWORK_ERROR',
  'UPSTREAM_ERROR',
  'ABORTED',
  'MODEL_MISSING',
  'WORKER_CRASHED',
]);

export interface ParsedTranslationIpcError {
  readonly code: TranslationErrorCode;
  readonly message: string;
  readonly missingPairs?: readonly string[];
}

export function encodeTranslationIpcError(
  code: TranslationErrorCode,
  message: string,
  missingPairs?: readonly string[]
): string {
  const payload: {
    code: TranslationErrorCode;
    message: string;
    missingPairs?: string[];
  } = {
    code,
    message,
    ...(missingPairs !== undefined ? { missingPairs: [...missingPairs] } : {}),
  };
  return `${TRANSLATION_ERROR_WIRE_PREFIX}${JSON.stringify(payload)}`;
}

function extractRawErrorMessage(err: unknown): string | null {
  if (typeof err === 'string') {
    return err;
  }
  if (err instanceof Error) {
    return err.message;
  }
  if (err !== null && typeof err === 'object' && 'message' in err) {
    const maybeMessage = (err as { message?: unknown }).message;
    if (typeof maybeMessage === 'string') {
      return maybeMessage;
    }
  }
  return null;
}

export function parseTranslationIpcError(err: unknown): ParsedTranslationIpcError | null {
  const raw = extractRawErrorMessage(err);
  if (raw === null) {
    return null;
  }

  const markerIndex = raw.indexOf(TRANSLATION_ERROR_WIRE_PREFIX);
  if (markerIndex === -1) {
    return null;
  }

  const jsonSlice = raw.slice(markerIndex + TRANSLATION_ERROR_WIRE_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSlice);
  } catch {
    return null;
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (
    typeof record.code !== 'string' ||
    !VALID_TRANSLATION_ERROR_CODES.has(record.code as TranslationErrorCode)
  ) {
    return null;
  }

  if (typeof record.message !== 'string') {
    return null;
  }

  let missingPairs: readonly string[] | undefined;
  if (record.missingPairs !== undefined) {
    if (
      !Array.isArray(record.missingPairs) ||
      !record.missingPairs.every((item): item is string => typeof item === 'string')
    ) {
      return null;
    }
    missingPairs = [...record.missingPairs];
  }

  return {
    code: record.code as TranslationErrorCode,
    message: record.message,
    ...(missingPairs !== undefined ? { missingPairs } : {}),
  };
}
