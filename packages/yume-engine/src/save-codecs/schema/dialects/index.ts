import type { EngineLogger, JsonSchemaDialect } from '../../../types.js';
import { safeLog } from '../../safe-log.js';
import { isPlainObject } from '../../sanitize.js';
import { GenericJsonDialect } from './generic-json-dialect.js';
import { FungusTypedVariablesDialect } from './fungus-typed-variables.js';

export { FungusTypedVariablesDialect, GenericJsonDialect };

export const JSON_SCHEMA_DIALECTS: readonly JsonSchemaDialect[] = Object.freeze([
  FungusTypedVariablesDialect,
  GenericJsonDialect,
]);

export function readSafeDialectId(dialect: unknown): string | undefined {
  if (dialect === null || (typeof dialect !== 'object' && typeof dialect !== 'function')) {
    return undefined;
  }
  try {
    const rawId = (dialect as { id?: unknown }).id;
    return typeof rawId === 'string' && rawId ? rawId : undefined;
  } catch {
    return undefined;
  }
}

export function resolveJsonSchemaDialect(
  root: unknown,
  dialects?: readonly JsonSchemaDialect[],
  logger?: EngineLogger
): JsonSchemaDialect {
  if (!isPlainObject(root)) {
    return GenericJsonDialect;
  }
  if (dialects !== undefined && !Array.isArray(dialects) && logger) {
    safeLog(
      logger,
      'warn',
      '[resolveJsonSchemaDialect] Ignoring non-array dialects; falling back to default dialects',
      { rawType: dialects === null ? 'null' : typeof dialects }
    );
  }
  const candidates: readonly JsonSchemaDialect[] = Array.isArray(dialects)
    ? dialects
    : JSON_SCHEMA_DIALECTS;
  const initialLen = candidates.length;
  for (let i = 0; i < initialLen && i < candidates.length; i += 1) {
    if (!Object.hasOwn(candidates, i)) {
      if (logger) {
        safeLog(
          logger,
          'warn',
          '[resolveJsonSchemaDialect] Skipping malformed dialect candidate',
          {
            index: i,
            candidateType: 'hole',
            hasMatch: false,
            hasExtract: false,
            hasApplyDelta: false,
          }
        );
      }
      continue;
    }
    const dialect = candidates[i];
    const isObjLike =
      dialect !== null && (typeof dialect === 'object' || typeof dialect === 'function');
    const hasMatch = isObjLike && typeof dialect.match === 'function';
    const hasExtract = isObjLike && typeof dialect.extract === 'function';
    const hasApplyDelta = isObjLike && typeof dialect.applyDelta === 'function';
    if (!hasMatch || !hasExtract || !hasApplyDelta) {
      if (logger) {
        const dialectId = readSafeDialectId(dialect);
        safeLog(
          logger,
          'warn',
          '[resolveJsonSchemaDialect] Skipping malformed dialect candidate',
          {
            index: i,
            candidateType:
              dialect === null
                ? 'null'
                : Array.isArray(dialect)
                  ? 'array'
                  : typeof dialect,
            ...(dialectId ? { dialectId } : {}),
            hasMatch,
            hasExtract,
            hasApplyDelta,
          }
        );
      }
      continue;
    }
    if (dialect.match(root)) {
      return dialect;
    }
  }
  return GenericJsonDialect;
}
