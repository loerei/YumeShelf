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

type SanitizeFrame =
  | { kind: 'array'; source: unknown[]; target: unknown[]; index: number }
  | { kind: 'set'; iterator: IterableIterator<unknown>; target: Set<unknown> }
  | { kind: 'object'; source: Record<string, unknown>; target: Record<string, unknown>; keys: string[]; index: number };

function createSanitizeFrame(source: object, visited: Map<object, unknown>): { target: unknown; frame: SanitizeFrame } {
  if (Array.isArray(source)) {
    const target = new Array<unknown>(source.length);
    visited.set(source, target);
    return { target, frame: { kind: 'array', source, target, index: 0 } };
  }
  if (source instanceof Set) {
    const target = new Set<unknown>();
    visited.set(source, target);
    return { target, frame: { kind: 'set', iterator: source.values(), target } };
  }
  const target: Record<string, unknown> = {};
  visited.set(source, target);
  return {
    target,
    frame: {
      kind: 'object',
      source: source as Record<string, unknown>,
      target,
      keys: Object.keys(source),
      index: 0,
    },
  };
}

/**
 * Iteratively sanitizes any object or array in left-to-right depth-first order,
 * removing dangerous prototype keys (__proto__, constructor, prototype),
 * preserving sparse array holes, and reusing targets for cyclic/shared references
 * without risking call-stack overflow on deeply nested payloads.
 */
export function sanitizeDeep<T = any>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }

  const visited = new Map<object, unknown>();
  const initial = createSanitizeFrame(val as object, visited);
  const stack: SanitizeFrame[] = [initial.frame];

  const resolveChild = (child: unknown): unknown => {
    if (child === null || child === undefined || typeof child !== 'object') {
      return child;
    }
    const existing = visited.get(child);
    if (existing !== undefined) {
      return existing;
    }
    const next = createSanitizeFrame(child, visited);
    stack.push(next.frame);
    return next.target;
  };

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];

    if (frame.kind === 'array') {
      if (frame.index >= frame.source.length) {
        stack.pop();
        continue;
      }
      const idx = frame.index;
      frame.index += 1;
      if (!(idx in frame.source)) {
        continue;
      }
      frame.target[idx] = resolveChild(frame.source[idx]);
      continue;
    }

    if (frame.kind === 'set') {
      const nextItem = frame.iterator.next();
      if (nextItem.done) {
        stack.pop();
        continue;
      }
      frame.target.add(resolveChild(nextItem.value));
      continue;
    }

    if (frame.index >= frame.keys.length) {
      stack.pop();
      continue;
    }
    const key = frame.keys[frame.index];
    frame.index += 1;
    if (isDangerousKey(key)) {
      continue;
    }
    frame.target[key] = resolveChild(frame.source[key]);
  }

  return initial.target as T;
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
