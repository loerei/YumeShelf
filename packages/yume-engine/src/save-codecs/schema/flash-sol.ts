import {
  isDangerousKey,
  normalizeScalarValue,
  inferScalarTargetType,
  isPlainObject,
} from '../sanitize.js';
import { SaveCodecError } from '../errors.js';
import { safeLog } from '../safe-log.js';
import { FLASH_SOL_WIRE_META, type FlashSolOpaqueValue, type FlashSolWireMeta } from '../flash-sol.js';
import type { EngineLogger } from '../../types.js';
import type { AddSaveFieldFn } from './index.js';

const FLASH_SOL_RESERVED_KEYS = new Set(['$type', '_userMappings']);
const MAX_FLASH_SOL_SCHEMA_VISITS = 50_000;
const MAX_FLASH_SOL_SCHEMA_DEPTH = 64;

interface TraversalState {
  visits: number;
}

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function visitFlashSolNode(
  node: Record<string, unknown> | unknown[],
  tabId: string,
  keyPrefix: string,
  depth: number,
  state: TraversalState,
  activeStack: WeakSet<object>,
  opaqueValues: WeakMap<object, FlashSolOpaqueValue> | undefined,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  if (shouldCancel?.()) {
    throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
  }
  if (depth > MAX_FLASH_SOL_SCHEMA_DEPTH) {
    return;
  }
  if (activeStack.has(node)) {
    return;
  }
  if (opaqueValues?.has(node)) {
    return;
  }

  state.visits += 1;
  if (state.visits > MAX_FLASH_SOL_SCHEMA_VISITS) {
    throw new SaveCodecError('Flash .sol schema traversal exceeded maximum node visit limit', 'PARSE_FAILED');
  }

  activeStack.add(node);
  try {
    const keys = Object.keys(node);
    const isArr = Array.isArray(node);
    for (const k of keys) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      if (isDangerousKey(k)) continue;
      if (isArr && k === 'length') continue;

      const childKey = keyPrefix ? `${keyPrefix}.${k}` : k;
      const childVal = (node as Record<string, unknown>)[k];

      if (
        typeof childVal === 'number' ||
        typeof childVal === 'string' ||
        typeof childVal === 'boolean'
      ) {
        state.visits += 1;
        if (state.visits > MAX_FLASH_SOL_SCHEMA_VISITS) {
          throw new SaveCodecError(
            'Flash .sol schema traversal exceeded maximum node visit limit',
            'PARSE_FAILED'
          );
        }
        const defaultType = inferScalarTargetType(childVal);
        addField(tabId, childKey, childVal, defaultScalarForType(defaultType), defaultType);
      } else if (
        Array.isArray(childVal) ||
        (isPlainObject(childVal) && !opaqueValues?.has(childVal))
      ) {
        visitFlashSolNode(
          childVal,
          tabId,
          childKey,
          depth + 1,
          state,
          activeStack,
          opaqueValues,
          addField,
          shouldCancel
        );
      }
    }
  } finally {
    activeStack.delete(node);
  }
}

export function extractFlashSolSchema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  const wireMeta = (rawData as Record<symbol, unknown>)[FLASH_SOL_WIRE_META] as
    | FlashSolWireMeta
    | undefined;
  const opaqueValues = wireMeta?.opaqueValues;
  const activeStack = new WeakSet<object>();
  activeStack.add(rawData);
  const state: TraversalState = { visits: 0 };

  for (const propKey of Object.keys(rawData)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (FLASH_SOL_RESERVED_KEYS.has(propKey) || isDangerousKey(propKey)) {
      continue;
    }

    const val = rawData[propKey];
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      state.visits += 1;
      if (state.visits > MAX_FLASH_SOL_SCHEMA_VISITS) {
        throw new SaveCodecError(
          'Flash .sol schema traversal exceeded maximum node visit limit',
          'PARSE_FAILED'
        );
      }
      const defaultType = inferScalarTargetType(val);
      addField('variables', propKey, val, defaultScalarForType(defaultType), defaultType);
    } else if (Array.isArray(val) || (isPlainObject(val) && !opaqueValues?.has(val))) {
      const targetTab = propKey === 'variables' ? 'variables' : propKey;
      const keyPrefix = propKey === 'variables' ? 'variables' : '';
      visitFlashSolNode(
        val,
        targetTab,
        keyPrefix,
        1,
        state,
        activeStack,
        opaqueValues,
        addField,
        shouldCancel
      );
    }
  }
}

