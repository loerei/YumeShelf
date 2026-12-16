import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { AddonActionSpec, AddonCredentialField, AddonTaskRecord } from '@yumeshelf/addons';
import type { ElectronAPI } from '../../../shared/types/ipc';
import { OverlayProvider, useOverlay } from '../../providers/OverlayProvider';
import { AddonTaskInputModal } from './AddonTaskInputModal';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_ACTION: AddonActionSpec = {
  id: 'pre-translate',
  label: 'Pre-Translate',
  description: 'Translates RPG Maker dialogue files.',
  argsTemplate: ['--lang', '{{input.targetLang}}', '--threads', '{{input.threads}}'],
  inputSchema: [
    {
      key: 'targetLang',
      type: 'select',
      label: 'Target Language',
      options: ['en', 'ja', 'zh'],
      default: 'en',
      required: true,
    },
    {
      key: 'glossary',
      type: 'string',
      label: 'Glossary Name',
      required: true,
    },
    {
      key: 'threads',
      type: 'number',
      label: 'Worker Threads',
      default: 4,
      required: true,
    },
    {
      key: 'overwrite',
      type: 'boolean',
      label: 'Overwrite Existing',
      default: false,
    },
  ],
};

const SAMPLE_CREDS: readonly AddonCredentialField[] = [
  { key: 'apiKey', label: 'API Key', required: true },
];

