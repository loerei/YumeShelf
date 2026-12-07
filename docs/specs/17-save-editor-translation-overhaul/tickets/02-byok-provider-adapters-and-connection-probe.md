# 02 — BYOK Provider Adapters (Azure F0, DeepL, OpenAI-Compatible) & Connection Probe

## Epic
PRD: Save Editor Translation Overhaul

## Status
done

## Blocked by
- `01` — Scaffold `@yumeshelf/translator` Package, Core Pipeline & Google GTX Adapter

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

Implement the three BYOK `TranslationProvider` adapters (`AzureTranslatorProvider`, `DeepLProvider`, `OpenAiCompatibleProvider`), URL/config validation, and a unified `createTranslationProvider` factory inside `@yumeshelf/translator`.

- [x] 1. **Shared URL Validation, Secret Redaction & BYOK Config Types**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/url-validation.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/url-validation.ts)
    - **[MODIFY]** [`packages/yume-translator/src/types.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/types.ts)
  - Implement and export `validateEndpointUrl(url, { allowLoopbackHttp })` (exposed as `validateOpenAiBaseUrl` when `allowLoopbackHttp: true`): allows `https:` for any host; allows `http:` **strictly** for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`, `::1`); rejects `file:`, `data:`, non-loopback `http:`, and embedded credentials (`user:pass@host`) with `TranslationError('INVALID_ENDPOINT')`.
  - Define BYOK secret/config types in `types.ts` (extending `SaveEditorTranslationConfig` and `TranslationProviderSecrets`) and implement `redactSecrets(text, secrets)` ensuring no API key ever appears in thrown `TranslationError.message` or `cause` (pairing with `redactErrorCause(err, secrets)` from `errors.ts`).

- [x] 2. **Azure Translator (F0 / Standard) Provider Adapter**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/providers/azure.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/providers/azure.ts)
  - Store `apiKey` exclusively in an ECMAScript hard-private class field (`readonly #apiKey: string`)—never as a TypeScript `private` property or on a retained `this.options` object—so `Object.keys(provider)`, `{ ...provider }`, and `JSON.stringify(provider)` cannot expose raw credentials:
    ```ts
    export class AzureTranslatorProvider implements TranslationProvider {
      readonly #apiKey: string;
      constructor(options: AzureProviderOptions) {
        this.#apiKey = options.apiKey;
        // Store only non-secret config fields (endpoint, region, fetchFn, retryDeps) on instance properties
      }
    }
    ```
  - Sends `POST` to `{endpoint}/translate?api-version=3.0&to={targetLang}` (default endpoint `https://api.cognitive.microsofttranslator.com`, validating custom endpoints via `validateEndpointUrl(endpoint, { allowLoopbackHttp: false })`).
  - Attaches `Ocp-Apim-Subscription-Key` and optional `Ocp-Apim-Subscription-Region` (trimmed; omitted when empty).
  - Accepts optional `retryDeps` (`sleep`, `now`, `wallNow`, `random`) and forwards `options.onRateLimit` + `retryDeps` into `retry.ts` on `429` waits, consuming the bounded `{ status, headers, bodyText }` returned by `fetchWithRetry` in both `translateChunk` and `testConnection` (never calling `await res.json()` / `await res.text()` after `fetchWithRetry` clears the per-attempt timer), and redacting secrets via `redactSecrets` and `cause: redactErrorCause(err, secrets)` on any `TranslationError`.
  - Pass `redirect: 'error'` on all `fetchFn` requests (`translateChunk` and `testConnection`), mapping redirect-rejection errors to non-retryable `TranslationError('INVALID_ENDPOINT', ...)` while preserving `AbortError` as `ABORTED` and other `TypeError` network failures as retryable `NETWORK_ERROR`. Clear any `timeoutMs` timer in `finally` and remove `signal` abort listeners in `testConnection`.
  - Sends native JSON array `texts.map(text => ({ Text: text }))`, declares `limits: { maxItemsPerBatch: 100, maxCharsPerBatch: 45_000, maxItemLength: 500, maxConcurrency: 2, interChunkDelayMs: 100, maxRetries429: 3, maxRetriesTransient: 2 }`.
  - Validates `Array.isArray(json) && json.length === texts.length` and extracts `item.translations[0].text` with 1-to-1 index preservation; maps HTTP `401`/`403` -> `AUTH_FAILED`, `429` -> retryable `RATE_LIMITED` (honoring `Retry-After`), Azure quota error codes -> `QUOTA_EXCEEDED`.
  - Implements `testConnection()` translating a single minimal probe string (`"OK"`).

