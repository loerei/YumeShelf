import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LineBufferedProgressParser,
  MAX_TASK_STEP_CHARS,
  createSecretRedactor,
  interpolateTaskArgs,
  isAddonError,
  redactSecretValues,
  validateTaskActionInputs,
  type AddonActionInputField,
  type AddonConfigField,
} from '../dist/index.js';

const BUILT_INS = {
  gameDir: '/games/my-rpg',
  gameExe: '/games/my-rpg/Game.exe',
  gameKey: 'f95:12345',
  addonDir: '/addons/pre-translator',
};

describe('validateTaskActionInputs', () => {
  const schema: readonly AddonActionInputField[] = [
    { key: 'targetLang', type: 'select', label: 'Target Language', options: ['en', 'ja', 'zh'], required: true },
    { key: 'threads', type: 'number', label: 'Threads', default: 4 },
    { key: 'overwrite', type: 'boolean', label: 'Overwrite', default: false },
    { key: 'note', type: 'string', label: 'Note' },
  ];

  it('validates declared inputs, applies defaults, and omits unset optional fields', () => {
    const validated = validateTaskActionInputs(schema, { targetLang: 'en' });
    assert.deepEqual(validated, {
      targetLang: 'en',
      threads: 4,
      overwrite: false,
    });
  });

  it('rejects undeclared input keys attempting to shadow addonSettings or prototype keys', () => {
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', apiEndpoint: 'https://evil.example' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', constructor: 'polluted' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    assert.throws(
      () => validateTaskActionInputs(undefined, { extra: 'shadow' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });

  it('rejects invalid types, non-finite numbers, invalid select options, missing required fields, and NUL bytes', () => {
    // Missing required
    assert.throws(
      () => validateTaskActionInputs(schema, {}),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    // Invalid select option
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'fr' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    // Non-finite number
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', threads: Number.NaN }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', threads: Number.POSITIVE_INFINITY }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    // Wrong boolean type
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', overwrite: 'true' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    // NUL byte in string
    assert.throws(
      () => validateTaskActionInputs(schema, { targetLang: 'en', note: 'hello\0world' }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });
});

describe('interpolateTaskArgs', () => {
  it('enforces strict precedence: builtIns > actionInputs > addonSettings without shell expansion', () => {
    const args = interpolateTaskArgs(
      [
        'translate',
        '--dir',
        '{{gameDir}}',
        '--exe',
        '{{gameExe}}',
        '--key',
        '{{gameKey}}',
        '--addon',
        '{{addonDir}}',
        '--lang',
        '{{targetLang}}',
        '--model',
        '{{model}}',
      ],
      {
        builtIns: BUILT_INS,
        actionInputs: {
          // Attempt to override built-in gameDir must lose to builtIns
          gameDir: '/evil/override',
          targetLang: 'en; rm -rf /',
        },
        addonSettings: {
          targetLang: 'ja',
          model: 'gpt-4o-mini',
        },
      }
    );

    assert.deepEqual(args, [
      'translate',
      '--dir',
      '/games/my-rpg',
      '--exe',
      '/games/my-rpg/Game.exe',
      '--key',
      'f95:12345',
      '--addon',
      '/addons/pre-translator',
      '--lang',
      'en; rm -rf /',
      '--model',
      'gpt-4o-mini',
    ]);
  });

  it('interpolates {{addonDataDir}} from builtIns with strict precedence over actionInputs and addonSettings', () => {
    const args = interpolateTaskArgs(
      ['--data', '{{addonDataDir}}', '--cache={{addonDataDir}}/cache'],
      {
        builtIns: {
          ...BUILT_INS,
          addonDataDir: '/user-data/addon-data/pre-translator',
        },
        actionInputs: { addonDataDir: '/evil/input' },
        addonSettings: { addonDataDir: '/evil/setting' },
      }
    );
    assert.deepEqual(args, [
      '--data',
      '/user-data/addon-data/pre-translator',
      '--cache=/user-data/addon-data/pre-translator/cache',
    ]);

    assert.throws(
      () =>
        interpolateTaskArgs(['--data', '{{addonDataDir}}'], {
          builtIns: BUILT_INS,
        }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });

  it('rejects FORBIDDEN_KEYS, Object.prototype keys like toString/valueOf, credential.*, secret.*, and unknown required placeholders', () => {
    const badTemplates = [
      ['{{__proto__}}'],
      ['{{constructor}}'],
      ['{{prototype}}'],
      ['{{toString}}'],
      ['{{valueOf}}'],
      ['{{credential.apiKey}}'],
      ['{{secret.token}}'],
      ['{{unknownRequired}}'],
    ];

    for (const tpl of badTemplates) {
      assert.throws(
        () =>
          interpolateTaskArgs(tpl, {
            builtIns: BUILT_INS,
            actionInputs: {},
            addonSettings: {},
          }),
        (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT',
        `Expected template ${JSON.stringify(tpl)} to throw TASK_INVALID_INPUT`
      );
    }
  });

  it('prunes optional flag+value pairs when optional placeholder is undefined or empty string', () => {
    const inputSchema: readonly AddonActionInputField[] = [
      { key: 'targetLang', type: 'string', label: 'Target Lang', required: false },
      { key: 'profile', type: 'string', label: 'Profile', required: false },
    ];

    const args = interpolateTaskArgs(
      ['run', '--dir', '{{gameDir}}', '--lang', '{{targetLang}}', '--profile={{profile}}', '--verbose'],
      {
        builtIns: BUILT_INS,
        actionInputs: { targetLang: '' },
        addonSettings: {},
        inputSchema,
      }
    );

    assert.deepEqual(args, ['run', '--dir', '/games/my-rpg', '--verbose']);
  });

  it('rejects NUL bytes in template or interpolated values', () => {
    assert.throws(
      () => interpolateTaskArgs(['--arg', 'bad\0token'], { builtIns: BUILT_INS }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
    assert.throws(
      () =>
        interpolateTaskArgs(['--arg', '{{note}}'], {
          builtIns: BUILT_INS,
          actionInputs: { note: 'has\0null' },
        }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });

  it('enforces 4-tier precedence (builtIns > actionInputs > addonSettings > configSchema.default) and prunes unset optional configSchema keys', () => {
    const configSchema: readonly AddonConfigField[] = [
      { key: 'gameDir', type: 'string', label: 'Game Dir', default: '/schema/dir' },
      { key: 'targetLang', type: 'string', label: 'Target Lang', default: 'ja' },
      { key: 'model', type: 'string', label: 'Model', default: 'gpt-4o-mini' },
      { key: 'provider', type: 'string', label: 'Provider', default: 'openai' },
      { key: 'customPrompt', type: 'string', label: 'Custom Prompt', required: false },
      { key: 'glossaryPath', type: 'string', label: 'Glossary' },
    ];

    const args = interpolateTaskArgs(
      [
        '--dir',
        '{{gameDir}}',
        '--lang',
        '{{targetLang}}',
        '--model',
        '{{model}}',
        '--provider',
        '{{provider}}',
        '--prompt',
        '{{customPrompt}}',
        '--glossary',
        '{{glossaryPath}}',
      ],
      {
        builtIns: BUILT_INS,
        actionInputs: { gameDir: '/input/dir', targetLang: 'en' },
        addonSettings: { targetLang: 'zh', model: 'claude-3-5-sonnet' },
        configSchema,
      }
    );

    assert.deepEqual(args, [
      '--dir',
      '/games/my-rpg',
      '--lang',
      'en',
      '--model',
      'claude-3-5-sonnet',
      '--provider',
      'openai',
    ]);
  });

  it('prevents optional configSchema keys from overriding inputSchema required: true fields', () => {
    const inputSchema: readonly AddonActionInputField[] = [
      { key: 'targetLang', type: 'string', label: 'Target Lang', required: true },
    ];
    const configSchema: readonly AddonConfigField[] = [
      { key: 'targetLang', type: 'string', label: 'Target Lang', required: false },
    ];

    assert.throws(
      () =>
        interpolateTaskArgs(['--lang', '{{targetLang}}'], {
          builtIns: BUILT_INS,
          inputSchema,
          configSchema,
        }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });

  it('preserves explicit empty-string, 0, and false addonSettings overrides over configSchema defaults', () => {
    const configSchema: readonly AddonConfigField[] = [
      { key: 'model', type: 'string', label: 'Model', default: 'gpt-4o-mini', required: false },
      { key: 'threads', type: 'number', label: 'Threads', default: 4 },
      { key: 'dryRun', type: 'boolean', label: 'Dry Run', default: true },
    ];

    const args = interpolateTaskArgs(
      ['--model', '{{model}}', '--threads', '{{threads}}', '--dry-run', '{{dryRun}}'],
      {
        builtIns: BUILT_INS,
        addonSettings: { model: '', threads: 0, dryRun: false },
        configSchema,
      }
    );

    assert.deepEqual(args, ['--threads', '0', '--dry-run', 'false']);
  });

  it('falls through on undefined, NaN, and non-primitive entries in actionInputs and addonSettings without interpolating NaN or [object Object]', () => {
    const configSchema: readonly AddonConfigField[] = [
      { key: 'model', type: 'string', label: 'Model', default: 'gpt-4o-mini', required: false },
      { key: 'threads', type: 'number', label: 'Threads', default: 4, required: false },
      { key: 'optBad', type: 'string', label: 'Optional Bad', required: false },
      { key: 'reqBad', type: 'string', label: 'Required Bad', required: true },
    ];

    // actionInputs undefined / NaN fall through to addonSettings / configSchema.default
    const fromActionFallthrough = interpolateTaskArgs(
      ['--model', '{{model}}', '--threads', '{{threads}}'],
      {
        builtIns: BUILT_INS,
        actionInputs: { model: undefined, threads: Number.NaN },
        addonSettings: { model: 'from-settings' },
        configSchema,
      }
    );
    assert.deepEqual(fromActionFallthrough, ['--model', 'from-settings', '--threads', '4']);

    // addonSettings undefined / NaN / non-primitive fall back to finite configSchema.default or prune when optional
    const fromSettingsFallthrough = interpolateTaskArgs(
      ['--model', '{{model}}', '--threads', '{{threads}}', '--bad', '{{optBad}}'],
      {
        builtIns: BUILT_INS,
        addonSettings: {
          model: undefined,
          threads: Number.NaN,
          optBad: {} as unknown as string,
        },
        configSchema,
      }
    );
    assert.deepEqual(fromSettingsFallthrough, ['--model', 'gpt-4o-mini', '--threads', '4']);

    // Required configSchema key with malformed non-primitive addonSettings and no default throws TASK_INVALID_INPUT
    assert.throws(
      () =>
        interpolateTaskArgs(['--req', '{{reqBad}}'], {
          builtIns: BUILT_INS,
          addonSettings: { reqBad: {} as unknown as string },
          configSchema,
        }),
      (err: unknown) => isAddonError(err) && err.code === 'TASK_INVALID_INPUT'
    );
  });
});

describe('LineBufferedProgressParser', () => {
  it('parses chunked json-stream across CRLF and LF, clamps percent, ignores non-JSON, truncates oversized step, and flushes EOF', () => {
    const parser = new LineBufferedProgressParser({ format: 'json-stream' });
    const hugeStep = 'S'.repeat(1500);

    const u1 = parser.push('noise line\r\n{"percent": 12.5, "step": "');
    assert.deepEqual(u1, []);

    const u2 = parser.push(`${hugeStep}"}\r\n{"percent": 140, "message": "done"}`);
    assert.equal(u2.length, 1);
    assert.equal(u2[0].percent, 12.5);
    assert.equal(u2[0].step?.length, MAX_TASK_STEP_CHARS);
    assert.equal(u2[0].step, 'S'.repeat(MAX_TASK_STEP_CHARS));

    // Final line without trailing newline is parsed on flush()
    const u3 = parser.flush();
    assert.deepEqual(u3, [{ percent: 100, step: 'done' }]);
  });

  it('parses percent mode and clamps values to [0, 100]', () => {
    const parser = new LineBufferedProgressParser({ format: 'percent' });
    const updates = [
      ...parser.push(Buffer.from('Working 25% complete\nNext 105.5%\r\nNo percent here\n99.2%')),
      ...parser.flush(),
    ];
    assert.deepEqual(updates, [
      { percent: 25, step: null },
      { percent: 100, step: null },
      { percent: 99.2, step: null },
    ]);
  });

  it('parses regex mode with capture group 1 (percent) and optional group 2 (step truncated to 256 chars)', () => {
    const parser = new LineBufferedProgressParser({
      format: 'regex',
      progressRegex: 'Progress:\\s*(\\d+(?:\\.\\d+)?)%(?:\\s*-\\s*(.+))?',
    });
    const longStep = 'X'.repeat(400);
    const updates = [
      ...parser.push(`Progress: 42% - ${longStep}\nProgress: 80%\n`),
      ...parser.flush(),
    ];
    assert.equal(updates.length, 2);
    assert.equal(updates[0].percent, 42);
    assert.equal(updates[0].step?.length, MAX_TASK_STEP_CHARS);
    assert.deepEqual(updates[1], { percent: 80, step: null });
  });

  it('enforces 64 KiB max line buffer cap and recovers cleanly on the next newline', () => {
    const parser = new LineBufferedProgressParser({
      format: 'percent',
      maxLineBufferBytes: 1024,
    });
    const oversized = 'A'.repeat(2000) + ' 50%';
    const u1 = parser.push(oversized);
    assert.deepEqual(u1, []);
    const u2 = parser.push('\nProgress 75%\n');
    assert.deepEqual(u2, [{ percent: 75, step: null }]);
  });
});

describe('createSecretRedactor and redactSecretValues', () => {
  it('redacts raw and URL-encoded secrets longest-first while ignoring values shorter than 4 chars', () => {
    const redactor = createSecretRedactor([
      'abc', // < 4 chars, ignored
      'sk-secret',
      'sk-secret+plus/slash=1',
    ]);

    const input =
      'abc token=sk-secret+plus/slash=1 url=https://api.example/?k=sk-secret%2Bplus%2Fslash%3D1 other=sk-secret';
    const output = redactor(input);

    assert.equal(
      output,
      'abc token=[REDACTED] url=https://api.example/?k=[REDACTED] other=[REDACTED]'
    );
    assert.equal(
      redactSecretValues('Bearer top-secret-key!', ['top-secret-key!']),
      'Bearer [REDACTED]'
    );
  });
});