describe('AddonTaskInputModal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders dynamic fields with defaults, validates required fields inline without disabling Run or evicting focus, and dispatches typed inputs on valid submit', async () => {
    const runAddonTask = vi.fn(async () => ({ taskId: 'task-1' }) as unknown as AddonTaskRecord);
    const onClose = vi.fn();
    const showToast = vi.fn();

    render(
      <OverlayProvider>
        <AddonTaskInputModal
          isOpen
          gameKey="game-1"
          gameName="My RPG"
          addonId="addon-pre-tl"
          addonName="Pre-Translator"
          action={SAMPLE_ACTION}
          electronAPI={{ runAddonTask }}
          showToast={showToast}
          onClose={onClose}
          onOpenCredentialSettings={vi.fn()}
        />
      </OverlayProvider>
    );

    const langSelect = screen.getByLabelText('Target Language') as HTMLSelectElement;
    const glossaryInput = screen.getByLabelText('Glossary Name') as HTMLInputElement;
    const threadsInput = screen.getByLabelText('Worker Threads') as HTMLInputElement;
    const overwriteCheckbox = screen.getByLabelText('Overwrite Existing') as HTMLInputElement;
    const runBtn = screen.getByTestId('addon-task-run-btn') as HTMLButtonElement;

    expect(langSelect.value).toBe('en');
    expect(glossaryInput.value).toBe('');
    expect(threadsInput.value).toBe('4');
    expect(overwriteCheckbox.checked).toBe(false);

    // Submit with empty required field -> stays open, shows inline validation error, keeps Run focusable
    runBtn.focus();
    fireEvent.click(runBtn);

    expect(runAddonTask).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('addon-task-field-error-glossary')).toHaveTextContent(
      'Glossary Name is required.'
    );
    expect(runBtn).toHaveAttribute('aria-disabled', 'false');
    expect(runBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(runBtn);

    // Fill valid values and submit
    fireEvent.change(langSelect, { target: { value: 'ja' } });
    fireEvent.change(glossaryInput, { target: { value: 'rpg-terms' } });
    fireEvent.change(threadsInput, { target: { value: '8' } });
    fireEvent.click(overwriteCheckbox);

    await act(async () => {
      fireEvent.click(runBtn);
      await Promise.resolve();
    });

    expect(runAddonTask).toHaveBeenCalledTimes(1);
    expect(runAddonTask).toHaveBeenCalledWith({
      gameKey: 'game-1',
      addonId: 'addon-pre-tl',
      actionId: 'pre-translate',
      inputs: {
        targetLang: 'ja',
        glossary: 'rpg-terms',
        threads: 8,
        overwrite: true,
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('Started Pre-Translate for My RPG.');
  });

  it('guards Enter and Escape during IME composition (isComposing, keyCode 229, compositionStart) in string and number inputs', () => {
    const runAddonTask = vi.fn(async () => ({ taskId: 'task-1' }) as unknown as AddonTaskRecord);
    const onClose = vi.fn();

    render(
      <OverlayProvider>
        <AddonTaskInputModal
          isOpen
          gameKey="game-1"
          gameName="My RPG"
          addonId="addon-pre-tl"
          addonName="Pre-Translator"
          action={SAMPLE_ACTION}
          electronAPI={{ runAddonTask }}
          onClose={onClose}
          onOpenCredentialSettings={vi.fn()}
        />
      </OverlayProvider>
    );

    const glossaryInput = screen.getByLabelText('Glossary Name');
    const threadsInput = screen.getByLabelText('Worker Threads');
    fireEvent.change(glossaryInput, { target: { value: 'test' } });

    // isComposing: true on Enter & Escape
    const enterComposing = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    glossaryInput.dispatchEvent(enterComposing);
    expect(enterComposing.defaultPrevented).toBe(true);
    expect(runAddonTask).not.toHaveBeenCalled();

    const escComposing = new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    glossaryInput.dispatchEvent(escComposing);
    expect(onClose).not.toHaveBeenCalled();

    // keyCode: 229 on number input
    const enter229 = new KeyboardEvent('keydown', {
      key: 'Enter',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    threadsInput.dispatchEvent(enter229);
    expect(enter229.defaultPrevented).toBe(true);
    expect(runAddonTask).not.toHaveBeenCalled();

    const esc229 = new KeyboardEvent('keydown', {
      key: 'Escape',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    threadsInput.dispatchEvent(esc229);
    expect(onClose).not.toHaveBeenCalled();

    // compositionStart -> Escape -> compositionEnd
    fireEvent.compositionStart(glossaryInput);
    fireEvent.keyDown(glossaryInput, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.compositionEnd(glossaryInput);
  });

  it('keeps modal open, resets aria-disabled after finally, preserves Run focus, and renders inline error banner on TASK_GAME_ACTIVE_CONFLICT', async () => {
    const deferred = createDeferred<AddonTaskRecord>();
    const runAddonTask = vi.fn(() => deferred.promise);
    const onClose = vi.fn();

    render(
      <OverlayProvider>
        <AddonTaskInputModal
          isOpen
          gameKey="game-1"
          gameName="My RPG"
          addonId="addon-pre-tl"
          addonName="Pre-Translator"
          action={SAMPLE_ACTION}
          electronAPI={{ runAddonTask }}
          onClose={onClose}
          onOpenCredentialSettings={vi.fn()}
        />
      </OverlayProvider>
    );

    fireEvent.change(screen.getByLabelText('Glossary Name'), { target: { value: 'core' } });
    const runBtn = screen.getByTestId('addon-task-run-btn') as HTMLButtonElement;
    runBtn.focus();
    fireEvent.click(runBtn);

    expect(runBtn).toHaveAttribute('aria-disabled', 'true');
    expect(runBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(runBtn);

    // Duplicate click while in flight is blocked
    fireEvent.click(runBtn);
    expect(runAddonTask).toHaveBeenCalledTimes(1);

    await act(async () => {
      const err = Object.assign(new Error('Game is active'), {
        code: 'TASK_GAME_ACTIVE_CONFLICT',
      });
      deferred.reject(err);
      await Promise.resolve();
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(runBtn).toHaveAttribute('aria-disabled', 'false');
    expect(document.activeElement).toBe(runBtn);
    const errBanner = screen.getByTestId('addon-task-submit-error');
    expect(errBanner).toHaveClass('addons-banner', 'is-error');
    expect(errBanner).toHaveTextContent('Cannot run this task while the game is running.');
  });

  it('surfaces inline missing-credential banner with one-click deep-link closing addon-task-input and opening addons-manager Settings tab', async () => {
    const getAddonCredentialsStatus = vi.fn(async () => ({
      persistenceMode: 'os-keychain' as const,
      configured: { apiKey: false },
    }));

    function Harness() {
      const { isModalOpen, getModalPayload, openModal, closeModal } = useOverlay();
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              openModal('addon-task-input', {
                gameKey: 'game-1',
                gameName: 'My RPG',
                addonId: 'addon-pre-tl',
                addonName: 'Pre-Translator',
                action: SAMPLE_ACTION,
                credentialsSchema: SAMPLE_CREDS,
              })
            }
          >
            Trigger Task Modal
          </button>
          <div data-testid="manager-payload">
            {JSON.stringify(getModalPayload('addons-manager') ?? null)}
          </div>
          <div data-testid="task-modal-open">{String(isModalOpen('addon-task-input'))}</div>
          {isModalOpen('addon-task-input') && getModalPayload('addon-task-input') && (
            <AddonTaskInputModal
              isOpen
              {...getModalPayload('addon-task-input')!}
              electronAPI={{ getAddonCredentialsStatus } as Partial<ElectronAPI>}
              onClose={() => closeModal('addon-task-input')}
              onOpenCredentialSettings={(focusAddonId) => {
                closeModal('addon-task-input');
                openModal('addons-manager', {
                  focusAddonId,
                  initialDetailSubTab: 'settings',
                });
              }}
            />
          )}
        </div>
      );
    }

    render(
      <OverlayProvider>
        <Harness />
      </OverlayProvider>
    );

    fireEvent.click(screen.getByText('Trigger Task Modal'));

    const banner = await screen.findByTestId('addon-task-missing-credentials-banner');
    expect(banner).toHaveTextContent('API Key');

    fireEvent.click(screen.getByTestId('addon-task-open-credentials-btn'));
    expect(screen.getByTestId('task-modal-open')).toHaveTextContent('false');
    expect(screen.getByTestId('manager-payload')).toHaveTextContent(
      JSON.stringify({ focusAddonId: 'addon-pre-tl', initialDetailSubTab: 'settings' })
    );
  });

  it('surfaces missing-credential banner on CREDENTIAL_MISSING rejection from runAddonTask', async () => {
    const runAddonTask = vi.fn(async () => {
      throw Object.assign(new Error('CREDENTIAL_MISSING: apiKey'), {
        code: 'CREDENTIAL_MISSING',
      });
    });
    const onOpenCredentialSettings = vi.fn();

    render(
      <OverlayProvider>
        <AddonTaskInputModal
          isOpen
          gameKey="game-1"
          gameName="My RPG"
          addonId="addon-pre-tl"
          addonName="Pre-Translator"
          action={SAMPLE_ACTION}
          electronAPI={{ runAddonTask }}
          onClose={vi.fn()}
          onOpenCredentialSettings={onOpenCredentialSettings}
        />
      </OverlayProvider>
    );

    fireEvent.change(screen.getByLabelText('Glossary Name'), { target: { value: 'core' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('addon-task-run-btn'));
      await Promise.resolve();
    });

    expect(screen.getByTestId('addon-task-missing-credentials-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('addon-task-open-credentials-btn'));
    expect(onOpenCredentialSettings).toHaveBeenCalledWith('addon-pre-tl');
  });
});
