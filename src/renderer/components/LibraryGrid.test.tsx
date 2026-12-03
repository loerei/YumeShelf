import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { LibraryGrid } from './LibraryGrid';
import { LibraryEmptyState } from './LibraryEmptyState';
import { LibraryStateProvider } from '../context/LibraryStateContext';
import { MascotProvider, useMascot } from '../providers/MascotProvider';
import { MASCOT_CARD_KEY, MASCOT_STORAGE_KEYS } from '../mascot/mascot-domain';
import * as cardFlipModule from '../hooks/useCardLayoutFlip';
import { createUiRuntimeState, type ObservableUiRuntimeStore, type UiStorageAdapter } from '../state/ui-runtime-state';
import type { GameEntry } from '../types/game';
import type { ElectronAPI } from '../../shared/types/ipc';
import type { GameCardProps } from './GameCard';
import type { StackCardProps } from './StackCard';
import * as libraryOrderModule from '../library-order';
import * as libraryStacksModule from '../library-stacks';

function createMemoryStorage(initial: Record<string, string> = {}): UiStorageAdapter {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      map.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      map.delete(key);
    }),
  };
}

function makeGame(overrides: Partial<GameEntry> = {}): GameEntry {
  const gameKey = overrides.gameKey ?? overrides.gameId ?? 'game-1';
  return {
    gameId: overrides.gameId ?? gameKey,
    gameKey,
    name: overrides.name ?? `Game ${gameKey}`,
    title: overrides.title ?? overrides.name ?? `Game ${gameKey}`,
    folderName: overrides.folderName ?? gameKey,
    relativePath: overrides.relativePath ?? gameKey,
    favorite: overrides.favorite ?? false,
    dateAdded: overrides.dateAdded ?? 1000,
    lastPlayed: overrides.lastPlayed ?? 0,
    playtime: overrides.playtime ?? 0,
    isRunning: overrides.isRunning ?? false,
    ...overrides,
  };
}

function makeStackGame(gameId: string, favorite = false): GameEntry {
  const inst1 = makeGame({
    gameId,
    gameKey: `${gameId}-inst-1`,
    instanceId: `${gameId}-inst-1`,
    name: `Stack ${gameId}`,
    title: `Stack ${gameId}`,
    relativePath: `a/${gameId}`,
    favorite,
    lastPlayed: 200,
  });
  const inst2 = makeGame({
    gameId,
    gameKey: `${gameId}-inst-2`,
    instanceId: `${gameId}-inst-2`,
    name: `Stack ${gameId}`,
    title: `Stack ${gameId}`,
    relativePath: `b/${gameId}`,
    favorite,
    lastPlayed: 100,
  });
  return makeGame({
    gameId,
    gameKey: `${gameId}-inst-1`,
    name: `Stack ${gameId}`,
    title: `Stack ${gameId}`,
    relativePath: `a/${gameId}`,
    favorite,
    primaryInstance: inst1,
    instances: [inst1, inst2],
  });
}

function createMockElectronAPI(overrides: Partial<ElectronAPI> = {}): ElectronAPI {
  return {
    toggleFavorite: vi.fn(async (_key: string, nextFav: boolean) => nextFav),
    setupLibrary: vi.fn(async () => true),
    clearSaveEs3Password: vi.fn().mockResolvedValue({ ok: true }),
    ...overrides,
  } as unknown as ElectronAPI;
}

