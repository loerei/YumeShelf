import {
  isDangerousKey,
  normalizeScalarValue,
  inferScalarTargetType,
  isPlainObject,
} from '../sanitize.js';
import { SaveCodecError } from '../errors.js';
import { safeLog } from '../safe-log.js';
import type { EngineLogger } from '../../types.js';
import type { AddSaveFieldFn } from './index.js';

export const ES3_RESERVED_ROOT_KEYS = new Set(['$type', '_userMappings']);
export const MAX_ES3_SCHEMA_DEPTH = 64;
export const MAX_ES3_SCHEMA_VISITS = 100_000;

const VALID_TAB_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

interface TraversalState {
  visits: number;
}

interface Es3Wrapper {
  __type: unknown;
  value: unknown;
}

function isEs3Wrapper(val: unknown): val is Es3Wrapper {
  return isPlainObject(val) && Object.hasOwn(val, '__type') && Object.hasOwn(val, 'value');
}

function unwrapEs3Value(
  val: unknown,
  activeStack: WeakSet<object>,
  state: TraversalState,
  shouldCancel?: () => boolean
): unknown {
  let current = val;
  const unwrappedWrappers: object[] = [];
  try {
    while (isEs3Wrapper(current)) {
      if (shouldCancel?.()) {
        throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
      }
      if (activeStack.has(current)) {
        throw new SaveCodecError('Circular reference detected in ES3 save schema', 'PARSE_FAILED');
      }
      state.visits += 1;
      if (state.visits > MAX_ES3_SCHEMA_VISITS) {
        throw new SaveCodecError(
          'ES3 schema traversal exceeded maximum node visit limit',
          'PARSE_FAILED'
        );
      }
      activeStack.add(current);
      unwrappedWrappers.push(current);
      current = current.value;
    }
    return current;
  } finally {
    for (const wrapper of unwrappedWrappers) {
      activeStack.delete(wrapper);
    }
  }
}

function unwrapEs3Container(val: unknown): unknown {
  let current = val;
  while (isEs3Wrapper(current)) {
    current = current.value;
  }
  return current;
}

function defaultScalarForType(t: 'number' | 'string' | 'boolean'): number | string | boolean {
  if (t === 'boolean') return false;
  if (t === 'string') return '';
  return 0;
}

