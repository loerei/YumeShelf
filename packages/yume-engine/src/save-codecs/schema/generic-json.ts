import {
  inferScalarTargetType,
  isDangerousKey,
  isPlainObject,
  normalizeScalarValue,
} from '../sanitize.js';
import { SaveCodecError } from '../errors.js';
import { safeLog } from '../safe-log.js';
import type {
  AddSaveFieldFn,
  EngineLogger,
  GenericJsonDeltaOptions,
  GenericJsonExtractOptions,
} from '../../types.js';

export const GENERIC_JSON_RESERVED_ROOT_KEYS = new Set([
  '$type',
  '_userMappings',
  'int_map',
  'float_map',
  'string_map',
  'bool_map',
  'flag_map',
  'variables',
  'switches',
]);

export const MAX_GENERIC_JSON_DEPTH = 64;
export const MAX_GENERIC_JSON_VISITS = 100_000;

const VALID_TAB_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const CANONICAL_ARRAY_INDEX_REGEX = /^(0|[1-9]\d*)$/;

interface TraversalState {
  visits: number;
}

export type GenericJsonPathSegment =
  | { kind: 'prop'; key: string }
  | { kind: 'index'; index: number };

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function isContainer(val: unknown): val is Record<string, unknown> | unknown[] {
  return Array.isArray(val) || isPlainObject(val);
}

function isScalar(val: unknown): val is number | string | boolean {
  return typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean';
}

export function escapeGenericJsonSegment(segment: string): string {
  return segment.replace(/[\\.\[\]]/g, '\\$&');
}

/**
 * Parses a delimiter-escaped path such as `AccountData.NowMoney`,
 * `SkillTreeList[0].Level`, `[0].BuffId`, or `a\.b.slot\[0\]` into structured segments.
 * Returns null if syntax is malformed or any segment is a dangerous prototype key.
 */
export function parseGenericJsonPath(pathStr: string): GenericJsonPathSegment[] | null {
  if (!pathStr) return null;

  const segments: GenericJsonPathSegment[] = [];
  let i = 0;

  while (i < pathStr.length) {
    const ch = pathStr[i];

    if (ch === '[') {
      const closeIdx = pathStr.indexOf(']', i + 1);
      if (closeIdx === -1) return null;
      const rawIndex = pathStr.slice(i + 1, closeIdx);
      if (!CANONICAL_ARRAY_INDEX_REGEX.test(rawIndex)) return null;
      const index = Number.parseInt(rawIndex, 10);
      if (!Number.isSafeInteger(index)) return null;
      segments.push({ kind: 'index', index });
      i = closeIdx + 1;
      if (i < pathStr.length) {
        if (pathStr[i] === '.') {
          i += 1;
          if (i >= pathStr.length) return null;
        } else if (pathStr[i] !== '[') {
          return null;
        }
      }
      continue;
    }

    if (ch === '.' || ch === ']') {
      return null;
    }

    let prop = '';
    while (i < pathStr.length) {
      const c = pathStr[i];
      if (c === '\\') {
        if (i + 1 >= pathStr.length) return null;
        prop += pathStr[i + 1];
        i += 2;
        continue;
      }
      if (c === '.' || c === '[') {
        break;
      }
      if (c === ']') {
        return null;
      }
      prop += c;
      i += 1;
    }

    if (!prop || isDangerousKey(prop)) return null;
    segments.push({ kind: 'prop', key: prop });

    if (i < pathStr.length && pathStr[i] === '.') {
      i += 1;
      if (i >= pathStr.length) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function incrementVisits(state: TraversalState): void {
  state.visits += 1;
  if (state.visits > MAX_GENERIC_JSON_VISITS) {
    throw new SaveCodecError(
      'Generic JSON schema traversal exceeded maximum node visit limit',
      'PARSE_FAILED'
    );
  }
}

function visitGenericJsonNode(
  node: Record<string, unknown> | unknown[],
  tabId: string,
  keyPrefix: string,
  depth: number,
  state: TraversalState,
  activeStack: WeakSet<object>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  if (shouldCancel?.()) {
    throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
  }
  if (depth > MAX_GENERIC_JSON_DEPTH) {
    throw new SaveCodecError(
      'Generic JSON schema traversal exceeded maximum depth limit',
      'PARSE_FAILED'
    );
  }
  if (activeStack.has(node)) {
    throw new SaveCodecError('Circular reference detected in generic JSON save schema', 'PARSE_FAILED');
  }

  incrementVisits(state);
  activeStack.add(node);
  try {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const childKey = keyPrefix ? `${keyPrefix}[${i}]` : `[${i}]`;
        const childVal = node[i];
        if (isScalar(childVal)) {
          incrementVisits(state);
          const defaultType = inferScalarTargetType(childVal);
          addField(tabId, childKey, childVal, defaultScalarForType(defaultType), defaultType);
        } else if (isContainer(childVal)) {
          visitGenericJsonNode(
            childVal,
            tabId,
            childKey,
            depth + 1,
            state,
            activeStack,
            addField,
            shouldCancel
          );
        }
      }
      return;
    }

    for (const k of Object.keys(node)) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      if (isDangerousKey(k)) continue;

      const escapedKey = escapeGenericJsonSegment(k);
      const childKey = keyPrefix ? `${keyPrefix}.${escapedKey}` : escapedKey;
      const childVal = node[k];

      if (isScalar(childVal)) {
        incrementVisits(state);
        const defaultType = inferScalarTargetType(childVal);
        addField(tabId, childKey, childVal, defaultScalarForType(defaultType), defaultType);
      } else if (isContainer(childVal)) {
        visitGenericJsonNode(
          childVal,
          tabId,
          childKey,
          depth + 1,
          state,
          activeStack,
          addField,
          shouldCancel
        );
      }
    }
  } finally {
    activeStack.delete(node);
  }
}

