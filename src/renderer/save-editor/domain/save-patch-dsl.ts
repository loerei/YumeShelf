import type { SaveFieldDto, SaveUpdatesPayload } from '@yumeshelf/engine';

export interface SavePatchUpdate {
  id: string;
  value: number | string | boolean;
}

export interface SavePatchError {
  line: number;
  message: string;
}

export type SavePatchParseResult =
  | {
      ok: true;
      updates: SavePatchUpdate[];
    }
  | {
      ok: false;
      errors: SavePatchError[];
    };

export const YUMESHELF_SAVE_PATCHER_SKILL = `---
name: yumeshelf-save-patcher
description: Generate atomic YumeShelf Save Editor line-DSL patches from exported fields JSON and user goals.
---

# YumeShelf Save Patcher

## Role & Output Contract
Read the exported save-fields JSON array and produce exact updates matching the user's goal.
Each field entry has \`id\`, \`tabId\`, \`key\`, \`label\`, \`type\`, \`value\`, and optional \`translatedLabel\` or \`readOnly\`.
Output ONLY one fenced code block containing valid YumeShelf Line DSL statements and \`#\` comments, with zero prose outside the block, so the user can paste and execute directly.

## Line DSL Syntax
- Comments: \`# ...\` or \`// ...\` outside quotes. Blank lines are ignored.
- Statement format: \`<field.id> <op> <value>\` (wrap \`<field.id>\` in JSON double quotes \`"..."\` if it contains whitespace, \`=\`, \`#\`, or \`//\`).

| \`field.type\` | Allowed \`<op>\` | \`<value>\` Format | Example |
| :--- | :--- | :--- | :--- |
| \`boolean\` | \`=\` | \`true\` \\| \`false\` | \`switches:1 = true\` |
| \`number\` | \`=\`, \`+=\`, \`-=\`, \`*=\`, \`/=\` | Finite number literal | \`variables:12 += 5000\` |
| \`string\` | \`=\` | JSON double-quoted string | \`actors:1.name = "Luna"\` |

## Invariants & Failure Handling
- MUST copy \`field.id\` verbatim from the exported JSON; NEVER invent IDs, guess indices, or emit bare \`key\` numbers without \`tabId:\`.
- MUST match \`field.type\` and use \`+=\` / \`-=\` when the user asks for a relative delta instead of an absolute value.
- NEVER modify fields marked \`readOnly: true\` or internal engine checksums/timestamps unless explicitly instructed.
- If a requested target is absent or multiple fields conflict ambiguously, MUST NOT guess; emit \`# UNMATCHED: <request> - <reason or candidate ids>\` inside the code block instead.
`;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NUMBER_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const OPS = ['+=', '-=', '*=', '/=', '='] as const;
type DslOperator = (typeof OPS)[number];

/**
 * Unwraps at most one outer Markdown code fence while preserving 1-based line indices.
 */
function unwrapOuterCodeFenceLines(rawText: string): string[] {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  let firstNonEmpty = -1;
  let lastNonEmpty = -1;

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') {
      if (firstNonEmpty === -1) firstNonEmpty = i;
      lastNonEmpty = i;
    }
  }

  if (
    firstNonEmpty !== -1 &&
    lastNonEmpty > firstNonEmpty &&
    lines[firstNonEmpty].trimStart().startsWith('```') &&
    lines[lastNonEmpty].trim() === '```'
  ) {
    lines[firstNonEmpty] = '';
    lines[lastNonEmpty] = '';
  }

  return lines;
}

/**
 * Strips `#` or `//` comments outside double-quoted JSON strings.
 */
function stripCommentOutsideQuotes(line: string): string {
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i);
    }
    if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }

  return line;
}

function resolveBaseFieldValue(
  field: SaveFieldDto,
  modifiedFields: Readonly<SaveUpdatesPayload>,
  runningValues: ReadonlyMap<string, number | string | boolean>,
): number | string | boolean {
  if (runningValues.has(field.id)) {
    return runningValues.get(field.id)!;
  }
  if (Object.prototype.hasOwnProperty.call(modifiedFields, field.id)) {
    const dirtyVal = modifiedFields[field.id];
    if (dirtyVal !== null && typeof dirtyVal === field.type) {
      return dirtyVal;
    }
  }
  return field.value;
}