function hasDangerousSegment(pathStr: string): boolean {
  return pathStr.split('.').some((seg) => isDangerousKey(seg));
}

function resolveSegmentKey(
  current: unknown,
  seg: string,
  tabId: string,
  key: string,
  logger?: EngineLogger
): string | number | undefined {
  if (Array.isArray(current)) {
    if (/^(0|[1-9]\d*)$/.test(seg)) {
      const idx = Number.parseInt(seg, 10);
      if (idx < 0 || idx >= current.length) {
        safeLog(logger, 'warn', '[applyFlashSolDelta] Out-of-bounds dense array index', {
          tabId,
          key,
          seg,
          length: current.length,
        });
        return undefined;
      }
      return idx;
    }
    if (
      seg !== 'length' &&
      !isDangerousKey(seg) &&
      Object.hasOwn(current, seg) &&
      Object.prototype.propertyIsEnumerable.call(current, seg)
    ) {
      return seg;
    }
    safeLog(logger, 'warn', '[applyFlashSolDelta] Invalid array index or missing associative key', {
      tabId,
      key,
      seg,
    });
    return undefined;
  }

  if (isPlainObject(current)) {
    if (isDangerousKey(seg) || !Object.hasOwn(current, seg)) {
      safeLog(logger, 'warn', '[applyFlashSolDelta] Missing or dangerous container property', {
        tabId,
        key,
        seg,
      });
      return undefined;
    }
    return seg;
  }

  safeLog(logger, 'warn', '[applyFlashSolDelta] Non-plain intermediate container', {
    tabId,
    key,
    seg,
  });
  return undefined;
}

function splitPathRespectingOwnKey(container: unknown, pathStr: string): string[] {
  if (
    !isDangerousKey(pathStr) &&
    ((isPlainObject(container) && Object.hasOwn(container, pathStr)) ||
      (Array.isArray(container) &&
        pathStr !== 'length' &&
        Object.hasOwn(container, pathStr) &&
        Object.prototype.propertyIsEnumerable.call(container, pathStr)))
  ) {
    return [pathStr];
  }
  return pathStr.split('.');
}

export function applyFlashSolDelta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  if (hasDangerousSegment(tabId) || hasDangerousSegment(key)) {
    safeLog(logger, 'warn', '[applyFlashSolDelta] Rejected dangerous key segment', {
      tabId,
      key,
    });
    return;
  }

  let current: unknown = decoded;
  if (tabId !== 'variables') {
    const tabSegments = splitPathRespectingOwnKey(decoded, tabId);
    for (const seg of tabSegments) {
      const resolvedKey = resolveSegmentKey(current, seg, tabId, key, logger);
      if (resolvedKey === undefined) return;
      current = (current as Record<string | number, unknown>)[resolvedKey];
    }
  }

  const keySegments = splitPathRespectingOwnKey(current, key);
  for (let i = 0; i < keySegments.length - 1; i++) {
    const seg = keySegments[i];
    const resolvedKey = resolveSegmentKey(current, seg, tabId, key, logger);
    if (resolvedKey === undefined) return;
    current = (current as Record<string | number, unknown>)[resolvedKey];
  }

  const leafSeg = keySegments[keySegments.length - 1];
  const leafKey = resolveSegmentKey(current, leafSeg, tabId, key, logger);
  if (leafKey === undefined) return;

  const container = current as Record<string | number, unknown>;
  const targetType = inferScalarTargetType(container[leafKey], 'number');
  container[leafKey] = normalizeScalarValue(rawVal, targetType);
}
