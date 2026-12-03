export type Es3KeyErrorKind = 'required' | 'invalid';

/**
 * Parses structured ES3 key error markers from `save-editor:load-data` error messages.
 */
export function parseEs3KeyError(errorMessage: unknown): Es3KeyErrorKind | null {
  if (typeof errorMessage !== 'string') return null;
  if (errorMessage.includes('[ES3_KEY_INVALID]')) return 'invalid';
  if (errorMessage.includes('[ES3_KEY_REQUIRED]')) return 'required';
  return null;
}
