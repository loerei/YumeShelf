/**
 * Prototype Pollution Defense & Safe Object Utilities
 */

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Checks whether a given property key is dangerous (can pollute prototypes).
 */
export function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key);
}

/**
 * Creates a plain dictionary object with null prototype to avoid prototype inheritance attacks.
 */
export function createSafeDict<T = any>(): Record<string, T> {
  return Object.create(null);
}

/**
 * Recursively sanitizes any object or array by removing dangerous prototype keys
 * (__proto__, constructor, prototype) and returning clean data structures.
 */
export function sanitizeDeep<T = any>(val: T): T {
  if (val === null || val === undefined) {
    return val;
  }

  if (typeof val !== 'object') {
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((item) => sanitizeDeep(item)) as unknown as T;
  }

  // Handle Set
  if (val instanceof Set) {
    const safeSet = new Set();
    for (const item of val) {
      safeSet.add(sanitizeDeep(item));
    }
    return safeSet as unknown as T;
  }

  // Handle plain objects / records
  const result: Record<string, any> = {};
  for (const [key, propVal] of Object.entries(val)) {
    if (isDangerousKey(key)) {
      continue;
    }
    result[key] = sanitizeDeep(propVal);
  }

  return result as T;
}

/**
 * Safely parses a JSON string, stripping dangerous prototype keys from all levels.
 */
export function safeJsonParse(text: string): any {
  const parsed = JSON.parse(text, (key, value) => {
    if (isDangerousKey(key)) {
      return undefined;
    }
    return value;
  });
  return sanitizeDeep(parsed);
}

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  if (
    val instanceof Set ||
    val instanceof Map ||
    val instanceof Date ||
    val instanceof RegExp ||
    (typeof Buffer !== 'undefined' && Buffer.isBuffer(val))
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  return proto === null || proto === Object.prototype;
}

export function normalizeScalarValue(
  rawVal: unknown,
  targetType: 'number' | 'string' | 'boolean'
): number | string | boolean {
  if (targetType === 'boolean') {
    return Boolean(rawVal);
  }
  if (typeof rawVal === 'number') {
    return Number.isFinite(rawVal) ? (Object.is(rawVal, -0) ? 0 : rawVal) : 0;
  }
  if (typeof rawVal === 'string') {
    return rawVal;
  }
  if (typeof rawVal === 'boolean') {
    return rawVal;
  }
  if (rawVal === null || rawVal === undefined) {
    return targetType === 'string' ? '' : 0;
  }
  return 0;
}

export function inferScalarTargetType(
  existing: unknown,
  fallback: 'number' | 'string' | 'boolean' = 'number'
): 'number' | 'string' | 'boolean' {
  if (typeof existing === 'string') return 'string';
  if (typeof existing === 'boolean') return 'boolean';
  if (typeof existing === 'number') return 'number';
  return fallback;
}
