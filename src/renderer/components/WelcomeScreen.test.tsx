import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronAPI } from '../../shared/types/ipc';
import { resetLocaleCacheForTests } from '../i18n/locale-strings';
import { WelcomeScreen } from './WelcomeScreen';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function createMockApi(overrides: Partial<ElectronAPI> = {}): ElectronAPI {
  return {
    setupLibrary: vi.fn(async () => true),
    getLanguageState: vi.fn(async () => ({
      builtIn: [
        { code: 'en', nativeName: 'English', englishName: 'English' },
        { code: 'ja', nativeName: '日本語', englishName: 'Japanese' },
      ],
      installed: [],
      locales: {
        en: {
          welcome: 'Welcome to YumeShelf',
          welcome_desc: 'Choose how you want to organize your library.',
          opt_choose: 'Choose Folder',
          opt_choose_desc: 'Select an existing directory',
          opt_lazy: "I'm lazy!",
          opt_lazy_desc_prefix: 'Create',
        },
        ja: {
          welcome: 'YumeShelfへようこそ',
        },
      },
    })),
    ...overrides,
  } as unknown as ElectronAPI;
}

describe('WelcomeScreen', () => {
  beforeEach(() => {
    resetLocaleCacheForTests();
    vi.restoreAllMocks();
  });

  it('handles setup 4-state lifecycle without spinning icon on native folder picker', async () => {
    let resolveSetup!: (val: boolean) => void;
    const setupLibrary = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSetup = resolve;
        })
    );
    const onSetupSuccess = vi.fn();
    const api = createMockApi({ setupLibrary });
    const storage = createMemoryStorage();

    render(
      <WelcomeScreen electronAPI={api} storage={storage} onSetupSuccess={onSetupSuccess} />
    );

    const chooseBtn = screen.getByRole('button', { name: /Choose Folder/i });
    chooseBtn.focus();
    fireEvent.click(chooseBtn);

    expect(chooseBtn.getAttribute('aria-disabled')).toBe('true');
    expect(chooseBtn.querySelector('svg.loading-spin')).toBeNull();
    fireEvent.click(chooseBtn);
    expect(setupLibrary).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSetup(true);
    });
    await waitFor(() => {
      expect(onSetupSuccess).toHaveBeenCalledTimes(1);
    });
  });

  it('sanitizes setup errors and restores focus on dismiss', async () => {
    const api = createMockApi({
      setupLibrary: vi.fn(async () => {
        throw new Error("EACCES: permission denied, mkdir 'C:\\Users\\John Doe\\YumeShelf'");
      }),
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<WelcomeScreen electronAPI={api} storage={createMemoryStorage()} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Choose Folder/i }));
    });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('<USER_DIR>');
    expect(alert.textContent).not.toContain('John Doe');
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain('John Doe');

    const dismissBtn = screen.getByRole('button', { name: 'Dismiss setup error' });
    dismissBtn.focus();
    fireEvent.click(dismissBtn);

    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Choose Folder/i }));
  });

  it('renders inline language picker when multiple languages are available', async () => {
    const api = createMockApi();
    const storage = createMemoryStorage();

    render(<WelcomeScreen electronAPI={api} storage={storage} />);

    const jaBtn = await screen.findByRole('button', { name: '日本語' });
    expect(jaBtn).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'English' })).toHaveAttribute('aria-current', 'true');
  });
});