function extractFlatMap(
  tabId: string,
  collection: Record<string, unknown>,
  defaultScalar: number | string | boolean,
  defaultType: 'number' | 'string' | 'boolean',
  state: TraversalState,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  for (const key of Object.keys(collection)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (key === '@c' || key.startsWith('@') || isDangerousKey(key)) continue;
    incrementVisits(state);
    addField(tabId, key, collection[key], defaultScalar, defaultType);
  }
}

function extractScopedContainer(
  tabId: string,
  container: Record<string, unknown> | unknown[],
  defaultScalar: number | string | boolean,
  defaultType: 'number' | 'string' | 'boolean',
  state: TraversalState,
  activeStack: WeakSet<object>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  if (activeStack.has(container)) {
    throw new SaveCodecError('Circular reference detected in generic JSON save schema', 'PARSE_FAILED');
  }
  activeStack.add(container);
  try {
    if (Array.isArray(container)) {
      for (let i = 0; i < container.length; i += 1) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const childVal = container[i];
        if (isContainer(childVal)) {
          visitGenericJsonNode(
            childVal,
            tabId,
            `[${i}]`,
            1,
            state,
            activeStack,
            addField,
            shouldCancel
          );
        } else {
          incrementVisits(state);
          addField(tabId, String(i), childVal, defaultScalar, defaultType);
        }
      }
      return;
    }

    for (const key of Object.keys(container)) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      if (key === '@c' || key.startsWith('@') || isDangerousKey(key)) continue;
      const childVal = container[key];
      if (isContainer(childVal)) {
        visitGenericJsonNode(
          childVal,
          tabId,
          escapeGenericJsonSegment(key),
          1,
          state,
          activeStack,
          addField,
          shouldCancel
        );
      } else {
        incrementVisits(state);
        addField(tabId, key, childVal, defaultScalar, defaultType);
      }
    }
  } finally {
    activeStack.delete(container);
  }
}