function visitEs3Node(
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
  if (depth > MAX_ES3_SCHEMA_DEPTH) {
    throw new SaveCodecError('ES3 schema traversal exceeded maximum depth limit', 'PARSE_FAILED');
  }
  if (activeStack.has(node)) {
    throw new SaveCodecError('Circular reference detected in ES3 save schema', 'PARSE_FAILED');
  }

  state.visits += 1;
  if (state.visits > MAX_ES3_SCHEMA_VISITS) {
    throw new SaveCodecError('ES3 schema traversal exceeded maximum node visit limit', 'PARSE_FAILED');
  }

  activeStack.add(node);
  try {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (shouldCancel?.()) {
          throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
        }
        const childKey = keyPrefix ? `${keyPrefix}[${i}]` : `[${i}]`;
        const childVal = unwrapEs3Value(node[i], activeStack, state, shouldCancel);

        if (
          typeof childVal === 'number' ||
          typeof childVal === 'string' ||
          typeof childVal === 'boolean'
        ) {
          state.visits += 1;
          if (state.visits > MAX_ES3_SCHEMA_VISITS) {
            throw new SaveCodecError(
              'ES3 schema traversal exceeded maximum node visit limit',
              'PARSE_FAILED'
            );
          }
          const defaultType = inferScalarTargetType(childVal);
          addField(tabId, childKey, childVal, defaultScalarForType(defaultType), defaultType);
        } else if (Array.isArray(childVal) || isPlainObject(childVal)) {
          visitEs3Node(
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

      const childKey = keyPrefix ? `${keyPrefix}.${k}` : k;
      const childVal = unwrapEs3Value(node[k], activeStack, state, shouldCancel);

      if (
        typeof childVal === 'number' ||
        typeof childVal === 'string' ||
        typeof childVal === 'boolean'
      ) {
        state.visits += 1;
        if (state.visits > MAX_ES3_SCHEMA_VISITS) {
          throw new SaveCodecError(
            'ES3 schema traversal exceeded maximum node visit limit',
            'PARSE_FAILED'
          );
        }
        const defaultType = inferScalarTargetType(childVal);
        addField(tabId, childKey, childVal, defaultScalarForType(defaultType), defaultType);
      } else if (Array.isArray(childVal) || isPlainObject(childVal)) {
        visitEs3Node(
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

export function extractUnityEs3Schema(
  rawData: Record<string, unknown>,
  addField: AddSaveFieldFn,
  shouldCancel?: () => boolean
): void {
  const activeStack = new WeakSet<object>();
  activeStack.add(rawData);
  const state: TraversalState = { visits: 0 };

  for (const propKey of Object.keys(rawData)) {
    if (shouldCancel?.()) {
      throw new SaveCodecError('Save schema extraction cancelled by user', 'PARSE_FAILED');
    }
    if (ES3_RESERVED_ROOT_KEYS.has(propKey) || isDangerousKey(propKey)) {
      continue;
    }

    const val = unwrapEs3Value(rawData[propKey], activeStack, state, shouldCancel);
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      state.visits += 1;
      if (state.visits > MAX_ES3_SCHEMA_VISITS) {
        throw new SaveCodecError(
          'ES3 schema traversal exceeded maximum node visit limit',
          'PARSE_FAILED'
        );
      }
      const targetTab = typeof val === 'boolean' ? 'switches' : 'variables';
      const defaultType = inferScalarTargetType(val);
      addField(targetTab, propKey, val, defaultScalarForType(defaultType), defaultType);
    } else if (Array.isArray(val) || isPlainObject(val)) {
      let targetTab: string;
      let keyPrefix: string;
      if (propKey === 'variables' || propKey === 'switches') {
        targetTab = propKey;
        keyPrefix = propKey;
      } else if (VALID_TAB_ID_REGEX.test(propKey)) {
        targetTab = propKey;
        keyPrefix = '';
      } else {
        targetTab = 'variables';
        keyPrefix = propKey;
      }

      visitEs3Node(
        val,
        targetTab,
        keyPrefix,
        1,
        state,
        activeStack,
        addField,
        shouldCancel
      );
    }
  }
}

function hasDangerousEs3Segment(pathStr: string): boolean {
  return pathStr.split(/[.:/\\[\]]/).some((seg) => isDangerousKey(seg));
}

function writeTargetSlot(
  container: Record<string, unknown> | unknown[],
  slot: string | number,
  rawVal: unknown
): void {
  const existing = (container as Record<string | number, unknown>)[slot];
  if (isEs3Wrapper(existing)) {
    const inner = unwrapEs3Container(existing);
    const val = normalizeScalarValue(rawVal, inferScalarTargetType(inner, 'number'));
    let deepest: Es3Wrapper = existing;
    while (isEs3Wrapper(deepest.value)) {
      deepest = deepest.value;
    }
    deepest.value = val;
    return;
  }
  const val = normalizeScalarValue(rawVal, inferScalarTargetType(existing, 'number'));
  (container as Record<string | number, unknown>)[slot] = val;
}

function traverseAndMutateEs3(
  decodedRoot: Record<string, unknown>,
  startNode: unknown,
  pathStr: string,
  rawVal: unknown,
  tabId: string,
  fullKey: string,
  logger?: EngineLogger
): boolean {
  let current = unwrapEs3Container(startNode);
  let remaining = pathStr;

  while (remaining.length > 0) {
    if (Array.isArray(current)) {
      const idxMatch = /^\[(0|[1-9]\d*)\](?:\.(.+)|(\[.+))?$/.exec(remaining);
      if (!idxMatch) {
        safeLog(logger, 'warn', '[applyUnityEs3Delta] Invalid array index syntax', {
          tabId,
          key: fullKey,
          remaining,
        });
        return false;
      }
      const idx = Number.parseInt(idxMatch[1], 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        safeLog(logger, 'warn', '[applyUnityEs3Delta] Out-of-bounds array index', {
          tabId,
          key: fullKey,
          idx,
          length: current.length,
        });
        return false;
      }
      const rest = idxMatch[2] ?? idxMatch[3] ?? '';
      if (!rest) {
        writeTargetSlot(current, idx, rawVal);
        return true;
      }
      current = unwrapEs3Container(current[idx]);
      remaining = rest;
      continue;
    }

    if (isPlainObject(current)) {
      const isRoot = current === decodedRoot;
      if (
        !isDangerousKey(remaining) &&
        !(isRoot && ES3_RESERVED_ROOT_KEYS.has(remaining)) &&
        Object.hasOwn(current, remaining)
      ) {
        writeTargetSlot(current, remaining, rawVal);
        return true;
      }

      let bestKey: string | null = null;
      for (const k of Object.keys(current)) {
        if (isDangerousKey(k)) continue;
        if (isRoot && ES3_RESERVED_ROOT_KEYS.has(k)) continue;
        if (
          remaining.length > k.length &&
          remaining.startsWith(k) &&
          (remaining[k.length] === '.' || remaining[k.length] === '[')
        ) {
          if (bestKey === null || k.length > bestKey.length) {
            bestKey = k;
          }
        }
      }

      if (bestKey === null) {
        return false;
      }

      const sep = remaining[bestKey.length];
      remaining = sep === '.' ? remaining.slice(bestKey.length + 1) : remaining.slice(bestKey.length);
      current = unwrapEs3Container(current[bestKey]);
      continue;
    }

    safeLog(logger, 'warn', '[applyUnityEs3Delta] Non-container intermediate value', {
      tabId,
      key: fullKey,
      remaining,
    });
    return false;
  }

  return false;
}

export function applyUnityEs3Delta(
  decoded: Record<string, unknown>,
  tabId: string,
  key: string,
  rawVal: unknown,
  logger?: EngineLogger
): void {
  if (
    !tabId ||
    !key ||
    ES3_RESERVED_ROOT_KEYS.has(tabId) ||
    isDangerousKey(tabId) ||
    hasDangerousEs3Segment(tabId) ||
    hasDangerousEs3Segment(key)
  ) {
    safeLog(logger, 'warn', '[applyUnityEs3Delta] Rejected dangerous or reserved key segment', {
      tabId,
      key,
    });
    return;
  }

  if (tabId === 'variables' || tabId === 'switches') {
    if (traverseAndMutateEs3(decoded, decoded, key, rawVal, tabId, key, logger)) {
      return;
    }
    if (Object.hasOwn(decoded, tabId)) {
      if (traverseAndMutateEs3(decoded, decoded[tabId], key, rawVal, tabId, key, logger)) {
        return;
      }
    }
    safeLog(logger, 'warn', '[applyUnityEs3Delta] Failed to resolve ES3 target key', {
      tabId,
      key,
    });
    return;
  }

  if (!Object.hasOwn(decoded, tabId)) {
    safeLog(logger, 'warn', '[applyUnityEs3Delta] Missing ES3 root tab container', {
      tabId,
      key,
    });
    return;
  }

  if (!traverseAndMutateEs3(decoded, decoded[tabId], key, rawVal, tabId, key, logger)) {
    safeLog(logger, 'warn', '[applyUnityEs3Delta] Failed to resolve ES3 target key', {
      tabId,
      key,
    });
  }
}
