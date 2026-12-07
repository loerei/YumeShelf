import { describe, expect, it } from 'vitest';
import type { TranslationErrorCode } from '@yumeshelf/translator/types';
import {
  TRANSLATION_ERROR_WIRE_PREFIX,
  VALID_TRANSLATION_ERROR_CODES,
  encodeTranslationIpcError,
  parseTranslationIpcError,
} from './translation-error-wire';

describe('translation-error-wire', () => {
  it('round-trips every valid TranslationErrorCode', () => {
    for (const code of VALID_TRANSLATION_ERROR_CODES) {
      const encoded = encodeTranslationIpcError(code, `Failed with ${code}`);
      const parsed = parseTranslationIpcError(new Error(encoded));
      expect(parsed).toEqual({
        code,
        message: `Failed with ${code}`,
      });
    }
  });

  it('includes MODEL_MISSING and WORKER_CRASHED in VALID_TRANSLATION_ERROR_CODES', () => {
    expect(VALID_TRANSLATION_ERROR_CODES.has('MODEL_MISSING')).toBe(true);
    expect(VALID_TRANSLATION_ERROR_CODES.has('WORKER_CRASHED')).toBe(true);
  });

  it('round-trips MODEL_MISSING with missingPairs', () => {
    const encoded = encodeTranslationIpcError(
      'MODEL_MISSING',
      'Missing offline models: ja-en, en-vi',
      ['ja-en', 'en-vi']
    );
    expect(parseTranslationIpcError(new Error(encoded))).toEqual({
      code: 'MODEL_MISSING',
      message: 'Missing offline models: ja-en, en-vi',
      missingPairs: ['ja-en', 'en-vi'],
    });
  });

  it('tolerates Electron ipcMain.handle error prefix before the sentinel marker', () => {
    const encoded = encodeTranslationIpcError('WORKER_CRASHED', 'Bergamot worker exited unexpectedly');
    const electronWrapped = new Error(
      `Error invoking remote method 'save-editor:translate-batch': Error: ${encoded}`
    );
    expect(parseTranslationIpcError(electronWrapped)).toEqual({
      code: 'WORKER_CRASHED',
      message: 'Bergamot worker exited unexpectedly',
    });
  });

  it('parses raw strings and plain error-like objects', () => {
    const encoded = encodeTranslationIpcError('RATE_LIMITED', 'Slow down');
    expect(parseTranslationIpcError(encoded)).toEqual({
      code: 'RATE_LIMITED',
      message: 'Slow down',
    });
    expect(parseTranslationIpcError({ message: `Prefix: ${encoded}` })).toEqual({
      code: 'RATE_LIMITED',
      message: 'Slow down',
    });
  });

  it('returns null for unknown error codes', () => {
    const unknownPayload = `${TRANSLATION_ERROR_WIRE_PREFIX}${JSON.stringify({
      code: 'UNKNOWN_CODE' as TranslationErrorCode,
      message: 'bad code',
    })}`;
    expect(parseTranslationIpcError(new Error(unknownPayload))).toBeNull();
  });

  it('returns null for malformed inputs, invalid JSON, or invalid missingPairs', () => {
    expect(parseTranslationIpcError(null)).toBeNull();
    expect(parseTranslationIpcError(undefined)).toBeNull();
    expect(parseTranslationIpcError(42)).toBeNull();
    expect(parseTranslationIpcError({})).toBeNull();
    expect(parseTranslationIpcError(new Error('plain error without sentinel'))).toBeNull();
    expect(parseTranslationIpcError(new Error(`${TRANSLATION_ERROR_WIRE_PREFIX}{not-json`))).toBeNull();
    expect(parseTranslationIpcError(new Error(`${TRANSLATION_ERROR_WIRE_PREFIX}[]`))).toBeNull();
    expect(parseTranslationIpcError(new Error(`${TRANSLATION_ERROR_WIRE_PREFIX}null`))).toBeNull();
    expect(
      parseTranslationIpcError(
        new Error(
          `${TRANSLATION_ERROR_WIRE_PREFIX}${JSON.stringify({
            code: 'MODEL_MISSING',
            message: 123,
          })}`
        )
      )
    ).toBeNull();
    expect(
      parseTranslationIpcError(
        new Error(
          `${TRANSLATION_ERROR_WIRE_PREFIX}${JSON.stringify({
            code: 'MODEL_MISSING',
            message: 'Missing',
            missingPairs: 'ja-en',
          })}`
        )
      )
    ).toBeNull();
    expect(
      parseTranslationIpcError(
        new Error(
          `${TRANSLATION_ERROR_WIRE_PREFIX}${JSON.stringify({
            code: 'MODEL_MISSING',
            message: 'Missing',
            missingPairs: ['ja-en', 42],
          })}`
        )
      )
    ).toBeNull();
  });
});