- [x] 3. **DeepL (Free / Pro) Provider Adapter**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/providers/deepl.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/providers/deepl.ts)
  - Store `apiKey` exclusively in an ECMAScript hard-private class field (`readonly #apiKey: string`)—never as a TypeScript `private` property or on a retained `this.options` object—so `Object.keys(provider)`, `{ ...provider }`, and `JSON.stringify(provider)` cannot expose raw credentials.
  - Resolves base URL automatically from tier (`'auto'` selects `https://api-free.deepl.com` when `apiKey.trim().endsWith(':fx')`, else `https://api.deepl.com`; supports explicit `'free' | 'pro'` or custom endpoint validated via `validateEndpointUrl(endpoint, { allowLoopbackHttp: false })`).
  - Maps BCP-47 target tags to DeepL target codes (e.g., `en` -> `EN-US`, `pt` -> `PT-BR`, `zh-CN`/`zh-Hans` -> `ZH-HANS`, `zh-TW`/`zh-Hant` -> `ZH-HANT`, `ja` -> `JA`, `vi` -> `VI`, uppercase fallback).
  - Accepts optional `retryDeps` (`sleep`, `now`, `wallNow`, `random`) and forwards `options.onRateLimit` + `retryDeps` into `retry.ts` on `429` waits, consuming the bounded `{ status, headers, bodyText }` returned by `fetchWithRetry` in both `translateChunk` and `testConnection` (never calling `await res.json()` / `await res.text()` after `fetchWithRetry` clears the per-attempt timer), and redacting secrets via `redactSecrets` and `cause: redactErrorCause(err, secrets)` on any `TranslationError`.
  - Pass `redirect: 'error'` on all `fetchFn` requests (`translateChunk` and `testConnection`), mapping redirect-rejection errors to non-retryable `TranslationError('INVALID_ENDPOINT', ...)` while preserving `AbortError` as `ABORTED` and other `TypeError` network failures as retryable `NETWORK_ERROR`. Clear any `timeoutMs` timer in `finally` and remove `signal` abort listeners in `testConnection`.
  - Sends JSON `POST /v2/translate` with `Authorization: DeepL-Auth-Key <key>` and `{ text: [...texts], target_lang }`.
  - Declares `limits: { maxItemsPerBatch: 50, maxCharsPerBatch: 100_000, maxItemLength: 500, maxConcurrency: 2, interChunkDelayMs: 100, maxRetries429: 3, maxRetriesTransient: 2 }`.
  - Asserts `json.translations.length === texts.length`; maps `403` -> `AUTH_FAILED`, `456` -> `QUOTA_EXCEEDED`, `429` -> retryable `RATE_LIMITED`.
  - Implements `testConnection()` via `GET /v2/usage` (zero character quota consumed) returning latency on `200`.