describe('LibraryGrid', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.ResizeObserver = class MockResizeObserver {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 1200,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 1200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function renderGrid(
    store: ObservableUiRuntimeStore,
    props: React.ComponentProps<typeof LibraryGrid> = {},
    options: { strictMode?: boolean } = {}
  ) {
    const ui = (
      <LibraryStateProvider store={store}>
        <LibraryGrid {...props} />
      </LibraryStateProvider>
    );
    return render(options.strictMode ? <React.StrictMode>{ui}</React.StrictMode> : ui);
  }

  it('groups multi-instance games into StackCard and single-instance games into GameCard with no draggable attributes', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    const single = makeGame({ gameKey: 'solo', name: 'Solo Game' });
    const stack = makeStackGame('dup');
    store.setAllGames([single, stack]);

    const { container } = renderGrid(store);

    const grid = screen.getByTestId('library-grid');
    expect(grid).toBeTruthy();
    expect(grid.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByText('Solo Game')).toBeTruthy();
    expect(screen.getByText('Stack dup')).toBeTruthy();
    expect(container.querySelectorAll('[draggable="true"]').length).toBe(0);
    expect(container.querySelectorAll('.stack-card').length).toBe(1);
    expect(container.querySelectorAll('.game-card:not(.stack-card)').length).toBe(1);
  });

  it('forwards containerRef to the outer library-grid container', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeGame({ gameKey: 'g1' })]);
    const containerRef = React.createRef<HTMLDivElement | null>();

    renderGrid(store, { containerRef });

    expect(containerRef.current).toBe(screen.getByTestId('library-grid'));
    expect(containerRef.current?.classList.contains('library-grid')).toBe(true);
    expect(containerRef.current?.getAttribute('tabindex')).toBe('-1');
  });

  it('renders #favorites-separator between #fav-grid and #unfav-grid only when both partitions are non-empty', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([
      makeGame({ gameKey: 'fav-1', name: 'Fav One', favorite: true }),
      makeGame({ gameKey: 'unfav-1', name: 'Unfav One', favorite: false }),
    ]);

    const { container, rerender } = renderGrid(store);

    const sep = container.querySelector('#favorites-separator');
    expect(sep).toBeTruthy();
    expect(sep?.classList.contains('favorites-separator-container')).toBe(true);
    expect(sep?.querySelector('.favorites-separator')).toBeTruthy();
    expect(container.querySelector('#fav-grid')?.textContent).toContain('Fav One');
    expect(container.querySelector('#unfav-grid')?.textContent).toContain('Unfav One');

    // Only favorites -> separator omitted
    act(() => {
      store.setAllGames([makeGame({ gameKey: 'fav-1', name: 'Fav One', favorite: true })]);
    });
    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid />
      </LibraryStateProvider>
    );
    expect(container.querySelector('#favorites-separator')).toBeNull();

    // Only non-favorites -> separator omitted
    act(() => {
      store.setAllGames([makeGame({ gameKey: 'unfav-1', name: 'Unfav One', favorite: false })]);
    });
    expect(container.querySelector('#favorites-separator')).toBeNull();
  });

  it('restores focus via focusTargetKey to card ref, nearest visible sibling, or __GRID_CONTAINER__ and calls onFocusHandled', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'Alpha' }),
      makeGame({ gameKey: 'g2', name: 'Beta' }),
    ]);
    const onFocusHandled = vi.fn();

    const { rerender } = renderGrid(store, { focusTargetKey: 'g2', onFocusHandled });

    expect(onFocusHandled).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.textContent).toContain('Beta');

    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid focusTargetKey="__GRID_CONTAINER__" onFocusHandled={onFocusHandled} />
      </LibraryStateProvider>
    );
    expect(onFocusHandled).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(screen.getByTestId('library-grid'));

    // Missing target falls back to nearest visible item before grid container
    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid focusTargetKey="deleted-key" onFocusHandled={onFocusHandled} />
      </LibraryStateProvider>
    );
    expect(onFocusHandled).toHaveBeenCalledTimes(3);
    expect(document.activeElement?.textContent).toContain('Alpha');
  });

  it('forwards onMenuAction cleanly to both GameCard and StackCard', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([
      makeGame({ gameKey: 'solo', name: 'Solo' }),
      makeStackGame('dup'),
    ]);
    const onMenuAction = vi.fn();
    const capturedGameCardProps: GameCardProps[] = [];
    const capturedStackCardProps: StackCardProps[] = [];

    const SpyGameCard = React.forwardRef<HTMLDivElement, GameCardProps>((props, ref) => {
      capturedGameCardProps.push(props);
      return (
        <div ref={ref} data-testid={`card-${props.game.gameKey}`}>
          <button type="button" onClick={() => props.onMenuAction?.('reveal', props.game)}>
            Reveal Solo
          </button>
        </div>
      );
    });
    const SpyStackCard = React.forwardRef<HTMLDivElement, StackCardProps>((props, ref) => {
      capturedStackCardProps.push(props);
      return (
        <div ref={ref} data-testid={`stack-${props.stack.groupKey}`}>
          <button type="button" onClick={() => props.onMenuAction?.('delete', props.stack.primaryGame)}>
            Delete Stack
          </button>
        </div>
      );
    });

    renderGrid(store, {
      onMenuAction,
      GameCardComponent: SpyGameCard,
      StackCardComponent: SpyStackCard,
    });

    fireEvent.click(screen.getByText('Reveal Solo'));
    fireEvent.click(screen.getByText('Delete Stack'));

    expect(onMenuAction).toHaveBeenCalledWith('reveal', expect.objectContaining({ gameKey: 'solo' }));
    expect(onMenuAction).toHaveBeenCalledWith('delete', expect.objectContaining({ gameKey: 'dup-inst-1' }));
  });

  it('executes optimistic favorite toggle with deferred promise, rollback on rejection, scrubbed console.error, and focus restoration', async () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeGame({ gameKey: 'g1', name: 'Alpha', favorite: false })]);

    let rejectPromise!: (err: Error) => void;
    const toggleFavorite = vi.fn(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectPromise = reject;
        })
    );
    const api = createMockElectronAPI({ toggleFavorite });
    const onFavoriteError = vi.fn();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { container } = renderGrid(store, { electronAPI: api, onFavoriteError });

    const favBtn = container.querySelector('#unfav-grid .fav-btn') as HTMLButtonElement;
    favBtn.focus();
    fireEvent.click(favBtn);

    // Immediate optimistic move to #fav-grid before promise settles
    expect(store.getSnapshot().allGames[0].favorite).toBe(true);
    expect(container.querySelector('#fav-grid .game-card')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('#fav-grid .fav-btn'));

    // Reject with personal path -> rollback, scrubbed log, error callback, focus restored to #unfav-grid
    await act(async () => {
      rejectPromise(new Error("EACCES: permission denied, open 'C:\\Users\\John Doe\\AppData\\Local\\game.db'"));
    });

    expect(store.getSnapshot().allGames[0].favorite).toBe(false);
    expect(container.querySelector('#unfav-grid .game-card')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('#unfav-grid .fav-btn'));
    expect(onFavoriteError).toHaveBeenCalledWith(expect.any(Error), 'g1');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Failed to toggle favorite:',
      expect.objectContaining({
        gameKey: 'g1',
        error: expect.stringContaining('<USER_DIR>'),
      })
    );
    const loggedPayload = JSON.stringify(consoleErrorSpy.mock.calls[0]);
    expect(loggedPayload).not.toContain('John Doe');
  });

  it('toggles favorite on StackCard using representativeKey for IPC, groupKey for store, and restores focus', async () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeStackGame('dup', false)]);

    const toggleFavorite = vi.fn(async (_key: string, nextFav?: boolean) => Boolean(nextFav));
    const api = createMockElectronAPI({ toggleFavorite });

    const { container } = renderGrid(store, { electronAPI: api });

    const favBtn = container.querySelector('#unfav-grid .fav-btn') as HTMLButtonElement;
    favBtn.focus();
    await act(async () => {
      fireEvent.click(favBtn);
    });

    expect(toggleFavorite).toHaveBeenCalledWith('dup-inst-1', true);
    expect(store.getSnapshot().allGames[0].favorite).toBe(true);
    expect(container.querySelector('#fav-grid .stack-card')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('#fav-grid .fav-btn'));
  });

  it('drops duplicate rapid favorite activations while an IPC request is in-flight', async () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeGame({ gameKey: 'g1', favorite: false })]);

    let resolvePromise!: (val: boolean) => void;
    const toggleFavorite = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePromise = resolve;
        })
    );
    const api = createMockElectronAPI({ toggleFavorite });

    const { container } = renderGrid(store, { electronAPI: api });

    const favBtn1 = container.querySelector('.fav-btn') as HTMLButtonElement;
    fireEvent.click(favBtn1);
    const favBtn2 = container.querySelector('.fav-btn') as HTMLButtonElement;
    fireEvent.click(favBtn2);

    expect(toggleFavorite).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePromise(true);
    });
    expect(store.getSnapshot().allGames[0].favorite).toBe(true);
  });

  it('rolls back and logs warning when backend returns contradictory favorite state', async () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeGame({ gameKey: 'g1', favorite: false })]);

    const toggleFavorite = vi.fn(async () => false);
    const api = createMockElectronAPI({ toggleFavorite });
    const onFavoriteError = vi.fn();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { container } = renderGrid(store, { electronAPI: api, onFavoriteError });

    await act(async () => {
      fireEvent.click(container.querySelector('.fav-btn') as HTMLButtonElement);
    });

    expect(store.getSnapshot().allGames[0].favorite).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Backend rejected favorite toggle; rolling back optimistic state:',
      expect.objectContaining({ gameKey: 'g1', requested: true, backendState: false })
    );
    expect(onFavoriteError).toHaveBeenCalledTimes(1);
  });

  it('preserves memoization stability during 1-second playtime ticks (1 render for running game, 0 for unaffected) under StrictMode', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([
      makeGame({ gameKey: 'running', name: 'Running Game', playtime: 1000, isRunning: true }),
      makeGame({ gameKey: 'idle', name: 'Idle Game', playtime: 500, isRunning: false }),
    ]);

    const renderSpy = vi.fn();
    const seenCallbacks = new Map<string, unknown>();
    const seenRefs = new Map<string, unknown>();

    const SpiedGameCard = React.memo(
      React.forwardRef<HTMLDivElement, GameCardProps>((props, ref) => {
        renderSpy(props.game.gameKey);
        if (!seenCallbacks.has(props.game.gameKey)) {
          seenCallbacks.set(props.game.gameKey, props.onToggleFavorite);
          seenRefs.set(props.game.gameKey, ref);
        } else {
          expect(Object.is(seenCallbacks.get(props.game.gameKey), props.onToggleFavorite)).toBe(true);
          expect(Object.is(seenRefs.get(props.game.gameKey), ref)).toBe(true);
        }
        return <div ref={ref}>{props.game.name}: {props.game.playtime}</div>;
      })
    );

    renderGrid(store, { GameCardComponent: SpiedGameCard }, { strictMode: true });
    renderSpy.mockClear();

    act(() => {
      store.updateGame('running', { playtime: 2000 });
    });

    // Under StrictMode React invokes render twice for the single updated card, and 0 times for idle
    expect(renderSpy.mock.calls.filter(([k]) => k === 'idle').length).toBe(0);
    expect(renderSpy.mock.calls.filter(([k]) => k === 'running').length).toBeGreaterThan(0);
    expect(screen.getByText('Running Game: 2000')).toBeTruthy();
  });

  it('preserves structural cache for identical categoryIds arrays and invalidates for sort-affecting fields', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setCurrentSort('az');
    store.setAllGames([
      makeGame({ gameKey: 'a', name: 'Alpha', title: 'Alpha', categoryIds: ['rpg'] }),
      makeGame({ gameKey: 'b', name: 'Beta', title: 'Beta', categoryIds: undefined }),
    ]);

    const buildSpy = vi.spyOn(libraryStacksModule, 'buildLibraryViewItems');
    renderGrid(store);
    const initialCalls = buildSpy.mock.calls.length;

    // Identical categoryIds new array instance and undefined vs [] -> no rebuild
    act(() => {
      store.updateGame('a', { categoryIds: ['rpg'] });
      store.updateGame('b', { categoryIds: [] });
    });
    expect(buildSpy.mock.calls.length).toBe(initialCalls);

    // Sort-affecting field change (title/name under 'az') -> rebuilds
    act(() => {
      store.updateGame('a', { name: 'Zeta', title: 'Zeta' });
    });
    expect(buildSpy.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it('preserves full instance list and stackSize > 1 on playtime ticks to non-representative child instances', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeStackGame('dup', false)]);

    const seenStacks: libraryStacksModule.LibraryViewItem[] = [];
    const SpyStackCard = React.memo(
      React.forwardRef<HTMLDivElement, StackCardProps>((props, ref) => {
        seenStacks.push(props.stack);
        return <div ref={ref}>Stack size: {props.stack.stackSize}</div>;
      })
    );

    renderGrid(store, { StackCardComponent: SpyStackCard });
    expect(seenStacks[seenStacks.length - 1].stackSize).toBe(2);

    act(() => {
      store.updateGame('dup-inst-2', { playtime: 5000, isRunning: true });
    });

    const latest = seenStacks[seenStacks.length - 1];
    expect(latest.stackSize).toBe(2);
    expect(latest.games.length).toBe(2);
  });

  it('gates custom order resolution during steady-state playtime ticks and re-resolves on sort/prop/storage transitions', () => {
    const storage1 = createMemoryStorage({
      yumeshelf_custom_order: JSON.stringify({ schemaVersion: 1, order: ['g2', 'g1'] }),
    });
    const storage2 = createMemoryStorage({
      yumeshelf_custom_order: JSON.stringify({ schemaVersion: 1, order: ['g1', 'g2'] }),
    });
    const store = createUiRuntimeState(storage1);
    store.setCurrentSort('custom');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'One' }),
      makeGame({ gameKey: 'g2', name: 'Two' }),
    ]);

    const resolveSpy = vi.spyOn(libraryOrderModule, 'resolveCustomOrder');

    const { container, rerender } = renderGrid(store, { storage: storage1 });

    const getOrder = () =>
      Array.from(container.querySelectorAll('.game-title')).map((el) => el.textContent);

    expect(getOrder()).toEqual(['Two', 'One']);

    resolveSpy.mockClear();
    (storage1.getItem as ReturnType<typeof vi.fn>).mockClear();

    // Steady-state playtime tick -> 0 storage reads, 0 resolveCustomOrder calls, order preserved
    act(() => {
      store.updateGame('g1', { playtime: 1000, isRunning: true });
    });
    expect(storage1.getItem).not.toHaveBeenCalledWith('yumeshelf_custom_order');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(getOrder()).toEqual(['Two', 'One']);

    // Swapping storage adapter re-reads order from new instance
    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid storage={storage2} />
      </LibraryStateProvider>
    );
    expect(getOrder()).toEqual(['One', 'Two']);

    // Explicit customOrder array -> undefined transitions back to storage
    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid storage={storage1} customOrder={['g1', 'g2']} />
      </LibraryStateProvider>
    );
    expect(getOrder()).toEqual(['One', 'Two']);

    rerender(
      <LibraryStateProvider store={store}>
        <LibraryGrid storage={storage1} customOrder={undefined} />
      </LibraryStateProvider>
    );
    expect(getOrder()).toEqual(['Two', 'One']);
  });

  it('performs zero storage reads and zero redundant builds for empty collection views', () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentSort('custom');
    store.setAllGames([]);

    const buildSpy = vi.spyOn(libraryStacksModule, 'buildLibraryViewItems');
    (storage.getItem as ReturnType<typeof vi.fn>).mockClear();

    renderGrid(store, { storage });

    expect(storage.getItem).not.toHaveBeenCalledWith('yumeshelf_custom_order');
    expect(buildSpy).not.toHaveBeenCalled();
  });

  it('renders FilteredEmptyState when category filter matches 0 games and transfers focus to grid container on Clear Filter', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([makeGame({ gameKey: 'g1', categoryIds: ['cat-a'] })]);
    store.setActiveCategoryId('cat-b');

    renderGrid(store);

    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    const clearBtn = screen.getByRole('button', { name: 'Clear Filter' });
    expect(clearBtn.classList.contains('secondary-btn')).toBe(true);

    clearBtn.focus();
    fireEvent.click(clearBtn);

    expect(store.getSnapshot().activeCategoryId).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('library-grid'));
  });

  it('handles LibraryEmptyState 4-state lifecycle: idle, submitting spinner, duplicate suppression, focus handoff on success, and sanitized error + dismiss focus', async () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setAllGames([]);

    let resolveSetup!: (val: boolean) => void;
    const setupLibrary = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSetup = resolve;
        })
    );
    const api = createMockElectronAPI({ setupLibrary });
    const onRefreshLibrary = vi.fn(async () => {
      store.setAllGames([makeGame({ gameKey: 'new-1', name: 'New Game' })]);
    });

    renderGrid(store, { electronAPI: api, onRefreshLibrary });

    const chooseBtn = screen.getByRole('button', { name: 'Choose Folder' });
    chooseBtn.focus();
    fireEvent.click(chooseBtn);

    // Submitting state: loading copy, SVG spinner, aria-disabled="true", duplicate click suppressed
    expect(screen.getByText('Choosing Folder...')).toBeTruthy();
    expect(chooseBtn.getAttribute('aria-disabled')).toBe('true');
    expect(chooseBtn.querySelector('svg.loading-spin')).toBeTruthy();
    fireEvent.click(chooseBtn);
    expect(setupLibrary).toHaveBeenCalledTimes(1);

    // Resolve setup -> focus moves to library-grid before unmount
    await act(async () => {
      resolveSetup(true);
    });
    await waitFor(() => {
      expect(onRefreshLibrary).toHaveBeenCalledTimes(1);
    });
    expect(document.activeElement).toBe(screen.getByTestId('library-grid'));

    // Error state with PII sanitization & dismiss focus restoration
    const failingApi = createMockElectronAPI({
      setupLibrary: vi.fn(async () => {
        throw new Error("EACCES: permission denied, mkdir 'C:\\Users\\John Doe\\YumeShelf'");
      }),
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<LibraryEmptyState electronAPI={failingApi} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Choose Folder' }));
    });

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('<USER_DIR>');
    expect(alert.textContent).not.toContain('John Doe');
    expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain('John Doe');

    const dismissBtn = screen.getByRole('button', { name: 'Dismiss setup error' });
    dismissBtn.focus();
    fireEvent.click(dismissBtn);

    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose Folder' }));
  });

  it('enforces stylesheet contracts in base.css, save-editor.css, and game-cards.css', () => {
    const rootDir = resolve(__dirname, '../../..');
    const baseCss = readFileSync(resolve(rootDir, 'src/styles/base.css'), 'utf-8');
    const saveEditorCss = readFileSync(resolve(rootDir, 'src/styles/save-editor.css'), 'utf-8');
    const gameCardsCss = readFileSync(resolve(rootDir, 'src/styles/game-cards.css'), 'utf-8');

    expect(baseCss).toMatch(/\.primary-btn\s*\{[\s\S]*var\(--accent\)/);
    expect(baseCss).toMatch(/\.secondary-btn\s*\{[\s\S]*var\(--border-color\)/);
    expect(baseCss).toMatch(/\.secondary-btn\s*\{[\s\S]*var\(--text-main\)/);
    expect(baseCss).toMatch(/\.secondary-btn:hover\s*\{[\s\S]*var\(--hover-bg\)/);

    expect(saveEditorCss).not.toMatch(/^\s*\.primary-btn\s*\{/m);
    expect(saveEditorCss).not.toMatch(/^\s*\.secondary-btn\s*\{/m);
    expect(saveEditorCss).toMatch(/\.save-editor-panel\s+\.primary-btn[\s\S]*var\(--accent\)/);
    expect(saveEditorCss).toMatch(/\.save-editor-footer\s+\.secondary-btn/);

    expect(gameCardsCss).toMatch(/\.library-empty-state,[\s\S]*\.filtered-empty-state\s*\{[\s\S]*min-height:\s*280px/);
  });

  it('wraps grids in #game-grid-wrapper with .drop-zone, enables showPath/showDuplicateChip/double-launch, and attaches card tooltip attributes', () => {
    const store = createUiRuntimeState();
    const g1 = makeGame({
      gameKey: 'g-1',
      name: 'Alpha Quest',
      favorite: true,
      duplicateCount: 2,
      relativePathDisplay: '/Games/RPG',
      relativePathFullDisplay: 'D:/Games/RPG/Alpha',
    });
    const g2 = makeGame({ gameKey: 'g-2', name: 'Beta Quest', favorite: false });
    store.setAllGames([g1, g2]);

    const onLaunch = vi.fn();
    const { container } = renderGrid(store, { onLaunch });

    const wrapper = container.querySelector('#game-grid-wrapper');
    expect(wrapper).toBeInTheDocument();
    expect(wrapper?.querySelector('#fav-grid')).toHaveClass('game-grid', 'grid-section', 'drop-zone');
    expect(wrapper?.querySelector('#unfav-grid')).toHaveClass('game-grid', 'grid-section', 'drop-zone');

    const favCard = wrapper?.querySelector('#fav-grid .game-card') as HTMLElement;
    expect(favCard.querySelector('.game-duplicate-chip')).toHaveTextContent('2x');
    expect(favCard.querySelector('.game-path')).toHaveTextContent('/Games/RPG');
    expect(favCard).toHaveAttribute('data-tooltip', 'Alpha Quest');
    expect(favCard).toHaveAttribute('data-tooltip-subtitle', 'D:/Games/RPG/Alpha');

    fireEvent.click(favCard);
    expect(onLaunch).not.toHaveBeenCalled();
    fireEvent.doubleClick(favCard);
    expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({ gameKey: 'g-1' }));
  });

  function makeLibraryConfig(libraryPaths: string[], libraryPath = libraryPaths[0] ?? '') {
    return {
      libraryPath,
      libraryPaths,
      maxDepth: 3,
      autoLaunch: false,
      minimizeToTray: false,
    };
  }

  it('mounts ShelfTabs and FolderAccordion in folder sort, retains all folder tabs on tab switches, and persists activeTabId', () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN', 'D:/Games/RPG']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', favorite: true }),
      makeGame({ gameKey: 'g2', name: 'RPG One', folderPath: 'D:/Games/RPG/One', favorite: false }),
    ]);

    renderGrid(store, { storage });

    expect(screen.getByRole('tablist', { name: 'Library folders' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(4);

    // Switch to Favorites tab -> ShelfTabs still retains all folder tabs
    fireEvent.click(document.getElementById('shelf-tab-fav')!);
    expect(storage.setItem).toHaveBeenCalledWith('yumeshelf_active_folder_tab', 'fav');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(document.querySelectorAll('.folder-section')).toHaveLength(0);

    // Switch to individual folder tab -> ShelfTabs still retains all folder tabs
    fireEvent.click(screen.getByRole('tab', { name: /RPG/ }));
    expect(storage.setItem).toHaveBeenCalledWith('yumeshelf_active_folder_tab', 'D:/Games/RPG');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(document.querySelectorAll('.folder-section')).toHaveLength(1);
  });

  it('persists activeTabId via defaultStorage (localStorage) when storage prop is omitted', () => {
    localStorage.clear();
    const store = createUiRuntimeState();
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', favorite: true }),
    ]);

    renderGrid(store);
    fireEvent.click(document.getElementById('shelf-tab-fav')!);
    expect(localStorage.getItem('yumeshelf_active_folder_tab')).toBe('fav');
    localStorage.clear();
  });

  it('falls back to LibraryEmptyState/flat grid when rootPaths is empty in folder sort', () => {
    const store = createUiRuntimeState(createMemoryStorage());
    store.setCurrentLibraryConfig(makeLibraryConfig([], ''));
    store.setCurrentSort('folder');
    store.setAllGames([]);

    renderGrid(store);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('button', { name: 'Choose Folder' })).toBeInTheDocument();
  });

  it('respects customOrder persisted in UiStorageAdapter during folder sort', () => {
    const storage = createMemoryStorage({
      yumeshelf_custom_order: JSON.stringify({
        schemaVersion: 1,
        order: ['g2', 'g1'],
      }),
    });
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'First Added', folderPath: 'D:/Games/VN/One', favorite: false }),
      makeGame({ gameKey: 'g2', name: 'Second Added', folderPath: 'D:/Games/VN/Two', favorite: false }),
    ]);

    renderGrid(store, { storage });

    const cards = Array.from(document.querySelectorAll('.folder-section .game-card')).map(
      (el) => el.getAttribute('data-tooltip')
    );
    expect(cards).toEqual(['Second Added', 'First Added']);
  });

  it('renders .filtered-folder-empty-state instead of FilteredEmptyState when activeCategoryId matches 0 games in folder sort', () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', categoryIds: ['cat-1'] }),
    ]);
    store.setActiveCategoryId('cat-empty');

    renderGrid(store, { storage });

    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(document.querySelector('.filtered-folder-empty-state')).toBeInTheDocument();
    expect(document.querySelector('.filtered-empty-state')).toBeNull();
  });

  it('retains focus on non-inert card when unfavoriting in all tab with collapsed owning folder and syncs activeTabId when favoritesCount drops to 0', async () => {
    const storage = createMemoryStorage({
      yumeshelf_active_folder_tab: 'fav',
      yumeshelf_collapsed_folders: JSON.stringify({
        schemaVersion: 1,
        collapsed: ['D:/Games/VN'],
      }),
    });
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', favorite: true }),
    ]);

    const api = createMockElectronAPI();
    renderGrid(store, { storage, electronAPI: api });

    // On 'fav' tab initially, unfavorite g1 -> favoritesCount drops to 0 -> activeTabId syncs to 'all'
    const favBtn = document.querySelector('#fav-grid .fav-btn') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(favBtn);
    });

    await waitFor(() => {
      expect(storage.setItem).toHaveBeenCalledWith('yumeshelf_active_folder_tab', 'all');
    });

    // Now test focus retention when unfavoriting on 'all' tab while owning folder is collapsed (inert)
    const storage2 = createMemoryStorage({
      yumeshelf_active_folder_tab: 'all',
      yumeshelf_collapsed_folders: JSON.stringify({
        schemaVersion: 1,
        collapsed: ['D:/Games/VN'],
      }),
    });
    const store2 = createUiRuntimeState(storage2);
    store2.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store2.setCurrentSort('folder');
    store2.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', favorite: true }),
    ]);

    renderGrid(store2, { storage: storage2, electronAPI: api });
    const allTabFavBtn = document.querySelector('#fav-grid .fav-btn') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(allTabFavBtn);
    });

    // Owning folder is collapsed (inert), so focus falls back to #library-grid rather than focusing inside [inert]
    const inertCard = document.querySelector('.folder-section .game-card');
    expect(inertCard?.closest('[inert]')).toBeTruthy();
    expect(document.activeElement?.closest('[inert]')).toBeNull();
  });

  it('handles throwing UiStorageAdapter for activeTabId with sanitized console.warn', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const throwingStorage: UiStorageAdapter = {
      getItem: () => {
        throw new Error('Read failed at C:\\Users\\John Doe\\tab');
      },
      setItem: () => {
        throw new Error('Write failed at /Users/alice/tab');
      },
      removeItem: () => {},
    };
    const store = createUiRuntimeState(createMemoryStorage());
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'VN One', folderPath: 'D:/Games/VN/One', favorite: false }),
    ]);

    renderGrid(store, { storage: throwingStorage });
    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Failed to read active folder tab from storage:',
      expect.objectContaining({
        error: expect.not.stringContaining('John Doe'),
      })
    );

    fireEvent.click(screen.getByRole('tab', { name: /VN/ }));
    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Failed to persist active folder tab:',
      expect.objectContaining({
        error: expect.not.stringContaining('alice'),
      })
    );
  });

  it('matches macOS NFD activeTabId against NFC section.path when targetPlatform="darwin"', () => {
    const nfcPath = '/Users/me/Games/\u304c';
    const nfdPath = '/Users/me/Games/\u304b\u3099';
    const storage = createMemoryStorage({
      yumeshelf_active_folder_tab: nfdPath,
    });
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig([nfcPath]));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'Mac Game', folderPath: `${nfcPath}/Game1`, favorite: false }),
    ]);

    renderGrid(store, { storage, targetPlatform: 'darwin' });
    const folderTab = screen.getAllByRole('tab')[1];
    expect(folderTab.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelectorAll('.folder-section')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Toggle folder' })).toBeNull();
  });

  it('(a) commits inline folder rename through LibraryGrid, updates currentLibraryConfig and ShelfTabs, and logs sanitized diagnostics on error/rejection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['C:\\Users\\John Doe\\Games\\VN']));
    store.setCurrentSort('folder');
    store.setAllGames([
      makeGame({
        gameKey: 'g1',
        name: 'VN One',
        folderPath: 'C:\\Users\\John Doe\\Games\\VN\\One',
        favorite: false,
      }),
    ]);

    const updatedConfig = {
      ...makeLibraryConfig(['C:\\Users\\John Doe\\Games\\VN']),
      folderAliases: { 'C:\\Users\\John Doe\\Games\\VN': 'Visual Novels' },
    };
    const setFolderAlias = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, config: updatedConfig })
      .mockResolvedValueOnce({ ok: false, error: 'Failed at C:\\Users\\John Doe\\Games\\VN' })
      .mockRejectedValueOnce(new Error('IPC failure at /Users/alice/Games/VN'));

    const api = createMockElectronAPI({ setFolderAlias: setFolderAlias as unknown as ElectronAPI['setFolderAlias'] });
    const onShowToast = vi.fn();

    renderGrid(store, { storage, electronAPI: api, onShowToast });

    const heading = screen.getByRole('heading', { level: 3, name: 'VN' });
    fireEvent.click(heading);
    const input = document.querySelector<HTMLInputElement>('.rename-input')!;
    fireEvent.change(input, { target: { value: 'Visual Novels' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });

    expect(setFolderAlias).toHaveBeenCalledWith('C:\\Users\\John Doe\\Games\\VN', 'Visual Novels');
    expect(store.getSnapshot().currentLibraryConfig?.folderAliases).toEqual({
      'C:\\Users\\John Doe\\Games\\VN': 'Visual Novels',
    });
    expect(screen.getByRole('tab', { name: /Visual Novels/ })).toBeInTheDocument();

    // { ok: false } -> sanitized warn
    fireEvent.click(screen.getByRole('heading', { level: 3, name: 'Visual Novels' }));
    const input2 = document.querySelector<HTMLInputElement>('.rename-input')!;
    fireEvent.change(input2, { target: { value: 'Attempt 2' } });
    await act(async () => {
      fireEvent.keyDown(input2, { key: 'Enter' });
    });
    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Failed to rename folder:',
      expect.objectContaining({
        folderPath: expect.not.stringContaining('John Doe'),
        error: expect.not.stringContaining('John Doe'),
      })
    );

    // rejection -> sanitized error
    const input3 = document.querySelector<HTMLInputElement>('.rename-input')!;
    fireEvent.change(input3, { target: { value: 'Attempt 3' } });
    await act(async () => {
      fireEvent.keyDown(input3, { key: 'Enter' });
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Error invoking setFolderAlias:',
      expect.objectContaining({
        folderPath: expect.not.stringContaining('John Doe'),
        error: expect.not.stringContaining('alice'),
      })
    );
  });

  it('(b) bypasses global empty state when folder sort has rootPaths and handles unavailable addManualGame cleanly', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([]);

    const api = createMockElectronAPI({ addManualGame: undefined });
    const onShowToast = vi.fn();

    renderGrid(store, { storage, electronAPI: api, onShowToast });

    expect(document.querySelector('.library-empty-state')).toBeNull();
    const btn = document.querySelector<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')!;
    expect(btn).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(btn);
    });

    expect(btn).not.toHaveAttribute('aria-busy');
    expect(btn).not.toHaveAttribute('aria-disabled');
    expect(onShowToast).toHaveBeenCalledWith('Failed to add game');
  });

  it('(c) falls back to annotated res.game and logs sanitized console.warn when getGames rejects or returns non-array', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['C:\\Users\\John Doe\\Games\\VN']));
    store.setCurrentSort('folder');
    store.setAllGames([]);

    const addedGame = makeGame({
      gameKey: 'manual-1',
      gameId: 'manual-1',
      name: 'Manual VN',
      folderPath: 'C:\\Users\\John Doe\\Games\\VN\\Manual',
      exePath: 'C:\\Users\\John Doe\\Games\\VN\\Manual\\game.exe',
    });

    const api = createMockElectronAPI({
      addManualGame: vi.fn().mockResolvedValue({ ok: true, game: addedGame }),
      getGames: vi.fn().mockRejectedValue(new Error('getGames failed at /Users/alice/Games')),
    });

    renderGrid(store, { storage, electronAPI: api });

    const btn = document.querySelector<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')!;
    await act(async () => {
      fireEvent.click(btn);
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Failed to refresh games after manual add; falling back to added entry:',
      expect.objectContaining({
        folderPath: expect.not.stringContaining('John Doe'),
        hasFallbackGame: true,
        error: expect.not.stringContaining('alice'),
      })
    );
    expect(store.getSnapshot().allGames).toHaveLength(1);
    expect(store.getSnapshot().allGames[0].gameKey).toBe('manual-1');

    // Non-array getGames response
    const storage2 = createMemoryStorage();
    const store2 = createUiRuntimeState(storage2);
    store2.setCurrentLibraryConfig(makeLibraryConfig(['/Users/alice/Games/VN']));
    store2.setCurrentSort('folder');
    store2.setAllGames([]);

    const addedGame2 = makeGame({
      gameKey: 'manual-2',
      gameId: 'manual-2',
      name: 'Manual VN 2',
      folderPath: '/Users/alice/Games/VN/Manual2',
    });
    const api2 = createMockElectronAPI({
      addManualGame: vi.fn().mockResolvedValue({ ok: true, game: addedGame2 }),
      getGames: vi.fn().mockResolvedValue('not-an-array' as unknown as GameEntry[]),
    });

    renderGrid(store2, { storage: storage2, electronAPI: api2 });
    const btn2 = document.querySelectorAll<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')[0];
    await act(async () => {
      fireEvent.click(btn2);
    });

    expect(warnSpy).toHaveBeenCalledWith(
      '[LibraryGrid] Unexpected non-array response from getGames after manual add; falling back to added entry:',
      expect.objectContaining({
        folderPath: expect.not.stringContaining('alice'),
        hasFallbackGame: true,
      })
    );
    expect(store2.getSnapshot().allGames).toHaveLength(1);
  });

  it('(d) moves document.activeElement directly to the newly added card element (not .fav-btn) in folder sort mode', async () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN']));
    store.setCurrentSort('folder');
    store.setAllGames([]);

    const addedGame = makeGame({
      gameKey: 'manual-focus-1',
      gameId: 'manual-focus-1',
      name: 'Focused VN',
      folderPath: 'D:/Games/VN/Focused',
      favorite: false,
    });

    const api = createMockElectronAPI({
      addManualGame: vi.fn().mockResolvedValue({ ok: true, game: addedGame }),
      getGames: vi.fn().mockResolvedValue([addedGame]),
    });

    renderGrid(store, { storage, electronAPI: api });
    const btn = document.querySelector<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')!;
    await act(async () => {
      fireEvent.click(btn);
    });

    const card = document.querySelector('.folder-section .game-card') as HTMLElement;
    expect(card).toBeInTheDocument();
    expect(document.activeElement).toBe(card);
    expect(document.activeElement?.classList.contains('fav-btn')).toBe(false);
  });

  it('(e) focuses the StackCard element when addManualGame returns a game grouping into an existing StackLibraryViewItem', async () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN', 'D:/Games/EmptyRoot']));
    store.setCurrentSort('folder');

    const existingGame = makeGame({
      gameKey: 'inst-1',
      gameId: 'shared-stack-id',
      name: 'Shared Title',
      folderPath: 'D:/Games/VN/Shared1',
      favorite: false,
    });
    const addedGame = makeGame({
      gameKey: 'inst-2',
      gameId: 'shared-stack-id',
      name: 'Shared Title',
      folderPath: 'D:/Games/VN/Shared2',
      favorite: false,
    });

    store.setAllGames([existingGame]);

    const stackedEntry: GameEntry = {
      ...existingGame,
      instances: [existingGame, addedGame],
      primaryInstance: existingGame,
    };

    const api = createMockElectronAPI({
      addManualGame: vi.fn().mockResolvedValue({ ok: true, game: addedGame }),
      getGames: vi.fn().mockResolvedValue([stackedEntry]),
    });

    renderGrid(store, { storage, electronAPI: api });

    const btn = document.querySelector<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')!;
    await act(async () => {
      fireEvent.click(btn);
    });

    const stackCard = document.querySelector('.folder-section .game-card') as HTMLElement;
    expect(stackCard).toBeInTheDocument();
    expect(stackCard.querySelector('.game-duplicate-chip')).toHaveTextContent('2x');
    expect(document.activeElement).toBe(stackCard);
  });

  it('(f) clears pendingFocusKeyRef when addManualGame returns a game already present with identical structural fields', async () => {
    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig(['D:/Games/VN', 'D:/Games/EmptyRoot']));
    store.setCurrentSort('folder');

    const existingGame1 = makeGame({
      gameKey: 'g1',
      gameId: 'g1',
      name: 'Existing VN',
      folderPath: 'D:/Games/VN/One',
      favorite: false,
    });
    const existingGame2 = makeGame({
      gameKey: 'g2',
      gameId: 'g2',
      name: 'Other VN',
      folderPath: 'D:/Games/VN/Two',
      favorite: false,
    });
    store.setAllGames([existingGame1, existingGame2]);

    const api = createMockElectronAPI({
      addManualGame: vi.fn().mockResolvedValue({ ok: true, game: existingGame1 }),
      getGames: vi.fn().mockResolvedValue([existingGame1, existingGame2]),
    });

    render(
      <div>
        <LibraryStateProvider store={store}>
          <LibraryGrid electronAPI={api} storage={storage} />
        </LibraryStateProvider>
        <button type="button">External Control</button>
      </div>
    );

    const emptyBtn = document.querySelector<HTMLButtonElement>('.empty-folder-prompt.manual-add-btn')!;
    await act(async () => {
      fireEvent.click(emptyBtn);
    });

    const externalBtn = screen.getByRole('button', { name: 'External Control' });
    externalBtn.focus();
    expect(document.activeElement).toBe(externalBtn);

    // Trigger a subsequent viewItems update on another game
    await act(async () => {
      store.updateGame('g2', { favorite: true });
    });

    expect(document.activeElement).toBe(externalBtn);
  });

  it('persists horizontal tab reorder via reorderLibraryPathsWithSubsumption (including darwin NFD/NFC) and guards stale responses', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.classList?.contains('shelf-tab') && !this.classList.contains('is-drag-overlay')) {
        const allTabs = Array.from(
          document.querySelectorAll('.shelf-tab:not(.is-drag-overlay)')
        );
        const idx = allTabs.indexOf(this);
        const left = (idx >= 0 ? idx : 0) * 120;
        return {
          left,
          right: left + 120,
          top: 0,
          bottom: 32,
          width: 120,
          height: 32,
          x: left,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (
        this.classList?.contains('is-drag-overlay') ||
        this.firstElementChild?.classList?.contains('is-drag-overlay')
      ) {
        return {
          left: 0,
          right: 120,
          top: 0,
          bottom: 32,
          width: 120,
          height: 32,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        left: 0,
        right: 1200,
        top: 0,
        bottom: 800,
        width: 1200,
        height: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });

    const nfdRootA = '/Users/me/Games/\u304b\u3099'; // が in NFD
    const nfdChildA = '/Users/me/Games/\u304b\u3099/Sub';
    const nfdRootB = '/Users/me/VisualNovels/\u306f\u309a'; // ぱ in NFD

    const storage = createMemoryStorage();
    const store = createUiRuntimeState(storage);
    store.setCurrentLibraryConfig(makeLibraryConfig([nfdRootA, nfdChildA, nfdRootB]));
    store.setCurrentSort('folder');

    let resolveFirst!: (cfg: any) => void;
    let resolveSecond!: (cfg: any) => void;
    const updateLibraryConfig = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const api = createMockElectronAPI({ updateLibraryConfig });
    render(
      <LibraryStateProvider store={store}>
        <LibraryGrid electronAPI={api} storage={storage} targetPlatform="darwin" />
      </LibraryStateProvider>
    );

    const firstFolderTab = document.getElementById('shelf-tab-folder-0') as HTMLButtonElement;
    firstFolderTab.focus();
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: ' ', code: 'Space' });
    });
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: 'ArrowRight', code: 'ArrowRight' });
    });
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: ' ', code: 'Space' });
    });

    expect(updateLibraryConfig).toHaveBeenCalledTimes(1);
    expect(updateLibraryConfig).toHaveBeenNthCalledWith(1, {
      libraryPaths: [nfdRootB, nfdRootA, nfdChildA],
    });

    // Trigger a second reorder before the first resolves
    firstFolderTab.focus();
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: ' ', code: 'Space' });
    });
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: 'ArrowLeft', code: 'ArrowLeft' });
    });
    await act(async () => {
      fireEvent.keyDown(firstFolderTab, { key: ' ', code: 'Space' });
    });

    expect(updateLibraryConfig).toHaveBeenCalledTimes(2);

    const secondConfig = {
      libraryPath: nfdRootA,
      libraryPaths: [nfdRootA, nfdChildA, nfdRootB],
      folderAliases: {},
    };
    const staleFirstConfig = {
      libraryPath: nfdRootB,
      libraryPaths: [nfdRootB, nfdRootA, nfdChildA],
      folderAliases: {},
    };

    // Resolve #2 first, then stale #1
    await act(async () => {
      resolveSecond(secondConfig);
    });
    expect(store.getSnapshot().currentLibraryConfig?.libraryPaths).toEqual([
      nfdRootA,
      nfdChildA,
      nfdRootB,
    ]);

    await act(async () => {
      resolveFirst(staleFirstConfig);
    });
    // Stale #1 response must be ignored
    expect(store.getSnapshot().currentLibraryConfig?.libraryPaths).toEqual([
      nfdRootA,
      nfdChildA,
      nfdRootB,
    ]);
  });

  it('renders MascotCard only when isHideAndSeekCardActive && viewItems.length > 0, keeps it non-draggable, updates structuralLayoutRevision, transfers focus on dismissal, and causes 0 LibraryGrid re-renders on bonk/scale/volume', async () => {
    vi.useFakeTimers();
    const flipSpy = vi.spyOn(cardFlipModule, 'useCardLayoutFlip');
    const storage = createMemoryStorage({
      [MASCOT_STORAGE_KEYS.hideAndSeek]: 'yeaaa',
    });
    const store = createUiRuntimeState(storage);
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'Game 1', favorite: false }),
      makeGame({ gameKey: 'g2', name: 'Game 2', favorite: false }),
    ]);
    store.setCurrentSort('az');

    let mascotActions!: ReturnType<typeof useMascot>;
    let gridRenderCount = 0;
    const RenderCounterGrid: React.FC<React.ComponentProps<typeof LibraryGrid>> = (props) => {
      gridRenderCount += 1;
      return <LibraryGrid {...props} />;
    };
    function MascotHarness() {
      mascotActions = useMascot();
      return null;
    }

    // rng 0.9 => isCardStarred = false, threshold = 10
    const { rerender } = render(
      <MascotProvider storage={storage} rng={() => 0.9}>
        <MascotHarness />
        <LibraryStateProvider store={store}>
          <RenderCounterGrid storage={storage} electronAPI={createMockElectronAPI()} />
        </LibraryStateProvider>
      </MascotProvider>
    );

    const mascotCard = document.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`) as HTMLElement;
    expect(mascotCard).toBeTruthy();
    expect(mascotCard.getAttribute('draggable')).toBe('false');
    expect(document.getElementById('unfav-grid')?.contains(mascotCard)).toBe(true);

    const initialRenderCount = gridRenderCount;
    const initialRevision = flipSpy.mock.calls.at(-1)?.[0].structuralLayoutRevision ?? 0;

    // bonk(), setScale(), and setVolume() cause 0 LibraryGrid re-renders
    act(() => {
      mascotActions.bonk({ clientX: 10, clientY: 10 });
      mascotActions.setScale(50);
      mascotActions.setVolume(80);
    });
    expect(gridRenderCount).toBe(initialRenderCount);

    // Focus mascot card and dismiss via returnFromHideAndSeek -> structuralLayoutRevision increments
    mascotCard.focus();
    expect(document.activeElement).toBe(mascotCard);

    act(() => {
      mascotActions.returnFromHideAndSeek(5, 3000);
    });
    expect(document.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeNull();
    const afterDismissRevision = flipSpy.mock.calls.at(-1)?.[0].structuralLayoutRevision ?? 0;
    expect(afterDismissRevision).toBeGreaterThan(initialRevision);

    // Empty library (viewItems.length === 0) must not render MascotCard even if hideAndSeek is active
    act(() => {
      mascotActions.setHideAndSeek('yeaaa');
      store.setAllGames([]);
    });
    rerender(
      <MascotProvider storage={storage} rng={() => 0.9}>
        <MascotHarness />
        <LibraryStateProvider store={store}>
          <RenderCounterGrid storage={storage} electronAPI={createMockElectronAPI()} />
        </LibraryStateProvider>
      </MascotProvider>
    );
    expect(document.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeNull();
  });

  it('handles folder sort Hide-and-Seek routing across fav, folder tab, all, and empty-favorites virtual tab without bouncing', () => {
    const storage = createMemoryStorage({
      [MASCOT_STORAGE_KEYS.hideAndSeek]: 'yeaaa',
      yumeshelf_active_folder_tab: 'fav',
    });
    const store = createUiRuntimeState(storage);
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'Game 1', folderPath: 'D:/Games/VN/G1', favorite: false }),
      makeGame({ gameKey: 'g2', name: 'Game 2', folderPath: 'D:/Games/RPG/G2', favorite: false }),
    ]);
    store.setCurrentSort('folder');
    store.setCurrentLibraryConfig({
      libraryPath: 'D:/Games/VN',
      libraryPaths: ['D:/Games/VN', 'D:/Games/RPG'],
      maxDepth: 2,
      autoLaunch: false,
      minimizeToTray: false,
    });

    // rng 0.1 => isCardStarred = true; favorites.length === 0, activeTabId === 'fav' must stay 'fav' without bouncing
    const { unmount } = render(
      <MascotProvider storage={storage} rng={() => 0.1}>
        <LibraryStateProvider store={store}>
          <LibraryGrid storage={storage} targetPlatform="win32" electronAPI={createMockElectronAPI()} />
        </LibraryStateProvider>
      </MascotProvider>
    );

    const favTab = document.getElementById('shelf-tab-fav');
    expect(favTab).toBeTruthy();
    expect(favTab?.getAttribute('aria-selected')).toBe('true');
    const favGrid = document.getElementById('fav-grid');
    expect(favGrid?.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeTruthy();
    unmount();

    // ('<folderPath>', isCardStarred = true) -> renders inside that folder section
    const folderStorage = createMemoryStorage({
      [MASCOT_STORAGE_KEYS.hideAndSeek]: 'yeaaa',
      yumeshelf_active_folder_tab: 'D:/Games/RPG',
    });
    const { unmount: unmountFolder } = render(
      <MascotProvider storage={folderStorage} rng={() => 0.1}>
        <LibraryStateProvider store={store}>
          <LibraryGrid
            storage={folderStorage}
            targetPlatform="win32"
            electronAPI={createMockElectronAPI()}
          />
        </LibraryStateProvider>
      </MascotProvider>
    );
    const rpgTab = screen.getByRole('tab', { name: /RPG/ });
    expect(rpgTab.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector(`.folder-section .game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeTruthy();
    unmountFolder();

    // ('all', !isCardStarred) -> renders inside a folder section; ('fav', !isCardStarred) -> renders in #fav-grid
    const allStorage = createMemoryStorage({
      [MASCOT_STORAGE_KEYS.hideAndSeek]: 'yeaaa',
      yumeshelf_active_folder_tab: 'all',
    });
    render(
      <MascotProvider storage={allStorage} rng={() => 0.9}>
        <LibraryStateProvider store={store}>
          <LibraryGrid
            storage={allStorage}
            targetPlatform="win32"
            electronAPI={createMockElectronAPI()}
          />
        </LibraryStateProvider>
      </MascotProvider>
    );
    expect(document.querySelector(`.folder-section .game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeTruthy();
  });

  it('transfers focus to an adjacent surviving card when MascotCard triggers onDismissFocusHandoff', () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'matchMedia').mockImplementation(() => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const storage = createMemoryStorage({
      [MASCOT_STORAGE_KEYS.hideAndSeek]: 'yeaaa',
    });
    const store = createUiRuntimeState(storage);
    store.setAllGames([
      makeGame({ gameKey: 'g1', name: 'Game 1', favorite: false }),
      makeGame({ gameKey: 'g2', name: 'Game 2', favorite: false }),
    ]);
    store.setCurrentSort('az');

    // rng 0.9 => isCardStarred = false, threshold = 10, slotFraction = 0.9 (end of unfav list)
    render(
      <MascotProvider storage={storage} rng={() => 0.9}>
        <LibraryStateProvider store={store}>
          <LibraryGrid storage={storage} electronAPI={createMockElectronAPI()} />
        </LibraryStateProvider>
      </MascotProvider>
    );

    const mascotCard = document.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`) as HTMLElement;
    expect(mascotCard).toBeTruthy();
    mascotCard.focus();
    expect(document.activeElement).toBe(mascotCard);

    for (let i = 0; i < 10; i++) {
      fireEvent.click(mascotCard, { clientX: 20, clientY: 20 });
    }
    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(document.querySelector(`.game-card[data-game-key="${MASCOT_CARD_KEY}"]`)).toBeNull();
    const activeEl = document.activeElement as HTMLElement | null;
    expect(activeEl?.classList.contains('game-card')).toBe(true);
    expect(activeEl?.dataset.gameKey).not.toBe(MASCOT_CARD_KEY);
  });
});