function validateAndComputeValue(
  field: SaveFieldDto,
  op: DslOperator,
  rawValue: string,
  currentValue: number | string | boolean,
): { ok: true; value: number | string | boolean } | { ok: false; error: string } {
  if (field.type === 'boolean') {
    if (op !== '=') {
      return {
        ok: false,
        error: `Field "${field.id}" is boolean; operator "${op}" is not supported (use "=").`,
      };
    }
    if (rawValue === 'true') return { ok: true, value: true };
    if (rawValue === 'false') return { ok: true, value: false };
    return {
      ok: false,
      error: `Field "${field.id}" expects boolean literal "true" or "false", got "${rawValue}".`,
    };
  }

  if (field.type === 'number') {
    if (!NUMBER_LITERAL_RE.test(rawValue)) {
      return {
        ok: false,
        error: `Field "${field.id}" expects a finite number literal, got "${rawValue}".`,
      };
    }
    const operand = Number(rawValue);
    if (!Number.isFinite(operand)) {
      return {
        ok: false,
        error: `Field "${field.id}" expects a finite number literal, got "${rawValue}".`,
      };
    }
    const base = typeof currentValue === 'number' && Number.isFinite(currentValue)
      ? currentValue
      : Number(field.value);

    let nextValue: number;
    switch (op) {
      case '=':
        nextValue = operand;
        break;
      case '+=':
        nextValue = base + operand;
        break;
      case '-=':
        nextValue = base - operand;
        break;
      case '*=':
        nextValue = base * operand;
        break;
      case '/=':
        if (operand === 0) {
          return { ok: false, error: `Division by zero on field "${field.id}".` };
        }
        nextValue = base / operand;
        break;
    }

    if (!Number.isFinite(nextValue)) {
      return {
        ok: false,
        error: `Resulting value for "${field.id}" is not a finite number.`,
      };
    }
    return { ok: true, value: nextValue };
  }

  // field.type === 'string'
  if (op !== '=') {
    return {
      ok: false,
      error: `Field "${field.id}" is string; operator "${op}" is not supported (use "=").`,
    };
  }
  if (!rawValue.startsWith('"')) {
    return {
      ok: false,
      error: `Field "${field.id}" string value must be JSON double-quoted (e.g. "text").`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (typeof parsed !== 'string') {
      return {
        ok: false,
        error: `Field "${field.id}" expects a quoted string value.`,
      };
    }
    return { ok: true, value: parsed };
  } catch {
    return {
      ok: false,
      error: `Field "${field.id}" has invalid quoted string syntax.`,
    };
  }
}

function parseJsonObjectPayload(
  jsonText: string,
  firstContentLine: number,
  pristineFieldsById: ReadonlyMap<string, SaveFieldDto>,
): SavePatchParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errors: [{ line: firstContentLine, message: `Invalid JSON object: ${msg}` }],
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: [
        {
          line: firstContentLine,
          message: 'JSON fallback payload must be an object mapping field IDs to scalar values.',
        },
      ],
    };
  }

  const errors: SavePatchError[] = [];
  const updates: SavePatchUpdate[] = [];

  for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(id)) {
      errors.push({ line: firstContentLine, message: `Disallowed field key "${id}".` });
      continue;
    }
    const field = pristineFieldsById.get(id);
    if (!field) {
      errors.push({ line: firstContentLine, message: `Unknown field ID "${id}".` });
      continue;
    }
    if (field.readOnly) {
      errors.push({ line: firstContentLine, message: `Field "${id}" is read-only.` });
      continue;
    }
    if (field.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        errors.push({
          line: firstContentLine,
          message: `Field "${id}" expects a finite number.`,
        });
        continue;
      }
      updates.push({ id, value: val });
      continue;
    }
    if (field.type === 'boolean') {
      if (typeof val !== 'boolean') {
        errors.push({
          line: firstContentLine,
          message: `Field "${id}" expects a boolean.`,
        });
        continue;
      }
      updates.push({ id, value: val });
      continue;
    }
    if (typeof val !== 'string') {
      errors.push({
        line: firstContentLine,
        message: `Field "${id}" expects a string.`,
      });
      continue;
    }
    updates.push({ id, value: val });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  if (updates.length === 0) {
    return {
      ok: false,
      errors: [{ line: firstContentLine, message: 'No field updates found in payload.' }],
    };
  }
  return { ok: true, updates };
}

