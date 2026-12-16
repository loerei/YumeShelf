const ADDON_ERROR_BRAND = Symbol.for('@yumeshelf/addons/AddonError');
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

const SENSITIVE_KEY_PATTERN = /^(authorization|token|secret|password|apikey|api_key|cookie)$/i;
const URL_USERINFO_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi;
const MAX_REDACT_DEPTH = 8;

export type AddonErrorCode =
  | 'MANIFEST_INVALID'
  | 'MANIFEST_VERSION_UNSUPPORTED'
  | 'SSRF_BLOCKED'
  | 'REGISTRY_FETCH_FAILED'
  | 'APP_VERSION_INCOMPATIBLE'
  | 'VARIANT_NOT_FOUND'
  | 'CHECKSUM_MISMATCH'
  | 'ARCHIVE_SECURITY_VIOLATION'
  | 'ARCHIVE_LIMIT_EXCEEDED'
  | 'DISK_SPACE_INSUFFICIENT'
  | 'SHIM_FILE_COLLISION'
  | 'PATH_CONTAINMENT_VIOLATION'
  | 'COMPANION_EXEC_BLOCKED'
  | 'TASK_GAME_ACTIVE_CONFLICT'
  | 'GAME_LAUNCH_TASK_CONFLICT'
  | 'TASK_ACTION_NOT_FOUND'
  | 'TASK_INVALID_INPUT'
  | 'TASK_QUEUE_FULL'
  | 'TASK_EXEC_BLOCKED'
  | 'CREDENTIAL_MISSING'
  | 'CREDENTIAL_INVALID_KEY'
  | 'ADDON_CONFIG_INVALID'
  | 'EXTERNAL_EXECUTABLE_INVALID'
  | 'EXTERNAL_EXECUTABLE_MISSING';

function redactString(value: string): string {
  return value.replace(URL_USERINFO_PATTERN, '$1[REDACTED]@');
}

function sanitizeValue(value: unknown, seen: Set<object>, depth: number): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return '[Truncated]';
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeValue(entry, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export class AddonError extends Error {
  readonly [ADDON_ERROR_BRAND] = true;

  constructor(
    public readonly code: AddonErrorCode,
    message: string,
    public readonly details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'AddonError';
  }

  toJSON(): Record<string, unknown> {
    const result: Record<string, unknown> = {
      name: this.name,
      code: this.code,
      message: redactString(this.message),
    };
    if (this.details !== undefined) {
      result.details = sanitizeValue(this.details, new Set<object>(), 0);
    }
    return result;
  }

  [INSPECT_CUSTOM](): Record<string, unknown> {
    return this.toJSON();
  }
}

export class ShimFileCollisionError extends AddonError {
  constructor(
    public readonly addonIds: readonly [string, string],
    public readonly collidingPath: string,
    message?: string,
    details?: Readonly<Record<string, unknown>>,
    options?: ErrorOptions
  ) {
    super(
      'SHIM_FILE_COLLISION',
      message ?? `Shim file collision at "${collidingPath}" between "${addonIds[0]}" and "${addonIds[1]}"`,
      details,
      options
    );
    this.name = 'ShimFileCollisionError';
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      addonIds: [...this.addonIds],
      collidingPath: redactString(this.collidingPath),
    };
  }
}

export function isAddonError(value: unknown): value is AddonError {
  if (value instanceof AddonError) {
    return true;
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[ADDON_ERROR_BRAND] === true
  );
}
