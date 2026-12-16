import { AddonError } from './errors.js';
import type { AddonActionInputField, AddonActionProgressFormat, AddonConfigField } from './types.js';

export const MAX_TASK_STEP_CHARS = 256;
export const DEFAULT_MAX_LINE_BUFFER_BYTES = 64 * 1024;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_BUILTINS = new Set(['gameDir', 'gameExe', 'gameKey', 'addonDir', 'addonDataDir', 'externalExe']);
const PLACEHOLDER_REGEX = /\{\{([^}]+)\}\}/g;
const PERCENT_TOKEN_REGEX = /(\d{1,3}(?:\.\d+)?)%/;

export type TaskActionInputValue = string | number | boolean;

export interface TaskInterpolationBuiltIns {
  readonly gameDir: string;
  readonly gameExe: string;
  readonly gameKey: string;
  readonly addonDir: string;
  readonly addonDataDir?: string;
  readonly externalExe?: string;
}

export interface TaskInterpolationContext {
  readonly builtIns: TaskInterpolationBuiltIns;
  readonly actionInputs?: Readonly<Record<string, TaskActionInputValue | undefined>>;
  readonly addonSettings?: Readonly<Record<string, TaskActionInputValue | undefined>>;
  readonly inputSchema?: readonly AddonActionInputField[];
  readonly configSchema?: readonly AddonConfigField[];
  readonly optionalKeys?: ReadonlySet<string> | readonly string[];
}

export interface TaskProgressUpdate {
  readonly percent: number | null;
  readonly step: string | null;
}

export interface LineBufferedProgressParserOptions {
  readonly format?: AddonActionProgressFormat;
  readonly progressRegex?: string;
  readonly maxLineBufferBytes?: number;
  readonly maxStepChars?: number;
}

function assertNoNullBytes(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new AddonError('TASK_INVALID_INPUT', `${label} must not contain NUL bytes`);
  }
}

export function truncateTaskStep(step: string, maxChars = MAX_TASK_STEP_CHARS): string {
  return step.length > maxChars ? step.slice(0, maxChars) : step;
}

const MIN_REDACT_SECRET_LENGTH = 4;

export function createSecretRedactor(
  secretValues: readonly string[]
): (text: string) => string {
  const needleSet = new Set<string>();
  for (const raw of secretValues) {
    if (typeof raw !== 'string' || raw.length < MIN_REDACT_SECRET_LENGTH) {
      continue;
    }
    needleSet.add(raw);
    try {
      const encoded = encodeURIComponent(raw);
      if (encoded.length >= MIN_REDACT_SECRET_LENGTH) {
        needleSet.add(encoded);
      }
    } catch {
      // Ignore malformed surrogate sequences during URL encoding
    }
  }

  if (needleSet.size === 0) {
    return (text: string) => text;
  }

  const needles = [...needleSet].sort((a, b) => b.length - a.length);
  return (text: string): string => {
    if (text.length === 0) {
      return text;
    }
    let out = text;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join('[REDACTED]');
      }
    }
    return out;
  };
}

export function redactSecretValues(text: string, secretValues: readonly string[]): string {
  return createSecretRedactor(secretValues)(text);
}

export function validateTaskActionInputs(
  inputSchema: readonly AddonActionInputField[] | undefined,
  rawInputs: Readonly<Record<string, unknown>> | undefined
): Record<string, TaskActionInputValue> {
  const schema = inputSchema ?? [];
  const declaredByKey = new Map<string, AddonActionInputField>();
  for (const field of schema) {
    declaredByKey.set(field.key, field);
  }

  if (rawInputs !== undefined) {
    if (typeof rawInputs !== 'object' || rawInputs === null || Array.isArray(rawInputs)) {
      throw new AddonError('TASK_INVALID_INPUT', 'Task action inputs must be a plain object');
    }
    for (const key of Object.keys(rawInputs)) {
      if (FORBIDDEN_KEYS.has(key) || !declaredByKey.has(key)) {
        throw new AddonError(
          'TASK_INVALID_INPUT',
          `Undeclared or forbidden task input key "${key}"`
        );
      }
    }
  }

  const validated: Record<string, TaskActionInputValue> = {};

  for (const field of schema) {
    const hasProvided = rawInputs !== undefined && Object.hasOwn(rawInputs, field.key);
    const providedValue = hasProvided ? rawInputs[field.key] : undefined;
    const effectiveValue = providedValue !== undefined ? providedValue : field.default;

    if (effectiveValue === undefined) {
      if (field.required) {
        throw new AddonError(
          'TASK_INVALID_INPUT',
          `Missing required task input "${field.key}"`
        );
      }
      continue;
    }

    switch (field.type) {
      case 'string': {
        if (typeof effectiveValue !== 'string') {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Task input "${field.key}" must be a string`
          );
        }
        assertNoNullBytes(effectiveValue, `Task input "${field.key}"`);
        if (field.required && effectiveValue.length === 0) {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Required task input "${field.key}" must not be empty`
          );
        }
        validated[field.key] = effectiveValue;
        break;
      }
      case 'number': {
        if (typeof effectiveValue !== 'number' || !Number.isFinite(effectiveValue)) {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Task input "${field.key}" must be a finite number`
          );
        }
        validated[field.key] = effectiveValue;
        break;
      }
      case 'boolean': {
        if (typeof effectiveValue !== 'boolean') {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Task input "${field.key}" must be a boolean`
          );
        }
        validated[field.key] = effectiveValue;
        break;
      }
      case 'select': {
        if (typeof effectiveValue !== 'string') {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Task input "${field.key}" must be a string matching one of the allowed options`
          );
        }
        assertNoNullBytes(effectiveValue, `Task input "${field.key}"`);
        if (!field.options || !field.options.includes(effectiveValue)) {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Task input "${field.key}" has invalid select option "${effectiveValue}"`
          );
        }
        validated[field.key] = effectiveValue;
        break;
      }
    }
  }

  return validated;
}

