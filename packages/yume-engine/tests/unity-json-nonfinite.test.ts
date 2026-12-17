import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import * as esmEngine from '../dist/index.js';
import {
  SaveCodecError,
  parseUnityJsonWithNonFinite,
  stringifyUnityJsonWithNonFinite,
  type UnityNonFiniteJsonOptions,
} from '../dist/index.js';

const require = createRequire(import.meta.url);
const cjsEngine = require('../dist/index.cjs') as typeof esmEngine;

// Non-executed compile-time contract checks enforced by `tsc --noEmit -p tsconfig.test.json`
const _assertNonFiniteContracts = (opts: UnityNonFiniteJsonOptions): void => {
  const _valid: UnityNonFiniteJsonOptions = { generateNonce: () => 'abc123' };
  void _valid;

  // @ts-expect-error: generateNonce must return string, not number
  const _invalidGenerator: UnityNonFiniteJsonOptions = { generateNonce: () => 123 };
  void _invalidGenerator;

  // @ts-expect-error: excess properties must be rejected on UnityNonFiniteJsonOptions
  const _excessProp: UnityNonFiniteJsonOptions = { generateNonce: () => 'ok', unknownFlag: true };
  void _excessProp;

  // @ts-expect-error: generateNonce is readonly and cannot be mutated
  opts.generateNonce = () => 'mutated';

  const _parsedUnknown = parseUnityJsonWithNonFinite('{}');
  // @ts-expect-error: parseUnityJsonWithNonFinite must return unknown, not any
  const _mustRejectImplicitNumber: number = _parsedUnknown;
  void _mustRejectImplicitNumber;
};
void _assertNonFiniteContracts;