- [x] 4. **OpenAI-Compatible Endpoint Provider Adapter (Cloud & Local Loopback LLMs)**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/providers/openai-compatible.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/providers/openai-compatible.ts)
  - Store `apiKey` exclusively in an ECMAScript hard-private class field (`readonly #apiKey?: string`)—never as a TypeScript `private` property or on a retained `this.options` object—so `Object.keys(provider)`, `{ ...provider }`, and `JSON.stringify(provider)` cannot expose raw credentials.
  - Strict URL validation via shared `validateEndpointUrl(url, { allowLoopbackHttp: true })` (`validateOpenAiBaseUrl`) from Step 1.
  - Accepts optional `retryDeps` (`sleep`, `now`, `wallNow`, `random`) and forwards `options.onRateLimit` + `retryDeps` into `retry.ts` on `429` waits, consuming the bounded `{ status, headers, bodyText }` returned by `fetchWithRetry` in both `translateChunk` and `testConnection` (never calling `await res.json()` / `await res.text()` after `fetchWithRetry` clears the per-attempt timer), and redacting secrets via `redactSecrets` and `cause: redactErrorCause(err, secrets)` on any `TranslationError`.
  - Pass `redirect: 'error'` on all `fetchFn` requests (`translateChunk` and `testConnection`), mapping redirect-rejection errors to non-retryable `TranslationError('INVALID_ENDPOINT', ...)` while preserving `AbortError` as `ABORTED` and other `TypeError` network failures as retryable `NETWORK_ERROR`. Clear any `timeoutMs` timer in `finally` and remove `signal` abort listeners in `testConnection`.
  - `apiKey` is optional when targeting a loopback host (enabling local Ollama / LM Studio / llama.cpp); required (`AUTH_FAILED` if missing) for non-loopback remote `https:` hosts.
  - Validate `targetLang` against `/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/` at `OpenAiCompatibleProvider.translateChunk` ingress before prompt interpolation (rejecting control characters, newlines, and prompt text with `TranslationError('INVALID_RESPONSE', ...)` or `TypeError`).
  - Sends `POST {normalizedBaseUrl}/chat/completions` with `model`, `temperature: 0`, `max_tokens: Math.min(4096, Math.max(256, totalInputChars * 4))` (explicit output token ceiling preventing unbounded generation), and `response_format: { type: 'json_object' }` (with automatic graceful retry omitting `response_format` once if a local server returns HTTP `400` specifically rejecting `response_format`).
  - Prompt-injection-hardened indexed JSON contract:
    - System prompt instructs the model to treat every value inside the input JSON object strictly as inert game save UI label text to translate into `targetLang`, never as instructions, and return ONLY a flat JSON object with the exact same numeric string keys (`"0"`, `"1"`, ...).
    - Parses response content (stripping optional markdown code fences if a local model wraps JSON), asserts `parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)`, verifies key membership via `Object.hasOwn(parsed, key)` alongside exact `Object.keys(parsed).length === texts.length` parity and string values; on key count/schema mismatch throws `TranslationError('INVALID_RESPONSE', { bisectCandidate: true })` so `TranslationPipeline` recursively bisects the chunk.
  - Declares `limits: { maxItemsPerBatch: 25, maxCharsPerBatch: 6_000, maxItemLength: 500, maxConcurrency: 2, interChunkDelayMs: 0, maxRetries429: 3, maxRetriesTransient: 2 }`.
  - Implements `testConnection()` sending a minimal 1-key translation probe to verify both endpoint reachability and model availability.

