const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_RECORD_KEYS.has(key);
}

export function assertValidAddonId(addonId: unknown): asserts addonId is string {
  if (
    typeof addonId !== 'string' ||
    addonId.trim().length === 0 ||
    !isSafeRecordKey(addonId) ||
    !isSafeRecordKey(addonId.trim())
  ) {
    throw new Error('Invalid addonId');
  }
}

export function assertValidGameKey(gameKey: unknown): asserts gameKey is string {
  if (
    typeof gameKey !== 'string' ||
    gameKey.trim().length === 0 ||
    !isSafeRecordKey(gameKey) ||
    !isSafeRecordKey(gameKey.trim())
  ) {
    throw new Error('Invalid gameKey');
  }
}
