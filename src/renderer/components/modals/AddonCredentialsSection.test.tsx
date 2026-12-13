import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AddonCredentialField } from '@yumeshelf/addons';
import enLocale from '../../../locales/builtins/en.json';
import type { AddonCredentialsStatusIpcResult, ElectronAPI } from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { AddonCredentialsSection } from './AddonCredentialsSection';

const STRINGS = enLocale.strings as unknown as LocaleStrings;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SCHEMA: readonly AddonCredentialField[] = [
  {
    key: 'apiKey',
    label: 'API Key',
    description: 'Used to authenticate translation requests.',
    required: true,
  },
  {
    key: 'orgToken',
    label: 'Organization Token',
  },
];

describe('AddonCredentialsSection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders loading -> ready with os-keychain and session-memory badges, never pre-fills secrets, and handles non-optimistic save/clear with aria-disabled focus retention', async () => {
    const statusDeferred = createDeferred<AddonCredentialsStatusIpcResult>();
    const saveDeferred = createDeferred<void>();
    const clearDeferred = createDeferred<void>();

    const api: Pick<
      ElectronAPI,
      'getAddonCredentialsStatus' | 'setAddonCredential' | 'deleteAddonCredential'
    > = {
      getAddonCredentialsStatus: vi.fn(() => statusDeferred.promise),
      setAddonCredential: vi.fn(() => saveDeferred.promise),
      deleteAddonCredential: vi.fn(() => clearDeferred.promise),
    };

    render(
      <AddonCredentialsSection
        addonId="addon-translator"
        credentialsSchema={SCHEMA}
        electronAPI={api}
        strings={STRINGS}
      />
    );

    expect(screen.getByTestId('addon-credentials-loading')).toBeInTheDocument();

    await act(async () => {
      statusDeferred.resolve({
        persistenceMode: 'session-memory',
        configured: { apiKey: false, orgToken: true },
      });
      await Promise.resolve();
    });

    const persistenceBadge = screen.getByTestId('addon-credentials-persistence-badge');
    expect(persistenceBadge).toHaveClass('is-warning');
    expect(persistenceBadge).toHaveTextContent('Session memory only');

    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
    expect(screen.getByTestId('addon-credential-status-orgToken')).toHaveTextContent('Configured');

    const apiKeyInput = screen.getByTestId('addon-credential-input-apiKey') as HTMLInputElement;
    const orgTokenInput = screen.getByTestId('addon-credential-input-orgToken') as HTMLInputElement;
    expect(apiKeyInput.type).toBe('password');
    expect(apiKeyInput.value).toBe('');
    expect(orgTokenInput.value).toBe('');

    // Enter secret and click Save -> non-optimistic, aria-disabled retains focus, blocks duplicates
    fireEvent.change(apiKeyInput, { target: { value: 'sk-secret-123' } });
    const saveBtn = screen.getByTestId('addon-credential-save-apiKey') as HTMLButtonElement;
    saveBtn.focus();
    fireEvent.click(saveBtn);

    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(saveBtn);
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
    expect(apiKeyInput.value).toBe('sk-secret-123');

    // Duplicate click while in flight is ignored
    fireEvent.click(saveBtn);
    expect(api.setAddonCredential).toHaveBeenCalledTimes(1);
    expect(api.setAddonCredential).toHaveBeenCalledWith(
      'addon-translator',
      'apiKey',
      'sk-secret-123'
    );

    // Resolve save -> clears draft input and updates badge to Configured
    await act(async () => {
      saveDeferred.resolve();
      await Promise.resolve();
    });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'false');
    expect(apiKeyInput.value).toBe('');
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent('Configured');

    // Clear orgToken -> non-optimistic, aria-disabled retains focus, blocks duplicates
    const clearBtn = screen.getByTestId('addon-credential-clear-orgToken') as HTMLButtonElement;
    clearBtn.focus();
    fireEvent.click(clearBtn);

    expect(clearBtn).toHaveAttribute('aria-disabled', 'true');
    expect(clearBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(clearBtn);
    expect(screen.getByTestId('addon-credential-status-orgToken')).toHaveTextContent('Configured');

    fireEvent.click(clearBtn);
    expect(api.deleteAddonCredential).toHaveBeenCalledTimes(1);
    expect(api.deleteAddonCredential).toHaveBeenCalledWith('addon-translator', 'orgToken');

    await act(async () => {
      clearDeferred.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('addon-credential-status-orgToken')).toHaveTextContent(
      'Not configured'
    );
  });

  it('preserves draft input and shows inline error banner when setAddonCredential rejects', async () => {
    const api: Pick<
      ElectronAPI,
      'getAddonCredentialsStatus' | 'setAddonCredential' | 'deleteAddonCredential'
    > = {
      getAddonCredentialsStatus: vi.fn(async () => ({
        persistenceMode: 'os-keychain' as const,
        configured: { apiKey: false },
      })),
      setAddonCredential: vi.fn(async () => {
        throw new Error('Keychain locked');
      }),
      deleteAddonCredential: vi.fn(async () => undefined),
    };

    render(
      <AddonCredentialsSection
        addonId="addon-translator"
        credentialsSchema={[SCHEMA[0]]}
        electronAPI={api}
        strings={STRINGS}
      />
    );

    await screen.findByTestId('addon-credentials-list');
    const input = screen.getByTestId('addon-credential-input-apiKey') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'my-draft-key' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('addon-credential-save-apiKey'));
      await Promise.resolve();
    });

    expect(input.value).toBe('my-draft-key');
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
    const errBanner = screen.getByTestId('addon-credential-error-apiKey');
    expect(errBanner).toHaveClass('addons-banner', 'is-error');
    expect(errBanner).toHaveTextContent('Keychain locked');
  });

  it('renders inline error banner with working Retry button when getAddonCredentialsStatus rejects', async () => {
    const getStatus = vi
      .fn<() => Promise<AddonCredentialsStatusIpcResult>>()
      .mockRejectedValueOnce(new Error('Vault read failed'))
      .mockResolvedValueOnce({
        persistenceMode: 'os-keychain',
        configured: { apiKey: true },
      });

    render(
      <AddonCredentialsSection
        addonId="addon-translator"
        credentialsSchema={[SCHEMA[0]]}
        electronAPI={{ getAddonCredentialsStatus: getStatus }}
        strings={STRINGS}
      />
    );

    const errorBanner = await screen.findByTestId('addon-credentials-error');
    expect(errorBanner).toHaveClass('addons-banner', 'is-error');
    expect(errorBanner).toHaveTextContent('Vault read failed');

    await act(async () => {
      fireEvent.click(screen.getByTestId('addon-credentials-retry-btn'));
      await Promise.resolve();
    });

    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent('Configured');
  });

  it('guards Enter keydown against IME composition (isComposing, keyCode 229, compositionStart) and submits on normal Enter', async () => {
    const setAddonCredential = vi.fn(async () => undefined);
    render(
      <AddonCredentialsSection
        addonId="addon-translator"
        credentialsSchema={[SCHEMA[0]]}
        electronAPI={{
          getAddonCredentialsStatus: vi.fn(async () => ({
            persistenceMode: 'os-keychain' as const,
            configured: { apiKey: false },
          })),
          setAddonCredential,
        }}
        strings={STRINGS}
      />
    );

    await screen.findByTestId('addon-credentials-list');
    const input = screen.getByTestId('addon-credential-input-apiKey');
    fireEvent.change(input, { target: { value: 'ime-secret' } });

    // isComposing: true
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(setAddonCredential).not.toHaveBeenCalled();

    // keyCode: 229
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(setAddonCredential).not.toHaveBeenCalled();

    // compositionStart -> Enter -> compositionEnd
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(setAddonCredential).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    // Normal Enter submits
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
      await Promise.resolve();
    });
    expect(setAddonCredential).toHaveBeenCalledTimes(1);
    expect(setAddonCredential).toHaveBeenCalledWith('addon-translator', 'apiKey', 'ime-secret');
  });

  it('discards stale getAddonCredentialsStatus responses when addonId changes or Retry supersedes an in-flight request', async () => {
    const firstDeferred = createDeferred<AddonCredentialsStatusIpcResult>();
    const secondDeferred = createDeferred<AddonCredentialsStatusIpcResult>();

    const getStatus = vi
      .fn<(addonId: string) => Promise<AddonCredentialsStatusIpcResult>>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);

    const { rerender } = render(
      <AddonCredentialsSection
        addonId="addon-a"
        credentialsSchema={[SCHEMA[0]]}
        electronAPI={{ getAddonCredentialsStatus: getStatus }}
        strings={STRINGS}
      />
    );

    // Change addonId while first request is still pending
    rerender(
      <AddonCredentialsSection
        addonId="addon-b"
        credentialsSchema={[SCHEMA[0]]}
        electronAPI={{ getAddonCredentialsStatus: getStatus }}
        strings={STRINGS}
      />
    );

    // Resolve newer request first
    await act(async () => {
      secondDeferred.resolve({
        persistenceMode: 'os-keychain',
        configured: { apiKey: false },
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );

    // Late resolution of first (stale) request must be discarded
    await act(async () => {
      firstDeferred.resolve({
        persistenceMode: 'session-memory',
        configured: { apiKey: true },
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('addon-credential-status-apiKey')).toHaveTextContent(
      'Not configured'
    );
    expect(screen.getByTestId('addon-credentials-persistence-badge')).toHaveTextContent(
      'OS Keychain'
    );
  });
});
