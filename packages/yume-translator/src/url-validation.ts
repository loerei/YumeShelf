import { TranslationError } from './errors.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export interface ValidateEndpointUrlOptions {
  readonly allowLoopbackHttp: boolean;
}

export function validateEndpointUrl(
  rawUrl: string,
  options: ValidateEndpointUrlOptions
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new TranslationError('INVALID_ENDPOINT', 'Endpoint URL must not be empty');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TranslationError('INVALID_ENDPOINT', 'Endpoint URL is not a valid URL');
  }

  if (parsed.username || parsed.password) {
    throw new TranslationError('INVALID_ENDPOINT', 'Endpoint URL must not contain embedded credentials');
  }

  if (parsed.protocol === 'https:') {
    return trimmed.replace(/\/+$/, '');
  }

  if (parsed.protocol === 'http:') {
    if (options.allowLoopbackHttp && isLoopbackHostname(parsed.hostname)) {
      return trimmed.replace(/\/+$/, '');
    }
    throw new TranslationError(
      'INVALID_ENDPOINT',
      'HTTP endpoint URLs are only permitted for loopback hosts (localhost, 127.0.0.1, [::1])'
    );
  }

  throw new TranslationError(
    'INVALID_ENDPOINT',
    `Unsupported endpoint URL protocol "${parsed.protocol}"`
  );
}

export function validateOpenAiBaseUrl(rawUrl: string): string {
  return validateEndpointUrl(rawUrl, { allowLoopbackHttp: true });
}
