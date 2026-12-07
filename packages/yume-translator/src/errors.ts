import type { TranslationErrorCode } from './types.js';

const TRANSLATION_ERROR_BRAND = Symbol.for('@yumeshelf/translator/TranslationError');
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
const MAX_CAUSE_DEPTH = 5;

const SECRET_HEADER_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*)(?:bearer\s+|deepl-auth-key\s+)?[^\s,;'"`]+/gi,
  /(ocp-apim-subscription-key\s*[:=]\s*)[^\s,;'"`]+/gi,
  /(api[-_]?key\s*[:=]\s*)[^\s,;'"`]+/gi,
];

export function redactSecrets(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const pattern of SECRET_HEADER_PATTERNS) {
    out = out.replace(pattern, '$1[REDACTED]');
  }
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export function redactErrorCause(
  err: unknown,
  secrets: readonly string[] = [],
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0
): unknown {
  if (err === null || err === undefined) return err;
  if (typeof err === 'string') return redactSecrets(err, secrets);
  if (typeof err !== 'object') return err;
  if (depth >= MAX_CAUSE_DEPTH) return '[Truncated]';
  if (seen.has(err)) return '[Circular]';
  seen.add(err);

  if (err instanceof Error) {
    const sanitized = new Error(redactSecrets(err.message, secrets));
    sanitized.name = err.name;
    if (typeof err.stack === 'string') {
      sanitized.stack = redactSecrets(err.stack, secrets);
    }
    const maybeCode = (err as { code?: unknown }).code;
    if (typeof maybeCode === 'string') {
      (sanitized as { code?: string }).code = redactSecrets(maybeCode, secrets);
    }
    if ('cause' in err && err.cause !== undefined) {
      (sanitized as { cause?: unknown }).cause = redactErrorCause(err.cause, secrets, seen, depth + 1);
    }
    return sanitized;
  }

  return redactSecrets(String(err), secrets);
}

export interface TranslationErrorOptions {
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly bisectCandidate?: boolean;
  readonly missingPairs?: readonly string[];
  readonly cause?: unknown;
  readonly secrets?: readonly string[];
}

export class TranslationError extends Error {
  readonly [TRANSLATION_ERROR_BRAND] = true;
  readonly code: TranslationErrorCode;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly bisectCandidate?: boolean;
  readonly missingPairs?: readonly string[];

  constructor(code: TranslationErrorCode, message: string, options?: TranslationErrorOptions) {
    const secrets = options?.secrets ?? [];
    const safeMessage = redactSecrets(message, secrets);
    const safeCause =
      options?.cause !== undefined ? redactErrorCause(options.cause, secrets) : undefined;
    super(safeMessage, safeCause !== undefined ? { cause: safeCause } : undefined);
    this.name = 'TranslationError';
    this.code = code;
    this.statusCode = options?.statusCode;
    this.retryAfterMs = options?.retryAfterMs;
    this.bisectCandidate = options?.bisectCandidate;
    this.missingPairs = options?.missingPairs ? [...options.missingPairs] : undefined;
  }

  static [Symbol.hasInstance](instance: unknown): boolean {
    return (
      typeof instance === 'object' &&
      instance !== null &&
      TRANSLATION_ERROR_BRAND in instance
    );
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.statusCode !== undefined ? { statusCode: this.statusCode } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.bisectCandidate !== undefined ? { bisectCandidate: this.bisectCandidate } : {}),
      ...(this.missingPairs !== undefined ? { missingPairs: this.missingPairs } : {}),
    };
  }

  [INSPECT_CUSTOM](): Record<string, unknown> {
    return this.toJSON();
  }
}