function parseLineStatement(
  statement: string,
): { ok: true; id: string; op: DslOperator; rawValue: string } | { ok: false; error: string } {
  let cursor = 0;
  let id: string;

  if (statement.startsWith('"')) {
    let escaped = false;
    let endQuote = -1;
    for (let i = 1; i < statement.length; i += 1) {
      const ch = statement[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        endQuote = i;
        break;
      }
    }
    if (endQuote === -1) {
      return { ok: false, error: 'Unterminated quoted field ID.' };
    }
    try {
      const parsedId: unknown = JSON.parse(statement.slice(0, endQuote + 1));
      if (typeof parsedId !== 'string' || !parsedId) {
        return { ok: false, error: 'Quoted field ID must be non-empty.' };
      }
      id = parsedId;
    } catch {
      return { ok: false, error: 'Invalid quoted field ID escape sequence.' };
    }
    cursor = endQuote + 1;
  } else {
    while (cursor < statement.length) {
      const ch = statement[cursor];
      if (/\s/.test(ch)) break;
      const twoChar = statement.slice(cursor, cursor + 2);
      if (twoChar === '+=' || twoChar === '-=' || twoChar === '*=' || twoChar === '/=' || ch === '=') {
        break;
      }
      cursor += 1;
    }
    id = statement.slice(0, cursor);
    if (!id) {
      return { ok: false, error: 'Missing field ID before operator.' };
    }
  }

  while (cursor < statement.length && /\s/.test(statement[cursor])) {
    cursor += 1;
  }

  const rest = statement.slice(cursor);
  let matchedOp: DslOperator | null = null;
  for (const op of OPS) {
    if (rest.startsWith(op)) {
      matchedOp = op;
      break;
    }
  }

  if (!matchedOp) {
    return {
      ok: false,
      error: `Missing or invalid operator after "${id}" (expected =, +=, -=, *=, or /=).`,
    };
  }

  const rawValue = rest.slice(matchedOp.length).trim();
  if (!rawValue) {
    return {
      ok: false,
      error: `Missing value after operator "${matchedOp}" for "${id}".`,
    };
  }

  return { ok: true, id, op: matchedOp, rawValue };
}

/**
 * Parses either Line DSL (`<field.id> <op> <value>`) or plain JSON object fallback (`{ "<id>": <value> }`),
 * validating every target field and computing final values atomically without partial writes.
 */
export function parseAndResolveSavePatchPayload(
  rawText: string,
  pristineFieldsById: ReadonlyMap<string, SaveFieldDto>,
  modifiedFields: Readonly<SaveUpdatesPayload>,
): SavePatchParseResult {
  const lines = unwrapOuterCodeFenceLines(rawText);

  let firstContentLine = -1;
  let firstContentTrimmed = '';
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed !== '') {
      firstContentLine = i + 1;
      firstContentTrimmed = trimmed;
      break;
    }
  }

  if (firstContentLine === -1) {
    return {
      ok: false,
      errors: [{ line: 1, message: 'No field updates found in payload.' }],
    };
  }

  if (firstContentTrimmed.startsWith('{')) {
    return parseJsonObjectPayload(
      lines.join('\n').trim(),
      firstContentLine,
      pristineFieldsById,
    );
  }

  const errors: SavePatchError[] = [];
  const runningValues = new Map<string, number | string | boolean>();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const withoutComment = stripCommentOutsideQuotes(lines[i]).trim();
    if (!withoutComment) continue;

    const stmt = parseLineStatement(withoutComment);
    if (!stmt.ok) {
      errors.push({ line: lineNum, message: stmt.error });
      continue;
    }

    if (DANGEROUS_KEYS.has(stmt.id)) {
      errors.push({ line: lineNum, message: `Disallowed field key "${stmt.id}".` });
      continue;
    }

    const field = pristineFieldsById.get(stmt.id);
    if (!field) {
      errors.push({ line: lineNum, message: `Unknown field ID "${stmt.id}".` });
      continue;
    }

    if (field.readOnly) {
      errors.push({ line: lineNum, message: `Field "${stmt.id}" is read-only.` });
      continue;
    }

    const currentValue = resolveBaseFieldValue(field, modifiedFields, runningValues);
    const computed = validateAndComputeValue(field, stmt.op, stmt.rawValue, currentValue);
    if (!computed.ok) {
      errors.push({ line: lineNum, message: computed.error });
      continue;
    }

    runningValues.set(stmt.id, computed.value);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (runningValues.size === 0) {
    return {
      ok: false,
      errors: [{ line: 1, message: 'No field updates found in payload.' }],
    };
  }

  const updates: SavePatchUpdate[] = Array.from(runningValues.entries()).map(([id, value]) => ({
    id,
    value,
  }));

  return { ok: true, updates };
}
