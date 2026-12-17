export const DANGEROUS_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !DANGEROUS_RECORD_KEYS.has(key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