function isFlagToken(token: string): boolean {
  return token.startsWith('-') && token !== '-' && token !== '--' && !token.includes('=');
}

function isFinitePrimitive(value: unknown): value is TaskActionInputValue {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function buildOptionalKeySet(context: TaskInterpolationContext): Set<string> {
  const optional = new Set<string>();
  const requiredInputKeys = new Set<string>();
  if (context.inputSchema) {
    for (const field of context.inputSchema) {
      if (field.required === true) {
        requiredInputKeys.add(field.key);
      } else {
        optional.add(field.key);
      }
    }
  }
  if (context.configSchema) {
    for (const field of context.configSchema) {
      if (
        field.required !== true &&
        !FORBIDDEN_KEYS.has(field.key) &&
        !requiredInputKeys.has(field.key)
      ) {
        optional.add(field.key);
      }
    }
  }
  if (context.optionalKeys) {
    for (const key of context.optionalKeys) {
      optional.add(key);
    }
  }
  return optional;
}

function resolvePlaceholderValue(
  key: string,
  context: TaskInterpolationContext
): { found: boolean; value: string | undefined } {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new AddonError(
      'TASK_INVALID_INPUT',
      `Forbidden placeholder key "${key}" in task argsTemplate`
    );
  }
  if (key.startsWith('credential.') || key.startsWith('secret.')) {
    throw new AddonError(
      'TASK_INVALID_INPUT',
      `Secret/credential placeholder "${key}" is forbidden in task CLI arguments`
    );
  }

  // Strict precedence: builtIns > actionInputs > addonSettings > configSchema.default (all via Object.hasOwn)
  if (ALLOWED_BUILTINS.has(key) && Object.hasOwn(context.builtIns, key)) {
    const v = context.builtIns[key as keyof TaskInterpolationBuiltIns];
    return { found: true, value: v };
  }

  if (context.actionInputs && Object.hasOwn(context.actionInputs, key)) {
    const v = context.actionInputs[key];
    if (isFinitePrimitive(v)) {
      return { found: true, value: String(v) };
    }
  }

  if (context.addonSettings && Object.hasOwn(context.addonSettings, key)) {
    const v = context.addonSettings[key];
    if (isFinitePrimitive(v)) {
      return { found: true, value: String(v) };
    }
  }

  if (context.configSchema) {
    const field = context.configSchema.find(
      (entry) => entry.key === key && !FORBIDDEN_KEYS.has(entry.key)
    );
    if (field && isFinitePrimitive(field.default)) {
      return { found: true, value: String(field.default) };
    }
  }

  return { found: false, value: undefined };
}

export function interpolateTaskArgs(
  template: readonly string[],
  context: TaskInterpolationContext
): string[] {
  const optionalKeys = buildOptionalKeySet(context);
  const result: string[] = [];

  for (let i = 0; i < template.length; i++) {
    const rawToken = template[i];
    assertNoNullBytes(rawToken, `argsTemplate[${i}]`);

    PLACEHOLDER_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    let out = '';
    let dropToken = false;

    while ((match = PLACEHOLDER_REGEX.exec(rawToken)) !== null) {
      out += rawToken.slice(lastIndex, match.index);
      const key = match[1];
      const { found, value } = resolvePlaceholderValue(key, context);

      if (value === undefined || value === '') {
        if (optionalKeys.has(key)) {
          dropToken = true;
          break;
        }
        if (!found || value === undefined) {
          throw new AddonError(
            'TASK_INVALID_INPUT',
            `Unknown or unset required placeholder "{{${key}}}" in task argsTemplate`
          );
        }
      }

      assertNoNullBytes(value, `Placeholder "{{${key}}}"`);
      out += value;
      lastIndex = match.index + match[0].length;
    }

    if (dropToken) {
      // Prune preceding standalone flag (e.g. ['--lang', '{{targetLang}}']) when optional value is unset
      const isPurePlaceholder = /^\{\{[^}]+\}\}$/.test(rawToken);
      if (isPurePlaceholder && result.length > 0 && isFlagToken(result[result.length - 1])) {
        result.pop();
      }
      continue;
    }

    out += rawToken.slice(lastIndex);
    assertNoNullBytes(out, `Interpolated arg[${i}]`);
    result.push(out);
  }

  return result;
}