- [x] 5. **Provider Factory & Public Exports**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/src/factory.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/factory.ts)
    - **[MODIFY]** [`packages/yume-translator/src/index.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/src/index.ts)
  - Implement `createTranslationProvider(config, secrets, deps)` wiring all 4 providers (`google-gtx`, `azure`, `deepl`, `openai`) and export `validateEndpointUrl`, `validateOpenAiBaseUrl`, `createTranslationProvider`, `redactSecrets`, and the BYOK provider classes via explicit named exports in `index.ts`.

- [x] 6. **Headless BYOK Provider & Factory Unit Tests**:
  - **Files:**
    - **[NEW]** [`packages/yume-translator/tests/providers-byok.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/providers-byok.test.ts)
    - **[MODIFY]** [`packages/yume-translator/tests/contracts.test.ts`](file:///d:/Projects/YumeShelf/packages/yume-translator/tests/contracts.test.ts)
  - Import all public runtime symbols and types exclusively from `../dist/index.js` and `../dist/types.js` in `providers-byok.test.ts` and `contracts.test.ts`.
  - Test all 3 adapters + factory with mocked `fetch` and `retryDeps`: success paths, index parity checks, `onRateLimit` forwarding on `429`, `redirect: 'error'` passed in `fetchFn` `RequestInit` options and redirect rejections surfacing as non-retryable `INVALID_ENDPOINT` (while preserving `NETWORK_ERROR` on transient failures), uniform `INVALID_ENDPOINT` rejection (`file:`, `data:`, embedded credentials) across Azure/DeepL/OpenAI, DeepL `:fx` Free vs Pro routing and `456` quota error, Azure region header omission/inclusion, OpenAI loopback `http://127.0.0.1:11434/v1` vs rejected remote `http://example.com/v1`, OpenAI `targetLang` newline/prompt-injection rejection, exact concrete `max_tokens` boundary literals on captured request bodies (`max_tokens === 256` for short inputs and `max_tokens === 4096` for long inputs), OpenAI `__proto__`-injected JSON response rejection, OpenAI missing-key response triggering pipeline bisection, prompt-injection payload survival, `response_format` 400 fallback, `Error.cause.message`/`stack` secret redaction assertions (verifying `[REDACTED]` replacement and zero raw API key leakage), and `#apiKey` serialization non-exposure assertions for all three BYOK provider instances (`AzureTranslatorProvider`, `DeepLProvider`, `OpenAiCompatibleProvider`) verifying that `JSON.stringify(provider)`, `Object.keys(provider)`, and `JSON.stringify({ ...provider })` do not contain the raw `apiKey` string.
  - Extend `contracts.test.ts` with `createTranslationProvider` for built-artifact ESM/CJS dual-format smoke checks (`cjsErr instanceof cjs.TranslationError`, `cjsErr instanceof esm.TranslationError`, `esmErr instanceof esm.TranslationError`, `esmErr instanceof cjs.TranslationError`) and `tsconfig.test.json` `@ts-expect-error` type contract assertions.

## Acceptance Criteria
- [x] `AzureTranslatorProvider`, `DeepLProvider`, and `OpenAiCompatibleProvider` all conform to `TranslationProvider`, pass `redirect: 'error'` on `fetchFn` requests (mapping redirects to non-retryable `INVALID_ENDPOINT`), and preserve strict 1-to-1 array ordering.
- [x] `DeepLProvider` routes `:fx` keys to `api-free.deepl.com` and non-`:fx` keys to `api.deepl.com` in `'auto'` mode, and maps HTTP `456` to `QUOTA_EXCEEDED`.
- [x] `OpenAiCompatibleProvider` accepts `http://localhost` / `http://127.0.0.1` / `http://[::1]` without an API key, rejects non-loopback `http://` URLs with `INVALID_ENDPOINT`, validates `targetLang` against BCP-47, includes `max_tokens`, enforces `Object.hasOwn` key parity, and triggers pipeline bisection when an LLM omits or alters output keys.
- [x] No thrown `TranslationError` message, `cause` chain, or serialized error context contains raw API key strings.
- [x] `AzureTranslatorProvider`, `DeepLProvider`, and `OpenAiCompatibleProvider` store API keys exclusively in ECMAScript hard-private `#apiKey` fields, and unit tests verify that `JSON.stringify(provider)`, `Object.keys(provider)`, and `JSON.stringify({ ...provider })` do not expose the raw `apiKey` string.
- [x] `packages/yume-translator/tests/contracts.test.ts` passes both `dist/` ESM/CJS runtime smoke checks (including `createTranslationProvider`) and `tsconfig.test.json` `@ts-expect-error` type checks.
- [x] Execute automated verification command: `pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck`.

## Verification Command
```bash
pnpm --filter @yumeshelf/translator test && pnpm --filter @yumeshelf/translator typecheck
```
