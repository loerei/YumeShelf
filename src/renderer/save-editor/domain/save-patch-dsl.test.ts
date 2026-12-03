import { describe, it, expect } from 'vitest';
import type { SaveFieldDto } from '@yumeshelf/engine';
import {
  YUMESHELF_SAVE_PATCHER_SKILL,
  parseAndResolveSavePatchPayload,
} from './save-patch-dsl';

function makeFieldsMap(fields: SaveFieldDto[]): ReadonlyMap<string, SaveFieldDto> {
  return new Map(fields.map((f) => [f.id, f]));
}

describe('save-patch-dsl', () => {
  const sampleFields: SaveFieldDto[] = [
    { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 100, type: 'number' },
    { id: 'variables:2', tabId: 'variables', key: '2', label: 'Atk', value: 20, type: 'number' },
    { id: 'switches:5', tabId: 'switches', key: '5', label: 'Debug', value: false, type: 'boolean' },
    { id: 'actors:1.name', tabId: 'actors', key: '1.name', label: 'Name', value: 'Hero', type: 'string' },
    { id: 'meta:version', tabId: 'meta', key: 'version', label: 'Version', value: 1, type: 'number', readOnly: true },
    { id: 'section:my key', tabId: 'section', key: 'my key', label: 'Quoted Key', value: 5, type: 'number' },
  ];
  const fieldsMap = makeFieldsMap(sampleFields);

  it('includes essential contract sections in YUMESHELF_SAVE_PATCHER_SKILL', () => {
    expect(YUMESHELF_SAVE_PATCHER_SKILL).toContain('name: yumeshelf-save-patcher');
    expect(YUMESHELF_SAVE_PATCHER_SKILL).toContain('`field.id`');
    expect(YUMESHELF_SAVE_PATCHER_SKILL).toContain('# UNMATCHED:');
  });

  it('parses Line DSL operators (=, +=, -=, *=, /=), comments, fenced code blocks, and quoted IDs/strings', () => {
    const payload = [
      '```dsl',
      '# top comment',
      'variables:1 += 500 // add gold',
      'variables:2 *= 3',
      'variables:2 -= 10',
      'variables:2 /= 2 # divide result',
      'switches:5 = true',
      'actors:1.name = "Luna #1 // Star"',
      '"section:my key" += 15',
      '```',
    ].join('\n');

    const res = parseAndResolveSavePatchPayload(payload, fieldsMap, {});
    expect(res).toEqual({
      ok: true,
      updates: [
        { id: 'variables:1', value: 600 },
        { id: 'variables:2', value: 25 },
        { id: 'switches:5', value: true },
        { id: 'actors:1.name', value: 'Luna #1 // Star' },
        { id: 'section:my key', value: 20 },
      ],
    });
  });

  it('accumulates relative number math from dirty modifiedFields baseline', () => {
    const res = parseAndResolveSavePatchPayload(
      'variables:1 += 250',
      fieldsMap,
      { 'variables:1': 1000 },
    );
    expect(res).toEqual({
      ok: true,
      updates: [{ id: 'variables:1', value: 1250 }],
    });
  });

  it('supports plain JSON object fallback with full type/readOnly validation', () => {
    const okRes = parseAndResolveSavePatchPayload(
      JSON.stringify({
        'variables:1': 9999,
        'switches:5': true,
        'actors:1.name': 'Aria',
      }),
      fieldsMap,
      {},
    );
    expect(okRes).toEqual({
      ok: true,
      updates: [
        { id: 'variables:1', value: 9999 },
        { id: 'switches:5', value: true },
        { id: 'actors:1.name', value: 'Aria' },
      ],
    });

    const errRes = parseAndResolveSavePatchPayload(
      JSON.stringify({
        'variables:1': 'not-a-number',
        'meta:version': 2,
        'unknown:99': 1,
      }),
      fieldsMap,
      {},
    );
    expect(errRes.ok).toBe(false);
    if (!errRes.ok) {
      expect(errRes.errors.length).toBe(3);
    }
  });

  it('collects all line errors atomically without allowing partial valid lines through', () => {
    const payload = [
      'variables:1 = 500',
      'variables:missing = 10',
      'meta:version = 99',
      'switches:5 += true',
      'variables:2 /= 0',
      'actors:1.name = unquoted',
      '__proto__ = 1',
    ].join('\n');

    const res = parseAndResolveSavePatchPayload(payload, fieldsMap, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors).toHaveLength(6);
      expect(res.errors[0].line).toBe(2);
      expect(res.errors[0].message).toContain('Unknown field ID');
      expect(res.errors[1].line).toBe(3);
      expect(res.errors[1].message).toContain('read-only');
      expect(res.errors[2].line).toBe(4);
      expect(res.errors[2].message).toContain('boolean');
      expect(res.errors[3].line).toBe(5);
      expect(res.errors[3].message).toContain('Division by zero');
      expect(res.errors[4].line).toBe(6);
      expect(res.errors[4].message).toContain('double-quoted');
      expect(res.errors[5].line).toBe(7);
      expect(res.errors[5].message).toContain('Disallowed field key');
    }
  });

  it('rejects empty or comment-only payloads', () => {
    const commentOnly = parseAndResolveSavePatchPayload('# UNMATCHED: weapon box', fieldsMap, {});
    expect(commentOnly).toEqual({
      ok: false,
      errors: [{ line: 1, message: 'No field updates found in payload.' }],
    });
  });
});