export function extractGenericJsonSchema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean,
  options?: GenericJsonExtractOptions
): void {
  if (!isPlainObject(rawData)) {
    return;
  }
  if (typeof options?.initialVisits === 'number' && options.initialVisits > MAX_GENERIC_JSON_VISITS) {
    throw new SaveCodecError(
      'Generic JSON schema traversal exceeded maximum node visit limit',
      'PARSE_FAILED'
    );
  }
  const initialVisits =
    typeof options?.initialVisits === 'number' &&
    Number.isFinite(options.initialVisits) &&
    options.initialVisits > 0
      ? Math.trunc(options.initialVisits)
      : 0;
  const excludedRootKeys = options?.excludedRootKeys;
  const reservedTabIds = options?.reservedTabIds;

  const activeStack = new WeakSet<object>();
  activeStack.add(rawData);
  const state: TraversalState = { visits: initialVisits };

  if (!excludedRootKeys?.has('int_map') && isPlainObject(rawData.int_map)) {
    extractFlatMap('variables', rawData.int_map, 0, 'number', state, addField, shouldCancel);
  }
  if (!excludedRootKeys?.has('float_map') && isPlainObject(rawData.float_map)) {
    extractFlatMap('variables', rawData.float_map, 0, 'number', state, addField, shouldCancel);
  }
  if (!excludedRootKeys?.has('string_map') && isPlainObject(rawData.string_map)) {
    extractFlatMap('variables', rawData.string_map, '', 'string', state, addField, shouldCancel);
  }
  if (!excludedRootKeys?.has('bool_map') && isPlainObject(rawData.bool_map)) {
    extractFlatMap('switches', rawData.bool_map, false, 'boolean', state, addField, shouldCancel);
  }
  if (!excludedRootKeys?.has('variables') && isContainer(rawData.variables)) {
    extractScopedContainer(
      'variables',
      rawData.variables,
      0,
      'number',
      state,
      activeStack,
      addField,
      shouldCancel
    );
  }
  if (!excludedRootKeys?.has('switches') && isContainer(rawData.switches)) {
    extractScopedContainer(
      'switches',
      rawData.switches,
      false,
      'boolean',
      state,
      activeStack,
      addField,
      shouldCancel
    );
  }

  for (const propKey of Object.keys(rawData)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (
      GENERIC_JSON_RESERVED_ROOT_KEYS.has(propKey) ||
      isDangerousKey(propKey) ||
      excludedRootKeys?.has(propKey)
    ) {
      continue;
    }

    const val = rawData[propKey];
    if (isContainer(val)) {
      const targetTab =
        VALID_TAB_ID_REGEX.test(propKey) && !reservedTabIds?.has(propKey) ? propKey : 'variables';
      const keyPrefix = targetTab === propKey ? '' : escapeGenericJsonSegment(propKey);
      visitGenericJsonNode(
        val,
        targetTab,
        keyPrefix,
        1,
        state,
        activeStack,
        addField,
        shouldCancel
      );
    } else {
      incrementVisits(state);
      addField('variables', propKey, val, 0, 'number');
    }
  }
}

type LeafWriteStatus = 'written' | 'blocked-nonfinite' | 'not-found';

function writeLeafScalar(
  container: Record<string, unknown> | unknown[],
  slot: string | number,
  rawVal: unknown,
  fallbackType: 'number' | 'string' | 'boolean',
  tabId: string,
  fullKey: string,
  logger?: EngineLogger
): LeafWriteStatus {
  const existing = (container as Record<string | number, unknown>)[slot];
  if (typeof existing === 'number' && !Number.isFinite(existing)) {
    if (logger) {
      safeLog(logger, 'warn', '[applyGenericJsonDelta] Refusing to overwrite non-finite numeric value', {
        tabId,
        key: fullKey,
      });
    }
    return 'blocked-nonfinite';
  }
  if (isContainer(existing)) {
    return 'not-found';
  }
  const targetType = inferScalarTargetType(existing, fallbackType);
  (container as Record<string | number, unknown>)[slot] = normalizeScalarValue(rawVal, targetType);
  return 'written';
}

