import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import type { NormalizedSaveDto, SaveFieldDto } from '@yumeshelf/engine/types';
import {
  TRANSLATION_ERROR_WIRE_PREFIX,
  encodeTranslationIpcError,
} from '../../../shared/translation-error-wire';
import { SaveEditorSearchBar } from './SaveEditorSearchBar';
import {
  createSaveEditorStore,
  SaveEditorStoreProvider,
  useActiveTabFields,
} from '../store/save-editor-store';
import type { UiStorageAdapter } from '../../state/ui-runtime-state';
import type {
  ElectronAPI,
  SaveEditorTranslateProgressPayload,
  SaveEditorTranslationConfigStatus,
  TestSaveEditorTranslationResult,
  TranslationCacheStats,
} from '../../../shared/types/ipc';

const flushPromises = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
};

function createMockDto(
  fileName = 'file1.rpgsave',
  fields?: SaveFieldDto[]
): NormalizedSaveDto {
  return {
    gameKey: 'game-1',
    fileName,
    strategy: 'rpg-maker-mv',
    tabs: [
      { id: 'variables', label: 'Variables', count: 2 },
      { id: 'switches', label: 'Switches', count: 1 },
    ],
    fields: fields ?? [
      {
        id: 'variables:1',
        tabId: 'variables',
        key: '1',
        label: 'Hero HP/MP',
        value: 100,
        type: 'number',
      },
      {
        id: 'variables:2',
        tabId: 'variables',
        key: '2',
        label: 'Yes/No Flag',
        value: 'Active',
        type: 'string',
      },
    ],
  };
}

function createMockElectronAPI(
  overrides: Partial<ElectronAPI> = {}
): ElectronAPI & {
  emitProgress: (payload: SaveEditorTranslateProgressPayload) => void;
} {
  const progressListeners = new Set<(payload: SaveEditorTranslateProgressPayload) => void>();
  const defaultConfigStatus: SaveEditorTranslationConfigStatus = {
    config: { provider: 'google-gtx' },
    persistenceMode: 'os-keychain',
    configured: { azure: false, deepl: false, openai: false },
  };
  const defaultCacheStats: TranslationCacheStats = {
    totalEntries: 0,
    totalBytes: 0,
    languages: {},
  };

  const baseMock = {
    loadTranslations: vi.fn().mockResolvedValue({}),
    saveTranslations: vi.fn().mockResolvedValue({ ok: true }),
    translateBatch: vi.fn().mockImplementation(async (texts: string[]) => {
      const out: Record<string, string> = {};
      for (const t of texts) {
        out[t] = `[TL] ${t}`;
      }
      return out;
    }),
    cancelTranslateBatch: vi.fn().mockResolvedValue({ cancelled: true }),
    onTranslateProgress: vi.fn((cb: (payload: SaveEditorTranslateProgressPayload) => void) => {
      progressListeners.add(cb);
      return () => {
        progressListeners.delete(cb);
      };
    }),
    getTranslationConfig: vi.fn().mockResolvedValue(defaultConfigStatus),
    updateTranslationConfig: vi.fn().mockResolvedValue(defaultConfigStatus),
    testTranslationProvider: vi.fn().mockResolvedValue({ ok: true, latencyMs: 10 } satisfies TestSaveEditorTranslationResult),
    getTranslationCacheStats: vi.fn().mockResolvedValue(defaultCacheStats),
    clearTranslationCache: vi.fn().mockResolvedValue({ ok: true, clearedEntries: 0 }),
    clearSaveEs3Password: vi.fn().mockResolvedValue({ ok: true }),
  } satisfies Partial<ElectronAPI>;

  return {
    ...baseMock,
    ...overrides,
    emitProgress: (payload: SaveEditorTranslateProgressPayload) => {
      for (const cb of [...progressListeners]) {
        cb(payload);
      }
    },
  } as ElectronAPI & {
    emitProgress: (payload: SaveEditorTranslateProgressPayload) => void;
  };
}