describe('Unity Non-Finite JSON Lexer & Serializer (@yumeshelf/engine)', () => {
  it('takes the fast strict JSON path without allocating nonces on valid strict JSON and non-matching SyntaxErrors', () => {
    let callCount = 0;
    const spyOpts: UnityNonFiniteJsonOptions = {
      generateNonce: () => {
        callCount += 1;
        return `nonce_${callCount}`;
      },
    };

    const strictParsed = parseUnityJsonWithNonFinite('{"s":"Infinity","n":42}', spyOpts) as Record<
      string,
      unknown
    >;
    assert.deepEqual(strictParsed, { s: 'Infinity', n: 42 });
    assert.equal(callCount, 0);

    assert.throws(() => parseUnityJsonWithNonFinite('{invalid}', spyOpts), SyntaxError);
    assert.equal(callCount, 0);
  });

  it('parses and serializes bare Infinity, -Infinity, and NaN in objects, arrays, and root scalars with mutation round-trip', () => {
    // Root scalars
    assert.equal(parseUnityJsonWithNonFinite('Infinity'), Number.POSITIVE_INFINITY);
    assert.equal(parseUnityJsonWithNonFinite('-Infinity'), Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(parseUnityJsonWithNonFinite('NaN')));

    assert.equal(stringifyUnityJsonWithNonFinite(Number.POSITIVE_INFINITY), 'Infinity');
    assert.equal(stringifyUnityJsonWithNonFinite(Number.NEGATIVE_INFINITY), '-Infinity');
    assert.equal(stringifyUnityJsonWithNonFinite(Number.NaN), 'NaN');

    // Objects & arrays + mutation round-trip with tab indentation
    const raw = '{"hp":100,"posInf":Infinity,"negInf":-Infinity,"nanVal":NaN,"arr":[1,Infinity,-Infinity,NaN]}';
    const parsed = parseUnityJsonWithNonFinite(raw) as {
      hp: number;
      posInf: number;
      negInf: number;
      nanVal: number;
      arr: number[];
    };

    assert.equal(parsed.hp, 100);
    assert.equal(parsed.posInf, Number.POSITIVE_INFINITY);
    assert.equal(parsed.negInf, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(parsed.nanVal));
    assert.equal(parsed.arr[0], 1);
    assert.equal(parsed.arr[1], Number.POSITIVE_INFINITY);
    assert.equal(parsed.arr[2], Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(parsed.arr[3]));

    // Mutate sibling finite field and re-serialize with '\t' indent
    parsed.hp = 999;
    const serialized = stringifyUnityJsonWithNonFinite(parsed, '\t');
    assert.ok(serialized.includes('\t"hp": 999,'));
    assert.ok(serialized.includes('\t"posInf": Infinity,'));
    assert.ok(serialized.includes('\t"negInf": -Infinity,'));
    assert.ok(serialized.includes('\t"nanVal": NaN,'));

    const reparsed = parseUnityJsonWithNonFinite(serialized) as typeof parsed;
    assert.equal(reparsed.hp, 999);
    assert.equal(reparsed.posInf, Number.POSITIVE_INFINITY);
    assert.equal(reparsed.negInf, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(reparsed.nanVal));
    assert.equal(reparsed.arr[1], Number.POSITIVE_INFINITY);
    assert.equal(reparsed.arr[2], Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(reparsed.arr[3]));
  });

  it('preserves string literals, escaped quotes/backslashes, object keys, and .toJSON() string outputs verbatim', () => {
    const raw =
      '{"Infinity":"Infinity","-Infinity":"-Infinity","NaN":"NaN","escaped":"say \\"Infinity\\" \\\\ NaN","real":Infinity}';
    const parsed = parseUnityJsonWithNonFinite(raw) as Record<string, unknown>;
    assert.equal(parsed['Infinity'], 'Infinity');
    assert.equal(parsed['-Infinity'], '-Infinity');
    assert.equal(parsed['NaN'], 'NaN');
    assert.equal(parsed['escaped'], 'say "Infinity" \\ NaN');
    assert.equal(parsed['real'], Number.POSITIVE_INFINITY);

    const withToJson = {
      a: {
        toJSON() {
          return 'Infinity';
        },
      },
      b: {
        toJSON() {
          return 'NaN';
        },
      },
      c: Number.POSITIVE_INFINITY,
    };
    const out = stringifyUnityJsonWithNonFinite(withToJson);
    assert.equal(out, '{"a":"Infinity","b":"NaN","c":Infinity}');
    const reparsed = parseUnityJsonWithNonFinite(out) as Record<string, unknown>;
    assert.equal(reparsed.a, 'Infinity');
    assert.equal(reparsed.b, 'NaN');
    assert.equal(reparsed.c, Number.POSITIVE_INFINITY);
  });

  it('rejects invalid key-position tokens, identifier substrings, and non-string inputs with SyntaxError', () => {
    assert.throws(() => parseUnityJsonWithNonFinite('{"a": 1, Infinity : 2}'), SyntaxError);
    assert.throws(() => parseUnityJsonWithNonFinite('{ NaN : 1 }'), SyntaxError);
    assert.throws(() => parseUnityJsonWithNonFinite('{"a": InfinityFoo}'), SyntaxError);
    assert.throws(() => parseUnityJsonWithNonFinite('{"a": NaNBar}'), SyntaxError);
    assert.throws(() => parseUnityJsonWithNonFinite('{"a": -InfinityBaz}'), SyntaxError);
    assert.throws(
      () => parseUnityJsonWithNonFinite(undefined as unknown as string),
      SyntaxError
    );
  });

  it('rejects non-serializable root undefined with SaveCodecError("PARSE_FAILED") on both ESM and CJS', () => {
    assert.throws(
      () => stringifyUnityJsonWithNonFinite(undefined),
      (err: unknown) => err instanceof SaveCodecError && err.code === 'PARSE_FAILED'
    );
    assert.throws(
      () => cjsEngine.stringifyUnityJsonWithNonFinite(undefined),
      (err: unknown) => err instanceof cjsEngine.SaveCodecError && err.code === 'PARSE_FAILED'
    );
  });

  it('regenerates nonces deterministically on colliding string literals and colliding non-finite object keys across ESM and CJS', () => {
    const engines = [
      { label: 'ESM', parse: parseUnityJsonWithNonFinite, stringify: stringifyUnityJsonWithNonFinite },
      {
        label: 'CJS',
        parse: cjsEngine.parseUnityJsonWithNonFinite,
        stringify: cjsEngine.stringifyUnityJsonWithNonFinite,
      },
    ] as const;

    for (const { parse, stringify } of engines) {
      const collidingNonce = 'deadbeef01';
      const freshNonce = 'cafebabe02';
      const collidingLiteral = `__YUME_NF_${collidingNonce}_INF__`;

      // (a) Colliding string literal in parse
      let parseCalls = 0;
      const parseQueue = [collidingNonce, freshNonce];
      const parsed = parse(
        `{"literal":"${collidingLiteral}","v":Infinity}`,
        {
          generateNonce: () => parseQueue[parseCalls++] ?? 'fallback',
        }
      ) as Record<string, unknown>;
      assert.equal(parseCalls, 2);
      assert.equal(parsed.literal, collidingLiteral);
      assert.equal(parsed.v, Number.POSITIVE_INFINITY);

      // (a) Colliding string literal in stringify
      let strCalls = 0;
      const strQueue = [collidingNonce, freshNonce];
      const strOut = stringify(
        { literal: collidingLiteral, v: Number.POSITIVE_INFINITY },
        null,
        {
          generateNonce: () => strQueue[strCalls++] ?? 'fallback',
        }
      );
      assert.equal(strCalls, 2);
      assert.equal(strOut, `{"literal":"${collidingLiteral}","v":Infinity}`);

      // (b) Colliding object key whose own value is non-finite in stringify
      let keyCalls = 0;
      const keyQueue = [collidingNonce, freshNonce];
      const keyOut = stringify(
        { [collidingLiteral]: Number.POSITIVE_INFINITY },
        null,
        {
          generateNonce: () => keyQueue[keyCalls++] ?? 'fallback',
        }
      );
      assert.equal(keyCalls, 2);
      assert.equal(keyOut, `{"${collidingLiteral}":Infinity}`);
      const keyReparsed = parse(keyOut) as Record<string, unknown>;
      assert.equal(keyReparsed[collidingLiteral], Number.POSITIVE_INFINITY);
    }
  });

  it('enforces custom generateNonce validation and 16-attempt fallback across both parse and stringify', () => {
    const colliding = 'always_collides_1';
    const collidingLiteral = `__YUME_NF_${colliding}_INF__`;

    // (a) Always colliding -> 16 attempts then CSPRNG fallback
    let parseCollideCalls = 0;
    const parsedA = parseUnityJsonWithNonFinite(
      `{"literal":"${collidingLiteral}","v":Infinity}`,
      {
        generateNonce: () => {
          parseCollideCalls += 1;
          return colliding;
        },
      }
    ) as Record<string, unknown>;
    assert.equal(parseCollideCalls, 16);
    assert.equal(parsedA.literal, collidingLiteral);
    assert.equal(parsedA.v, Number.POSITIVE_INFINITY);

    let strCollideCalls = 0;
    const strA = stringifyUnityJsonWithNonFinite(
      { v: Number.POSITIVE_INFINITY, literal: collidingLiteral },
      2,
      {
        generateNonce: () => {
          strCollideCalls += 1;
          return colliding;
        },
      }
    );
    assert.equal(strCollideCalls, 16);
    assert.ok(strA.includes(`"literal": "${collidingLiteral}"`));
    assert.ok(strA.includes('"v": Infinity'));

    // (b) Empty string or undefined -> ignored and falls back cleanly
    for (const badVal of ['', undefined as unknown as string]) {
      let pCalls = 0;
      const parsedB = parseUnityJsonWithNonFinite('{"v":Infinity}', {
        generateNonce: () => {
          pCalls += 1;
          return badVal;
        },
      }) as Record<string, unknown>;
      assert.equal(pCalls, 16);
      assert.equal(parsedB.v, Number.POSITIVE_INFINITY);

      let sCalls = 0;
      const strB = stringifyUnityJsonWithNonFinite({ v: Number.POSITIVE_INFINITY }, null, {
        generateNonce: () => {
          sCalls += 1;
          return badVal;
        },
      });
      assert.equal(sCalls, 16);
      assert.equal(strB, '{"v":Infinity}');
    }

    // (c) Injection attempt 'bad"nonce\\inject' -> rejected by allowlist regex and falls back cleanly
    let pInjectCalls = 0;
    const parsedC = parseUnityJsonWithNonFinite('{"v":-Infinity,"n":NaN}', {
      generateNonce: () => {
        pInjectCalls += 1;
        return 'bad"nonce\\inject';
      },
    }) as Record<string, unknown>;
    assert.equal(pInjectCalls, 16);
    assert.equal(parsedC.v, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(parsedC.n));

    let sInjectCalls = 0;
    const strC = stringifyUnityJsonWithNonFinite(
      { v: Number.NEGATIVE_INFINITY, n: Number.NaN },
      null,
      {
        generateNonce: () => {
          sInjectCalls += 1;
          return 'bad"nonce\\inject';
        },
      }
    );
    assert.equal(sInjectCalls, 16);
    assert.equal(strC, '{"v":-Infinity,"n":NaN}');
    assert.equal(strC.includes('__YUME_NF_'), false);
  });

  it('restores non-finite leaves at deep nesting (depth = 200) without stack overflow or leaked sentinels', () => {
    const depth = 200;
    const open = '{"nested":'.repeat(depth);
    const leaf = '{"pos":Infinity,"neg":-Infinity,"nan":NaN}';
    const close = '}'.repeat(depth);
    const deepJson = `${open}${leaf}${close}`;

    const parsed = parseUnityJsonWithNonFinite(deepJson) as Record<string, unknown>;
    let cursor: Record<string, unknown> = parsed;
    for (let i = 0; i < depth; i += 1) {
      cursor = cursor.nested as Record<string, unknown>;
    }

    assert.equal(cursor.pos, Number.POSITIVE_INFINITY);
    assert.equal(cursor.neg, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(cursor.nan));
    assert.equal(stringifyUnityJsonWithNonFinite(parsed).includes('__YUME_NF_'), false);
  });

  it('parses and re-serializes a ~2 MB (15,000+ record) Fungus-shaped payload within CI latency ceiling', () => {
    const recordCount = 18_000;
    const parts: string[] = ['{"flowchart":"Main","variables":['];
    for (let i = 0; i < recordCount; i += 1) {
      const sep = i === 0 ? '' : ',';
      let floatToken = '12.5';
      if (i % 300 === 0) floatToken = 'Infinity';
      else if (i % 300 === 100) floatToken = '-Infinity';
      else if (i % 300 === 200) floatToken = 'NaN';
      parts.push(
        `${sep}{"key":"var_${i}_padding_name_0123456789","type":"FloatVariable","floatVal":${floatToken},"label":"say \\"Infinity\\" ok"}`
      );
    }
    parts.push(']}');
    const largeJson = parts.join('');
    assert.ok(largeJson.length >= 2_000_000, `Expected ~2 MB fixture, got ${largeJson.length} bytes`);

    const t0 = performance.now();
    const parsed = parseUnityJsonWithNonFinite(largeJson) as {
      flowchart: string;
      variables: Array<{ key: string; floatVal: number; label: string }>;
    };
    const serialized = stringifyUnityJsonWithNonFinite(parsed);
    const elapsedMs = performance.now() - t0;

    assert.equal(parsed.flowchart, 'Main');
    assert.equal(parsed.variables.length, recordCount);
    assert.equal(parsed.variables[0].floatVal, Number.POSITIVE_INFINITY);
    assert.equal(parsed.variables[100].floatVal, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(parsed.variables[200].floatVal));
    assert.equal(parsed.variables[1].floatVal, 12.5);
    assert.equal(parsed.variables[0].label, 'say "Infinity" ok');
    assert.equal(serialized.includes('__YUME_NF_'), false);
    assert.ok(serialized.includes('"floatVal":Infinity'));
    assert.ok(serialized.includes('"floatVal":-Infinity'));
    assert.ok(serialized.includes('"floatVal":NaN'));
    assert.ok(elapsedMs < 5_000, `Expected < 5000ms for ~2MB round-trip, got ${elapsedMs.toFixed(1)}ms`);
  });

  it('serializes non-cyclic shared DAG references cleanly while rejecting cyclic objects with TypeError', () => {
    const shared = { x: Number.POSITIVE_INFINITY };
    const dagOut = stringifyUnityJsonWithNonFinite({ a: shared, b: shared });
    assert.equal(dagOut, '{"a":{"x":Infinity},"b":{"x":Infinity}}');

    const cyclic: Record<string, unknown> = { x: Number.POSITIVE_INFINITY };
    cyclic.self = cyclic;
    assert.throws(() => stringifyUnityJsonWithNonFinite(cyclic), TypeError);
  });

  it('strips prototype-pollution keys on both strict fast path and non-finite fallback path', () => {
    const strictMalicious =
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"v":42}';
    const strictParsed = parseUnityJsonWithNonFinite(strictMalicious) as Record<string, unknown>;
    assert.equal(strictParsed.v, 42);
    assert.equal(Object.hasOwn(strictParsed, '__proto__'), false);
    assert.equal(Object.hasOwn(strictParsed, 'constructor'), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).x, undefined);

    const nonFiniteMalicious =
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"v":Infinity}';
    const nfParsed = parseUnityJsonWithNonFinite(nonFiniteMalicious) as Record<string, unknown>;
    assert.equal(nfParsed.v, Number.POSITIVE_INFINITY);
    assert.equal(Object.hasOwn(nfParsed, '__proto__'), false);
    assert.equal(Object.hasOwn(nfParsed, 'constructor'), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).x, undefined);
  });
});