function traverseAndMutateGenericJson(
  decodedRoot: Record<string, unknown>,
  startNode: unknown,
  pathStr: string,
  rawVal: unknown,
  tabId: string,
  fullKey: string,
  fallbackType: 'number' | 'string' | 'boolean',
  logger?: EngineLogger,
  excludedRootKeys?: ReadonlySet<string>
): LeafWriteStatus {
  const segments = parseGenericJsonPath(pathStr);
  if (!segments) {
    safeLog(logger, 'warn', '[applyGenericJsonDelta] Invalid or dangerous nested path', {
      tabId,
      key: fullKey,
    });
    return 'not-found';
  }

  let current: unknown = startNode;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg.kind === 'index') {
      if (!Array.isArray(current) || seg.index < 0 || seg.index >= current.length) {
        safeLog(logger, 'warn', '[applyGenericJsonDelta] Out-of-bounds array index in path', {
          tabId,
          key: fullKey,
          index: seg.index,
        });
        return 'not-found';
      }
      current = current[seg.index];
    } else {
      if (
        !isPlainObject(current) ||
        isDangerousKey(seg.key) ||
        (current === decodedRoot &&
          (seg.key === '$type' || seg.key === '_userMappings' || excludedRootKeys?.has(seg.key))) ||
        !Object.hasOwn(current, seg.key)
      ) {
        safeLog(logger, 'warn', '[applyGenericJsonDelta] Missing or blocked intermediate property', {
          tabId,
          key: fullKey,
          segment: seg.key,
        });
        return 'not-found';
      }
      current = current[seg.key];
    }
  }

  const leaf = segments[segments.length - 1];
  if (leaf.kind === 'index') {
    if (!Array.isArray(current) || leaf.index < 0 || leaf.index >= current.length) {
      safeLog(logger, 'warn', '[applyGenericJsonDelta] Out-of-bounds leaf array index', {
        tabId,
        key: fullKey,
        index: leaf.index,
      });
      return 'not-found';
    }
    return writeLeafScalar(current, leaf.index, rawVal, fallbackType, tabId, fullKey, logger);
  }

  if (
    !isPlainObject(current) ||
    isDangerousKey(leaf.key) ||
    (current === decodedRoot &&
      (leaf.key === '$type' || leaf.key === '_userMappings' || excludedRootKeys?.has(leaf.key))) ||
    !Object.hasOwn(current, leaf.key)
  ) {
    safeLog(logger, 'warn', '[applyGenericJsonDelta] Missing or blocked leaf property', {
      tabId,
      key: fullKey,
      segment: leaf.key,
    });
    return 'not-found';
  }

  return writeLeafScalar(current, leaf.key, rawVal, fallbackType, tabId, fullKey, logger);
}

function tryMutateDirectScopedContainer(
  container: unknown,
  key: string,
  rawVal: unknown,
  fallbackType: 'number' | 'string' | 'boolean',
  tabId: string,
  logger?: EngineLogger
): LeafWriteStatus {
  if (Array.isArray(container) && CANONICAL_ARRAY_INDEX_REGEX.test(key)) {
    const idx = Number.parseInt(key, 10);
    if (idx >= 0 && idx < container.length) {
      return writeLeafScalar(container, idx, rawVal, fallbackType, tabId, key, logger);
    }
  }
  if (isPlainObject(container) && !isDangerousKey(key) && Object.hasOwn(container, key)) {
    return writeLeafScalar(container, key, rawVal, fallbackType, tabId, key, logger);
  }
  return 'not-found';
}