function createMemoryStorage(
  initial: Record<string, string> = {}
): UiStorageAdapter {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: vi.fn((k: string) => (map.has(k) ? map.get(k)! : null)),
    setItem: vi.fn((k: string, v: string) => {
      map.set(k, v);
    }),
    removeItem: vi.fn((k: string) => {
      map.delete(k);
    }),
  };
}

const ActiveFieldsProbe: React.FC = () => {
  const fields = useActiveTabFields();
  return (
    <ul data-testid="active-fields">
      {fields.map((f) => (
        <li key={f.id}>{f.label}</li>
      ))}
    </ul>
  );
};

describe('SaveEditorSearchBar', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('debounces search query updates by 150ms, flushes synchronously on Enter keydown, and preserves slash labels ("HP/MP", "Yes/No")', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());
    const mockApi = createMockElectronAPI();

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
        <ActiveFieldsProbe />
      </SaveEditorStoreProvider>
    );

    const searchInput = screen.getByRole('searchbox', {
      name: /search variables/i,
    });

    fireEvent.change(searchInput, { target: { value: 'HP/MP' } });
    expect(searchInput).toHaveValue('HP/MP');
    expect(store.getSnapshot().searchQuery).toBe('');

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(store.getSnapshot().searchQuery).toBe('');

    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(store.getSnapshot().searchQuery).toBe('HP/MP');
    expect(screen.getByTestId('active-fields').textContent).toBe('Hero HP/MP');

    // Enter keydown immediately clears pending timer and flushes synchronously
    fireEvent.change(searchInput, { target: { value: 'Yes/No' } });
    expect(store.getSnapshot().searchQuery).toBe('HP/MP');

    fireEvent.keyDown(searchInput, { key: 'Enter', code: 'Enter' });
    expect(store.getSnapshot().searchQuery).toBe('Yes/No');
    expect(screen.getByTestId('active-fields').textContent).toBe('Yes/No Flag');
  });

  it('synchronously flushes pending search debounce query when switching category tabs without aborting in-flight translation', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());

    let resolveTranslate!: (val: Record<string, string>) => void;
    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation(
        () =>
          new Promise<Record<string, string>>((r) => {
            resolveTranslate = r;
          })
      ),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    fireEvent.click(translateBtn);
    expect(store.getSnapshot().isTranslating).toBe(true);

    const searchInput = screen.getByRole('searchbox', {
      name: /search variables/i,
    });
    fireEvent.change(searchInput, { target: { value: 'Active' } });
    expect(store.getSnapshot().searchQuery).toBe('');

    // Switch category tab while debounce timer is in-flight
    act(() => {
      store.setActiveTab('switches');
    });

    // Pending search query flushed synchronously to store, and translation stays active
    expect(store.getSnapshot().searchQuery).toBe('Active');
    expect(searchInput).toHaveValue('Active');
    expect(store.getSnapshot().isTranslating).toBe(true);
    expect(mockApi.cancelTranslateBatch).not.toHaveBeenCalled();

    await act(async () => {
      resolveTranslate({ 'Hero HP/MP': '英雄 HP/MP' });
      await vi.runAllTimersAsync();
    });
    expect(store.getSnapshot().isTranslating).toBe(false);
  });

  it('synchronizes search input when store searchQuery is modified externally, and resets draftQuery on file switch, idle, or error without mutating store on unmount', () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto('slot1.sav'));
    const mockApi = createMockElectronAPI();

    const { unmount } = render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const searchInput = screen.getByRole('searchbox', {
      name: /search variables/i,
    });

    // 1. Dispatched query cleared externally
    fireEvent.change(searchInput, { target: { value: 'Hero' } });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(store.getSnapshot().searchQuery).toBe('Hero');

    act(() => {
      store.setSearchQuery('');
    });
    expect(searchInput).toHaveValue('');

    // 2. Buffered in-flight draftQuery reset on setFileLoading
    fireEvent.change(searchInput, { target: { value: 'Buffered' } });
    expect(searchInput).toHaveValue('Buffered');
    act(() => {
      store.setFileLoading('slot2.sav');
    });
    expect(searchInput).toHaveValue('');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(store.getSnapshot().searchQuery).toBe('');

    // 3. Buffered in-flight draftQuery reset on setFileError and setFileIdle
    act(() => {
      store.setFileLoaded(createMockDto('slot2.sav'));
    });
    fireEvent.change(searchInput, { target: { value: 'ErrorTest' } });
    act(() => {
      store.setFileError('slot2.sav', 'Read failed');
    });
    expect(searchInput).toHaveValue('');

    act(() => {
      store.setFileLoaded(createMockDto('slot2.sav'));
    });
    fireEvent.change(searchInput, { target: { value: 'IdleTest' } });
    act(() => {
      store.setFileIdle();
    });
    expect(searchInput).toHaveValue('');

    // 4. Unmount with pending debounce timer does NOT mutate store
    act(() => {
      store.setFileLoaded(createMockDto('slot2.sav'));
    });
    fireEvent.change(searchInput, { target: { value: 'UnmountPending' } });
    unmount();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(store.getSnapshot().searchQuery).toBe('');
  });

  it('resolves yumeshelf_lang from injectable storage?: UiStorageAdapter seam and hydrates persisted translations via loadTranslations', async () => {
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());
    const storage = createMemoryStorage({ yumeshelf_lang: 'ja-JP' });
    const mockApi = createMockElectronAPI({
      loadTranslations: vi.fn().mockResolvedValue({
        'Hero HP/MP': '勇者 HP/MP',
      }),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar storage={storage} />
      </SaveEditorStoreProvider>
    );

    expect(storage.getItem).toHaveBeenCalledWith('yumeshelf_lang');
    expect(mockApi.loadTranslations).toHaveBeenCalledWith('ja-JP');

    await act(async () => {
      await flushPromises();
    });

    expect(store.getSnapshot().translations['Hero HP/MP']).toBe('勇者 HP/MP');
  });

  it('renders inline vector SVG icon on .translate-btn, sets aria-disabled="true" and .loading without native disabled, and retains focus across start and completion', async () => {
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());

    let resolveBatch!: (res: Record<string, string>) => void;
    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation(
        () =>
          new Promise<Record<string, string>>((r) => {
            resolveBatch = r;
          })
      ),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    const svg = translateBtn.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('stroke', 'currentColor');
    expect(svg).toHaveAttribute('aria-hidden', 'true');

    translateBtn.focus();
    expect(document.activeElement).toBe(translateBtn);

    fireEvent.click(translateBtn);

    expect(translateBtn).toHaveClass('translate-btn', 'loading');
    expect(translateBtn).toHaveAttribute('aria-disabled', 'true');
    expect(translateBtn).not.toBeDisabled();
    expect(document.activeElement).toBe(translateBtn);

    // Immediate pre-chunk progress initialization (CLS = 0)
    expect(screen.getByRole('status')).toHaveTextContent('0 / 2');

    await act(async () => {
      resolveBatch({
        'Hero HP/MP': '勇者 HP/MP',
        'Yes/No Flag': 'はい/いいえ',
      });
      await flushPromises();
    });

    expect(translateBtn).not.toHaveClass('loading');
    expect(translateBtn).toHaveAttribute('aria-disabled', 'false');
    expect(document.activeElement).toBe(translateBtn);
    expect(screen.getByRole('status')).toHaveTextContent(
      'All labels translated'
    );
  });

  it('sends >100 untranslated labels in a single translateBatch call without choking timeoutMs to watchdogTimeoutMs, skips >500-char labels, and handles {} fallback', async () => {
    const store = createSaveEditorStore('game-1');
    store.setTranslations({ 'Cached Label': 'キャッシュ済み' });

    const manyFields: SaveFieldDto[] = Array.from({ length: 120 }, (_, i) => ({
      id: `v:${i + 1}`,
      tabId: 'variables',
      key: String(i + 1),
      label: `Field_${i + 1}`,
      value: i,
      type: 'number',
    }));
    manyFields.push(
      { id: 'v:num', tabId: 'variables', key: 'num', label: '12345', value: 1, type: 'number' },
      { id: 'v:cached', tabId: 'variables', key: 'cached', label: 'Cached Label', value: 1, type: 'number' },
      { id: 'v:proto', tabId: 'variables', key: 'proto', label: 'toString', value: 1, type: 'number' },
      { id: 'v:over500', tabId: 'variables', key: 'over500', label: 'X'.repeat(501), value: 1, type: 'number' }
    );

    store.setFileLoaded(createMockDto('slot1.sav', manyFields));
    const mockApi = createMockElectronAPI();

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar watchdogTimeoutMs={30000} targetLang="en" />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    await act(async () => {
      fireEvent.click(translateBtn);
      await flushPromises();
    });

    // 120 Field_* + 'toString' = 121 labels in 1 call; >500-char label skipped; timeoutMs omitted (not 30000)
    expect(mockApi.translateBatch).toHaveBeenCalledTimes(1);
    const [sentLabels, sentLang, sentOpts] = (mockApi.translateBatch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(sentLabels).toHaveLength(121);
    expect(sentLabels).not.toContain('X'.repeat(501));
    expect(sentLang).toBe('en');
    expect(sentOpts).toEqual({ jobId: expect.stringContaining('slot1.sav_') });
    expect(sentOpts.timeoutMs).toBeUndefined();
    expect(mockApi.saveTranslations).not.toHaveBeenCalled();

    // When all labels are >300 chars (e.g. 305) and active provider returns {}, show no_translatable notice
    act(() => {
      store.setFileLoaded(
        createMockDto('slot305.sav', [
          { id: 'v:305', tabId: 'variables', key: '305', label: 'X'.repeat(305), value: 1, type: 'number' },
        ])
      );
    });
    (mockApi.translateBatch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    await act(async () => {
      fireEvent.click(translateBtn);
      await flushPromises();
    });
    expect(mockApi.translateBatch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('No translatable labels (oversized fields skipped)');
  });

  it('displays transient "All labels translated" when all labels are already cached, and "No translatable labels (oversized fields skipped)" when all candidates exceed 500 chars', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setTranslations({ 'Hero HP/MP': '勇者 HP/MP', 'Yes/No Flag': 'フラグ' });
    store.setFileLoaded(createMockDto());
    const mockApi = createMockElectronAPI();

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    await act(async () => {
      fireEvent.click(translateBtn);
    });

    expect(mockApi.translateBatch).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent(
      'All labels translated'
    );

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByRole('status')).toHaveTextContent('');

    // Now load a file with only >500-char oversized labels
    act(() => {
      store.setFileLoaded(
        createMockDto('oversized.sav', [
          {
            id: 'v:1',
            tabId: 'variables',
            key: '1',
            label: 'X'.repeat(501),
            value: 1,
            type: 'number',
          },
        ])
      );
    });

    await act(async () => {
      fireEvent.click(translateBtn);
    });

    expect(mockApi.translateBatch).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent(
      'No translatable labels (oversized fields skipped)'
    );
  });

  it('restores focus to .translate-btn when clicking Cancel, invokes api.cancelTranslateBatch({ jobId }), and clears progress without error alerts', async () => {
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());

    let resolveBatch!: (res: Record<string, string>) => void;
    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation(
        () =>
          new Promise<Record<string, string>>((r) => {
            resolveBatch = r;
          })
      ),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    fireEvent.click(translateBtn);

    // Immediate pre-chunk 0 / N progress and cancel button render before first IPC progress event
    expect(screen.getByRole('status')).toHaveTextContent('0 / 2');
    const cancelBtn = screen.getByRole('button', {
      name: /cancel.*translation/i,
    });
    cancelBtn.focus();
    expect(document.activeElement).toBe(cancelBtn);

    await act(async () => {
      fireEvent.click(cancelBtn);
      await flushPromises();
    });

    expect(document.activeElement).toBe(translateBtn);
    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledWith({
      jobId: expect.stringContaining('file1.rpgsave_'),
    });
    expect(store.getSnapshot().isTranslating).toBe(false);
    expect(screen.getByRole('status')).toHaveTextContent('');

    // Late resolution is discarded cleanly
    await act(async () => {
      resolveBatch({ 'Hero HP/MP': 'Late' });
      await flushPromises();
    });
    expect(store.getSnapshot().translations['Hero HP/MP']).toBeUndefined();
  });

  it('enforces inactivity watchdog timeout, invokes cancelTranslateBatch once, ignores mismatched jobId heartbeats, and restores focus', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());

    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation(
        () => new Promise<Record<string, string>>(() => {})
      ),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar watchdogTimeoutMs={30000} />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    (document.activeElement as HTMLElement | null)?.blur?.();
    expect(document.activeElement).toBe(document.body);

    fireEvent.click(translateBtn);
    expect(translateBtn).toHaveAttribute('aria-disabled', 'true');

    // Emit mismatched/stale jobId progress at 20s -> must NOT mutate store or reset watchdog
    act(() => {
      vi.advanceTimersByTime(20000);
      mockApi.emitProgress({
        jobId: 'stale-other-job',
        completed: 1,
        total: 2,
        status: 'translating',
        partialTranslations: { 'Hero HP/MP': 'Stale' },
      });
    });
    expect(store.getSnapshot().translations['Hero HP/MP']).toBeUndefined();

    // Advance remaining 10s (total 30s) -> watchdog expires and cancels on Main
    vi.advanceTimersByTime(10000);
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledWith({
      jobId: expect.stringContaining('file1.rpgsave_'),
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      /translation timed out/i
    );
    expect(translateBtn).not.toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(translateBtn);
  });

  it('never steals focus from .save-editor-search or <SaveFileList /> controls across normal completion, rejection, watchdog timeout, or file switch', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto('slot1.sav'));

    let rejectBatch!: (err: Error) => void;
    const mockApi = createMockElectronAPI({
      translateBatch: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, string>>((_, rej) => {
              rejectBatch = rej;
            })
        )
        .mockImplementationOnce(
          () => new Promise<Record<string, string>>(() => {})
        )
        .mockImplementationOnce(
          () => new Promise<Record<string, string>>(() => {})
        ),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <button type="button" data-testid="file-list-btn">
          slot2.sav
        </button>
        <SaveEditorSearchBar watchdogTimeoutMs={5000} />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    const searchInput = screen.getByRole('searchbox', {
      name: /search variables/i,
    });
    const fileListBtn = screen.getByTestId('file-list-btn');

    // (a) Rejection while focused on .save-editor-search
    fireEvent.click(translateBtn);
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    await act(async () => {
      rejectBatch(new Error('Network failure at C:\\Users\\Alice\\save'));
      await vi.runAllTimersAsync();
    });

    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByRole('status')).toHaveTextContent(
      /Network failure at <USER_DIR>\\save/i
    );

    // (b) Watchdog timeout while focused on .save-editor-search
    fireEvent.click(translateBtn);
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    vi.advanceTimersByTime(5000);
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByRole('status')).toHaveTextContent(
      /translation timed out/i
    );

    // (c) File switch while focused on a <SaveFileList /> control
    fireEvent.click(translateBtn);
    fileListBtn.focus();
    expect(document.activeElement).toBe(fileListBtn);

    await act(async () => {
      store.setFileLoaded(createMockDto('slot2.sav'));
      await vi.runAllTimersAsync();
    });

    expect(document.activeElement).toBe(fileListBtn);
    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().isTranslating).toBe(false);
  });

  it('streams incremental progress, renders rate-limited state with Cancel mounted, and resets watchdog on matching heartbeats', async () => {
    vi.useFakeTimers();
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(
      createMockDto('multi.sav', [
        { id: 'v:1', tabId: 'variables', key: '1', label: 'Label One', value: 1, type: 'number' },
        { id: 'v:2', tabId: 'variables', key: '2', label: 'Label Two', value: 2, type: 'number' },
      ])
    );

    let resolveBatch!: (res: Record<string, string>) => void;
    let activeJobId = '';
    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation((_texts: string[], _lang: string, opts?: { jobId?: string }) => {
        activeJobId = opts?.jobId ?? '';
        return new Promise<Record<string, string>>((r) => {
          resolveBatch = r;
        });
      }),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar watchdogTimeoutMs={1000} jobTimeoutMs={120000} />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    const searchInput = screen.getByRole('searchbox', {
      name: /search variables/i,
    });

    fireEvent.click(translateBtn);

    expect(mockApi.translateBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.translateBatch).toHaveBeenCalledWith(
      ['Label One', 'Label Two'],
      'en',
      expect.objectContaining({ jobId: activeJobId, timeoutMs: 120000 })
    );
    expect(screen.getByRole('status')).toHaveTextContent('0 / 2');

    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    // Advance 700ms (< 1000ms watchdog) then emit rate-limited heartbeat with retryAfterMs=500
    act(() => {
      vi.advanceTimersByTime(700);
      mockApi.emitProgress({
        jobId: activeJobId,
        completed: 1,
        total: 2,
        status: 'rate-limited',
        partialTranslations: { 'Label One': 'ラベル1' },
        retryAfterMs: 500,
      });
    });

    expect(store.getSnapshot().translations['Label One']).toBe('ラベル1');
    expect(screen.getByRole('status')).toHaveTextContent('Rate limited, retrying...');
    expect(screen.getByRole('button', { name: /cancel.*translation/i })).toBeInTheDocument();

    // Advance 1200ms (< 1000 + 500 watchdog window) then emit translating progress
    act(() => {
      vi.advanceTimersByTime(1200);
      mockApi.emitProgress({
        jobId: activeJobId,
        completed: 1,
        total: 2,
        status: 'translating',
      });
    });
    expect(screen.getByRole('status')).toHaveTextContent('1 / 2');

    await act(async () => {
      resolveBatch({ 'Label One': 'ラベル1', 'Label Two': 'ラベル2' });
      await flushPromises();
    });

    expect(store.getSnapshot().isTranslating).toBe(false);
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByRole('status')).toHaveTextContent('All labels translated');
  });

  it('invokes api.cancelTranslateBatch strictly once when unmounting during an active translation batch', async () => {
    const store = createSaveEditorStore('game-1');
    store.setFileLoaded(createMockDto());

    const mockApi = createMockElectronAPI({
      translateBatch: vi.fn().mockImplementation(
        () => new Promise<Record<string, string>>(() => {})
      ),
    });

    const { unmount } = render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', {
      name: /translate save fields/i,
    });
    fireEvent.click(translateBtn);
    expect(store.getSnapshot().isTranslating).toBe(true);

    unmount();

    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledTimes(1);
    expect(mockApi.cancelTranslateBatch).toHaveBeenCalledWith({
      jobId: expect.stringContaining('file1.rpgsave_'),
    });
  });

  it('renders Translate label inside .translate-btn and reloads active save file from disk via .refresh-save-btn', async () => {
    const store = createSaveEditorStore('game-1');
    const dto = createMockDto('slot1.sav', [
      { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 100, type: 'number' },
    ]);
    store.setFileLoaded(dto);

    const reloadedDto = createMockDto('slot1.sav', [
      { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 999, type: 'number' },
    ]);
    const mockApi = createMockElectronAPI({
      loadSaveData: vi.fn().mockResolvedValue(reloadedDto),
    });

    render(
      <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
        <SaveEditorSearchBar />
      </SaveEditorStoreProvider>
    );

    const translateBtn = screen.getByRole('button', { name: /translate save fields/i });
    expect(translateBtn).toHaveTextContent('Translate');

    const reloadBtn = screen.getByRole('button', { name: /reload from disk/i });
    expect(reloadBtn).toHaveClass('refresh-save-btn');
    await act(async () => {
      fireEvent.click(reloadBtn);
      await flushPromises();
    });

    expect(mockApi.loadSaveData).toHaveBeenCalledWith({
      gameKey: 'game-1',
      fileName: 'slot1.sav',
    });
    expect(store.getSnapshot().pristineFieldsById.get('variables:1')?.value).toBe(999);
  });

  it('copies normalized fields JSON (including edits, respecting showEmpty) and exports via electronAPI.exportSaveJson', async () => {
    const store = createSaveEditorStore('game-1');
    const dto = createMockDto('slot1.sav', [
      { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 100, type: 'number' },
      { id: 'variables:2', tabId: 'variables', key: '2', label: 'Variable 2', value: 0, type: 'number' },
    ]);
    store.setFileLoaded(dto, { allowLargeSaves: true });
    store.updateField('variables:1', 500);

    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const exportSaveJson = vi.fn().mockResolvedValue({ ok: true, canceled: false, filePath: '<USER_DIR>/slot1.sav.fields.json' });
    const mockApi = createMockElectronAPI({ exportSaveJson });

    try {
      const { container } = render(
        <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
          <SaveEditorSearchBar />
        </SaveEditorStoreProvider>
      );

      const actions = container.querySelector('.save-editor-search-actions');
      expect(actions).not.toBeNull();
      const buttons = Array.from(actions!.querySelectorAll('button'));
      expect(buttons[0]).toHaveClass('copy-save-json-btn');
      expect(buttons[1]).toHaveClass('export-save-json-btn');
      expect(buttons[2]).toHaveClass('ai-patch-btn');
      expect(buttons[3]).toHaveClass('refresh-save-btn');

      await act(async () => {
        fireEvent.click(buttons[0]);
        await flushPromises();
      });

      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedParsed = JSON.parse(writeText.mock.calls[0][0]);
      expect(copiedParsed.fileName).toBe('slot1.sav');
      expect(copiedParsed.fields).toEqual([
        { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', type: 'number', value: 500 },
      ]);
      expect(buttons[0]).toHaveAttribute('data-tooltip', 'Copied fields JSON');

      await act(async () => {
        fireEvent.click(buttons[1]);
        await flushPromises();
      });

      expect(exportSaveJson).toHaveBeenCalledWith({
        gameKey: 'game-1',
        defaultFileName: 'slot1.sav.fields.json',
        content: writeText.mock.calls[0][0],
      });
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  it('opens AI Patch dialog, copies JSON & Skill, keeps modal on invalid input, and applies valid DSL atomically', async () => {
    const store = createSaveEditorStore('game-1');
    const dto = createMockDto('slot1.sav', [
      { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 100, type: 'number' },
      { id: 'switches:1', tabId: 'switches', key: '1', label: 'Clear', value: false, type: 'boolean' },
    ]);
    store.setFileLoaded(dto, { allowLargeSaves: true });

    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const mockApi = createMockElectronAPI();

    try {
      render(
        <SaveEditorStoreProvider store={store} electronAPI={mockApi}>
          <SaveEditorSearchBar />
        </SaveEditorStoreProvider>
      );

      const aiBtn = screen.getByRole('button', { name: /ai patch helper/i });
      fireEvent.click(aiBtn);

      const dialog = screen.getByRole('dialog', { name: 'AI Patch' });
      expect(dialog).toBeInTheDocument();

      const infoBtn = dialog.querySelector('.save-editor-info-btn');
      expect(infoBtn).not.toBeNull();
      expect(infoBtn).toHaveAttribute(
        'data-tooltip',
        'Copy the Skill and JSON, send them to your AI with your requested changes, then paste its reply here and click Run.',
      );

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy JSON' }));
        await flushPromises();
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      const aiCopiedParsed = JSON.parse(writeText.mock.calls[0][0]);
      expect(aiCopiedParsed.fileName).toBe('slot1.sav');
      expect(aiCopiedParsed.fields).toEqual([
        { id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', type: 'number', value: 100 },
        { id: 'switches:1', tabId: 'switches', key: '1', label: 'Clear', type: 'boolean', value: false },
      ]);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy Skill' }));
        await flushPromises();
      });
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText.mock.calls[1][0]).toContain('name: yumeshelf-save-patcher');

      const textarea = screen.getByRole('textbox', { name: 'AI Patch' });
      expect(textarea).not.toHaveAttribute('placeholder');
      fireEvent.change(textarea, {
        target: { value: 'variables:1 = 999\nunknown:2 = 1' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));

      // Validation failed atomically: dialog stays open, no partial mutation
      expect(screen.getByRole('dialog', { name: 'AI Patch' })).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent('Line 2: Unknown field ID "unknown:2"');
      expect(store.getSnapshot().modifiedFields['variables:1']).toBeUndefined();

      fireEvent.change(textarea, {
        target: { value: 'variables:1 += 400\nswitches:1 = true # unlock' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));

      expect(screen.queryByRole('dialog', { name: 'AI Patch' })).toBeNull();
      expect(store.getSnapshot().modifiedFields['variables:1']).toBe(500);
      expect(store.getSnapshot().modifiedFields['switches:1']).toBe(true);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  it('parses Electron-prefixed wire errors for MODEL_MISSING, WORKER_CRASHED, and non-Bergamot providers without leaking wire sentinel', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const electronPrefix = "Error invoking remote method 'save-editor:translate-batch': Error: ";
      const translateBatch = vi
        .fn()
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('MODEL_MISSING', 'Missing local models', ['ja-en', 'en-vi'])
          )
        )
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('MODEL_MISSING', 'Missing local models', [])
          )
        )
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('MODEL_MISSING', 'Missing local models')
          )
        )
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('WORKER_CRASHED', 'Worker exited unexpectedly')
          )
        )
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('AUTH_FAILED', 'Invalid Azure subscription key')
          )
        )
        .mockRejectedValueOnce(
          new Error(
            electronPrefix +
              encodeTranslationIpcError('RATE_LIMITED', 'Provider rate limit exceeded')
          )
        );

      const store = createSaveEditorStore('game-1');
      store.setFileLoaded(createMockDto('slot1.rpgsave'));
      const api = createMockElectronAPI({ translateBatch });

      render(
        <SaveEditorStoreProvider store={store} electronAPI={api}>
          <SaveEditorSearchBar electronAPI={api} storage={createMemoryStorage({ yumeshelf_lang: 'en' })} />
        </SaveEditorStoreProvider>
      );

      const translateBtn = screen.getByRole('button', { name: 'Translate save fields' });

      // 1) MODEL_MISSING with missingPairs
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const missingAlert = screen.getByRole('alert');
      expect(missingAlert.textContent).toContain('ja-en, en-vi');
      expect(missingAlert.textContent).toContain('Settings > Save Editor');
      expect(missingAlert.textContent).not.toContain(TRANSLATION_ERROR_WIRE_PREFIX);

      // 2) MODEL_MISSING with empty missingPairs -> generic fallback without empty parens
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const emptyMissingAlert = screen.getByRole('alert');
      expect(emptyMissingAlert.textContent).toContain('Settings > Save Editor');
      expect(emptyMissingAlert.textContent).not.toContain('()');
      expect(emptyMissingAlert.textContent).not.toContain(TRANSLATION_ERROR_WIRE_PREFIX);

      // 3) MODEL_MISSING with undefined missingPairs -> generic fallback
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const undefMissingAlert = screen.getByRole('alert');
      expect(undefMissingAlert.textContent).toContain('Settings > Save Editor');
      expect(undefMissingAlert.textContent).not.toContain('()');

      // 4) WORKER_CRASHED
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const crashAlert = screen.getByRole('alert');
      expect(crashAlert.textContent).toContain('Offline translation worker crashed');
      expect(crashAlert.textContent).not.toContain(TRANSLATION_ERROR_WIRE_PREFIX);

      // 5) Non-Bergamot wire-encoded AUTH_FAILED -> clean unwrapped message, zero sentinel
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const authAlert = screen.getByRole('alert');
      expect(authAlert.textContent).toContain('Invalid Azure subscription key');
      expect(authAlert.textContent).not.toContain(TRANSLATION_ERROR_WIRE_PREFIX);
      expect(authAlert.textContent).not.toContain('Error invoking remote method');

      // 6) Non-Bergamot wire-encoded RATE_LIMITED -> clean unwrapped message, zero sentinel
      await act(async () => {
        fireEvent.click(translateBtn);
        await flushPromises();
      });
      const rateAlert = screen.getByRole('alert');
      expect(rateAlert.textContent).toContain('Provider rate limit exceeded');
      expect(rateAlert.textContent).not.toContain(TRANSLATION_ERROR_WIRE_PREFIX);
      expect(rateAlert.textContent).not.toContain('Error invoking remote method');
    } finally {
      errSpy.mockRestore();
    }
  });
});