function clampPercent(value: number): number {
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

export class LineBufferedProgressParser {
  private readonly format: AddonActionProgressFormat | undefined;
  private readonly regex: RegExp | undefined;
  private readonly maxLineBufferBytes: number;
  private readonly maxStepChars: number;
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  private bufferBytes = 0;
  private discardingOverflowLine = false;

  constructor(options?: LineBufferedProgressParserOptions) {
    this.format = options?.format;
    this.maxLineBufferBytes = options?.maxLineBufferBytes ?? DEFAULT_MAX_LINE_BUFFER_BYTES;
    this.maxStepChars = options?.maxStepChars ?? MAX_TASK_STEP_CHARS;

    if (!Number.isFinite(this.maxLineBufferBytes) || this.maxLineBufferBytes <= 0) {
      throw new RangeError('maxLineBufferBytes must be a finite positive number');
    }

    if (this.format === 'regex') {
      if (!options?.progressRegex) {
        throw new AddonError('MANIFEST_INVALID', 'LineBufferedProgressParser requires progressRegex for format "regex"');
      }
      this.regex = new RegExp(options.progressRegex);
    }
  }

  push(chunk: string | Uint8Array): TaskProgressUpdate[] {
    const text =
      typeof chunk === 'string'
        ? chunk
        : this.decoder.decode(chunk, { stream: true });
    return this.consumeText(text);
  }

  flush(): TaskProgressUpdate[] {
    const trailing = this.decoder.decode();
    const updates = trailing.length > 0 ? this.consumeText(trailing) : [];

    if (!this.discardingOverflowLine && this.buffer.length > 0) {
      const line = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
      const parsed = this.parseLine(line);
      if (parsed) {
        updates.push(parsed);
      }
    }

    this.buffer = '';
    this.bufferBytes = 0;
    this.discardingOverflowLine = false;
    return updates;
  }

  private consumeText(text: string): TaskProgressUpdate[] {
    const updates: TaskProgressUpdate[] = [];
    let start = 0;

    while (start < text.length) {
      const nlIdx = text.indexOf('\n', start);
      if (nlIdx === -1) {
        const segment = text.slice(start);
        this.appendSegment(segment);
        break;
      }

      const segment = text.slice(start, nlIdx);
      start = nlIdx + 1;

      if (this.discardingOverflowLine) {
        this.discardingOverflowLine = false;
        this.buffer = '';
        this.bufferBytes = 0;
        continue;
      }

      this.appendSegment(segment);
      if (this.discardingOverflowLine) {
        this.discardingOverflowLine = false;
        this.buffer = '';
        this.bufferBytes = 0;
        continue;
      }

      const line = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = '';
      this.bufferBytes = 0;

      const parsed = this.parseLine(line);
      if (parsed) {
        updates.push(parsed);
      }
    }

    return updates;
  }

  private appendSegment(segment: string): void {
    if (this.discardingOverflowLine || segment.length === 0) {
      return;
    }
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (this.bufferBytes + segBytes > this.maxLineBufferBytes) {
      this.discardingOverflowLine = true;
      this.buffer = '';
      this.bufferBytes = 0;
      return;
    }
    this.buffer += segment;
    this.bufferBytes += segBytes;
  }

  private parseLine(line: string): TaskProgressUpdate | null {
    if (!this.format) {
      return null;
    }

    if (this.format === 'json-stream') {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) {
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return null;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      const percent =
        typeof obj.percent === 'number' && Number.isFinite(obj.percent)
          ? clampPercent(obj.percent)
          : null;
      const rawStep =
        typeof obj.step === 'string'
          ? obj.step
          : typeof obj.message === 'string'
            ? obj.message
            : null;
      const step = rawStep !== null ? truncateTaskStep(rawStep, this.maxStepChars) : null;
      if (percent === null && step === null) {
        return null;
      }
      return { percent, step };
    }

    if (this.format === 'percent') {
      const match = PERCENT_TOKEN_REGEX.exec(line);
      if (!match) {
        return null;
      }
      const num = Number.parseFloat(match[1]);
      if (!Number.isFinite(num)) {
        return null;
      }
      return { percent: clampPercent(num), step: null };
    }

    if (this.format === 'regex' && this.regex) {
      const match = this.regex.exec(line);
      if (!match) {
        return null;
      }
      const rawNum = match[1] !== undefined ? Number.parseFloat(match[1]) : Number.NaN;
      const percent = Number.isFinite(rawNum) ? clampPercent(rawNum) : null;
      const rawStep = typeof match[2] === 'string' && match[2].length > 0 ? match[2] : null;
      const step = rawStep !== null ? truncateTaskStep(rawStep, this.maxStepChars) : null;
      if (percent === null && step === null) {
        return null;
      }
      return { percent, step };
    }

    return null;
  }
}
