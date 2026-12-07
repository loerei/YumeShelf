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
 * Iteratively sanitizes any object or array by removing dangerous prototype keys
 * (__proto__, constructor, prototype) and returning clean data structures
 * without risking call-stack overflow on deeply nested payloads.
 */
export function sanitizeDeep<T = any>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }

  const createContainer = (node: object): unknown => {
    if (Array.isArray(node)) return new Array(node.length);
    if (node instanceof Set) return new Set();
    return {};
  };

  const root = createContainer(val as object);
  const stack: Array<{ source: object; target: unknown }> = [{ source: val as object, target: root }];

  while (stack.length > 0) {
    const { source, target } = stack.pop()!;

    if (Array.isArray(source)) {
      const targetArr = target as unknown[];
      for (let i = 0; i < source.length; i += 1) {
        const item = source[i];
        if (item !== null && item !== undefined && typeof item === 'object') {
          const childTarget = createContainer(item);
          targetArr[i] = childTarget;
          stack.push({ source: item, target: childTarget });
        } else {
          targetArr[i] = item;
        }
      }
      continue;
    }

    if (source instanceof Set) {
      const targetSet = target as Set<unknown>;
      for (const item of source) {
        if (item !== null && item !== undefined && typeof item === 'object') {
          const childTarget = createContainer(item);
          targetSet.add(childTarget);
          stack.push({ source: item, target: childTarget });
        } else {
          targetSet.add(item);
        }
      }
      continue;
    }

    const targetObj = target as Record<string, unknown>;
    for (const [key, propVal] of Object.entries(source)) {
      if (isDangerousKey(key)) {
        continue;
      }
      if (propVal !== null && propVal !== undefined && typeof propVal === 'object') {
        const childTarget = createContainer(propVal);
        targetObj[key] = childTarget;
        stack.push({ source: propVal, target: childTarget });
      } else {
        targetObj[key] = propVal;
      }
    }
  }

  return root as T;
}

/**
 * Safely parses a JSON string, stripping dangerous prototype keys from all levels.
 * Avoids JSON.parse's recursive reviver path, which can overflow V8's C++ stack on
 * deeply nested payloads (e.g. depth >= 1500 on Node 26 / V8 14.6).
 */
export function safeJsonParse(text: string): any {
  const parsed = JSON.parse(text);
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