export function applyGenericJsonDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger,
  options?: GenericJsonDeltaOptions
): void {
  if (!isPlainObject(decoded)) {
    if (logger) {
      safeLog(logger, 'warn', '[applyGenericJsonDelta] Non-plain-object decoded payload passed to applyGenericJsonDelta', {
        rawType: decoded === null ? 'null' : Array.isArray(decoded) ? 'array' : typeof decoded,
        ...(typeof tabId === 'string'
          ? { tabId }
          : { tabIdType: tabId === null ? 'null' : typeof tabId }),
        ...(typeof key === 'string'
          ? { key }
          : { keyType: key === null ? 'null' : typeof key }),
      });
    }
    return;
  }

  const excludedRootKeys = options?.excludedRootKeys;
  const reservedTabIds = options?.reservedTabIds;

  if (
    typeof tabId !== 'string' ||
    typeof key !== 'string' ||
    !tabId ||
    !key ||
    tabId === '$type' ||
    tabId === '_userMappings' ||
    isDangerousKey(tabId) ||
    reservedTabIds?.has(tabId)
  ) {
    if (logger) {
      safeLog(logger, 'warn', '[applyGenericJsonDelta] Rejected dangerous or reserved tab', {
        ...(typeof tabId === 'string'
          ? { tabId }
          : { tabIdType: tabId === null ? 'null' : typeof tabId }),
        ...(typeof key === 'string'
          ? { key }
          : { keyType: key === null ? 'null' : typeof key }),
      });
    }
    return;
  }

  if (tabId === 'switches') {
    const val = normalizeScalarValue(rawVal, 'boolean');
    if (
      !excludedRootKeys?.has('bool_map') &&
      isPlainObject(decoded.bool_map) &&
      !isDangerousKey(key) &&
      (Object.hasOwn(decoded.bool_map, key) ||
        excludedRootKeys?.has('switches') ||
        !isContainer(decoded.switches))
    ) {
      if (writeLeafScalar(decoded.bool_map, key, val, 'boolean', tabId, key, logger) !== 'not-found') {
        return;
      }
    }
    if (!excludedRootKeys?.has('switches') && isContainer(decoded.switches)) {
      if (tryMutateDirectScopedContainer(decoded.switches, key, val, 'boolean', tabId, logger) !== 'not-found') {
        return;
      }
      if (
        traverseAndMutateGenericJson(
          decoded,
          decoded.switches,
          key,
          val,
          tabId,
          key,
          'boolean',
          logger,
          excludedRootKeys
        ) !== 'not-found'
      ) {
        return;
      }
      return;
    }
    if (
      !isDangerousKey(key) &&
      !excludedRootKeys?.has(key) &&
      key !== '$type' &&
      key !== '_userMappings' &&
      Object.hasOwn(decoded, key) &&
      !isContainer(decoded[key])
    ) {
      writeLeafScalar(decoded, key, val, 'boolean', tabId, key, logger);
      return;
    }
    safeLog(logger, 'warn', '[applyGenericJsonDelta] Failed to resolve switch target key', {
      tabId,
      key,
    });
    return;
  }

  if (tabId === 'variables') {
    if (!isDangerousKey(key)) {
      if (
        !excludedRootKeys?.has('int_map') &&
        isPlainObject(decoded.int_map) &&
        Object.hasOwn(decoded.int_map, key)
      ) {
        if (writeLeafScalar(decoded.int_map, key, rawVal, 'number', tabId, key, logger) !== 'not-found') {
          return;
        }
      }
      if (
        !excludedRootKeys?.has('float_map') &&
        isPlainObject(decoded.float_map) &&
        Object.hasOwn(decoded.float_map, key)
      ) {
        if (writeLeafScalar(decoded.float_map, key, rawVal, 'number', tabId, key, logger) !== 'not-found') {
          return;
        }
      }
      if (
        !excludedRootKeys?.has('string_map') &&
        isPlainObject(decoded.string_map) &&
        Object.hasOwn(decoded.string_map, key)
      ) {
        if (writeLeafScalar(decoded.string_map, key, rawVal, 'string', tabId, key, logger) !== 'not-found') {
          return;
        }
      }
    }

    if (!excludedRootKeys?.has('variables') && isContainer(decoded.variables)) {
      if (tryMutateDirectScopedContainer(decoded.variables, key, rawVal, 'number', tabId, logger) !== 'not-found') {
        return;
      }
      if (
        traverseAndMutateGenericJson(
          decoded,
          decoded.variables,
          key,
          rawVal,
          tabId,
          key,
          'number',
          logger,
          excludedRootKeys
        ) !== 'not-found'
      ) {
        return;
      }
    }

    if (
      !isDangerousKey(key) &&
      !GENERIC_JSON_RESERVED_ROOT_KEYS.has(key) &&
      !excludedRootKeys?.has(key) &&
      Object.hasOwn(decoded, key) &&
      !isContainer(decoded[key])
    ) {
      writeLeafScalar(decoded, key, rawVal, 'number', tabId, key, logger);
      return;
    }

    if (
      traverseAndMutateGenericJson(
        decoded,
        decoded,
        key,
        rawVal,
        tabId,
        key,
        'number',
        logger,
        excludedRootKeys
      ) !== 'not-found'
    ) {
      return;
    }

    safeLog(logger, 'warn', '[applyGenericJsonDelta] Failed to resolve variable target key', {
      tabId,
      key,
    });
    return;
  }

  if (excludedRootKeys?.has(tabId)) {
    if (logger) {
      safeLog(logger, 'warn', '[applyGenericJsonDelta] Rejected excluded root tab container', {
        tabId,
        key,
      });
    }
    return;
  }

  if (!Object.hasOwn(decoded, tabId) || !isContainer(decoded[tabId])) {
    safeLog(logger, 'warn', '[applyGenericJsonDelta] Missing generic JSON root tab container', {
      tabId,
      key,
    });
    return;
  }

  if (
    traverseAndMutateGenericJson(
      decoded,
      decoded[tabId],
      key,
      rawVal,
      tabId,
      key,
      'number',
      logger,
      excludedRootKeys
    ) === 'not-found'
  ) {
    safeLog(logger, 'warn', '[applyGenericJsonDelta] Failed to resolve nested target key', {
      tabId,
      key,
    });
  }
}
