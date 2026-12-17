import { SaveCodecError } from '@yumeshelf/engine';

export function createAbortError(message = 'Operation aborted', cause?: unknown): Error {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.name = 'AbortError';
  return err;
}

export interface Es3RecoveryParams<T> {
  readonly initialErr: unknown;
  readonly resolveEs3Candidates?: (signal?: AbortSignal) => Promise<string[]>;
  readonly onEs3CandidateMatched?: (password: string) => void;
  readonly signal?: AbortSignal;
  readonly shouldCancel?: () => boolean;
  readonly retryEs3WithPassword: (password: string) => Promise<T>;
}

export async function recoverFromEs3KeyFailure<T>(params: Es3RecoveryParams<T>): Promise<T> {
  const {
    initialErr,
    resolveEs3Candidates,
    onEs3CandidateMatched,
    signal,
    shouldCancel,
    retryEs3WithPassword,
  } = params;

  if (
    !(
      initialErr instanceof SaveCodecError &&
      (initialErr.code === 'ES3_KEY_REQUIRED' || initialErr.code === 'ES3_KEY_INVALID')
    ) ||
    !resolveEs3Candidates
  ) {
    throw initialErr;
  }

  if (shouldCancel?.() || signal?.aborted) {
    throw createAbortError();
  }
  const localController = signal ? null : new AbortController();
  const effectiveSignal = signal ?? localController!.signal;
  let candidates: string[];
  try {
    candidates = await resolveEs3Candidates(effectiveSignal);
  } catch (extractErr: unknown) {
    if (extractErr instanceof Error && extractErr.name === 'AbortError') {
      throw extractErr;
    }
    throw initialErr;
  }

  if (shouldCancel?.() || effectiveSignal.aborted) {
    throw createAbortError();
  }

  for (const candidate of candidates) {
    if (shouldCancel?.() || effectiveSignal.aborted) {
      throw createAbortError();
    }
    try {
      const matchedValue = await retryEs3WithPassword(candidate);
      if (shouldCancel?.() || effectiveSignal.aborted) {
        throw createAbortError();
      }
      onEs3CandidateMatched?.(candidate);
      return matchedValue;
    } catch (err: unknown) {
      if (
        err instanceof SaveCodecError &&
        (err.code === 'ES3_KEY_INVALID' || err.code === 'ES3_KEY_REQUIRED')
      ) {
        continue;
      }
      throw err;
    }
  }

  throw initialErr;
}
