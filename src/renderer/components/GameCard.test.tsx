import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddonManifest, InstalledAddonRecord } from '@yumeshelf/addons';
import type { ElectronAPI, GameAddonCompatibilityIpcEntry } from '../../shared/types/ipc';
import { LibraryStateProvider } from '../context/LibraryStateContext';
import { createUiRuntimeState } from '../state/ui-runtime-state';
import type { GameEntry } from '../types/game';
import { GameCard } from './GameCard';

const BASE_GAME: GameEntry = {
  gameKey: 'main::rpg/alpha',
  gameId: 'alpha-id',
  name: 'Alpha Quest',
  folderName: 'Alpha',
  relativePath: 'RPG/Alpha',
  relativePathDisplay: '/Games/RPG',
  exePath: 'D:\\Games\\RPG\\Alpha\\Game.exe',
  favorite: false,
  playtime: 7500000,
};

describe('GameCard', () => {
  it('renders data-game-key, title, favorite classes, native buttons, inline SVGs, and forwards ref/rest attributes', () => {
    const ref = React.createRef<HTMLDivElement>();
    const { container, rerender } = render(
      <GameCard
        ref={ref}
        game={BASE_GAME}
        showPath
        data-testid="custom-card"
        aria-describedby="desc-1"
      />
    );

    const card = screen.getByRole('article');
    expect(ref.current).toBe(card);
    expect(card).toHaveAttribute('data-game-key', 'main::rpg/alpha');
    expect(card).toHaveAttribute('data-testid', 'custom-card');
    expect(card).toHaveAttribute('aria-describedby', 'desc-1');
    expect(card).toHaveAttribute('tabindex', '0');
    expect(card).not.toHaveAttribute('draggable');
    expect(card).toHaveClass('game-card');
    expect(card).not.toHaveClass('favorited');

    const favBtn = screen.getByRole('button', { name: 'Add to favorites' });
    expect(favBtn.tagName).toBe('BUTTON');
    expect(favBtn).toHaveAttribute('type', 'button');
    expect(favBtn).toHaveClass('fav-btn');
    expect(favBtn).not.toHaveClass('active');
    expect(favBtn).toHaveAttribute('aria-pressed', 'false');
    expect(favBtn).toHaveAttribute('title', 'Add to favorites');
    expect(favBtn.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();

    const menuBtn = screen.getByRole('button', { name: 'Game options' });
    expect(menuBtn.tagName).toBe('BUTTON');
    expect(menuBtn).toHaveAttribute('type', 'button');
    expect(menuBtn).toHaveClass('menu-btn');
    expect(menuBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(menuBtn).toHaveAttribute('aria-expanded', 'false');
    expect(menuBtn).toHaveAttribute('title', 'Game options');
    expect(menuBtn.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();

    expect(container.querySelector('.game-title')).toHaveTextContent('Alpha Quest');
    expect(container.querySelector('.game-status')).toHaveTextContent('Never played');
    expect(container.querySelector('.game-playtime')).toHaveTextContent('2h 5m');
    expect(container.querySelector('.game-path')).toHaveTextContent('/Games/RPG');

    rerender(<GameCard ref={ref} game={{ ...BASE_GAME, favorite: true }} />);
    expect(card).toHaveClass('game-card', 'favorited');
    const activeFavBtn = screen.getByRole('button', { name: 'Remove from favorites' });
    expect(activeFavBtn).toHaveClass('fav-btn', 'active');
    expect(activeFavBtn).toHaveAttribute('aria-pressed', 'true');
    expect(activeFavBtn).toHaveAttribute('title', 'Remove from favorites');
  });

  it('enforces preventable event contract on fav-btn and menu-btn without stopping propagation, and launches on card click/keyboard', () => {
    const onLaunch = vi.fn();
    const onToggleFavorite = vi.fn();
    const docClickSpy = vi.fn();
    document.addEventListener('click', docClickSpy);

    try {
      render(<GameCard game={BASE_GAME} onLaunch={onLaunch} onToggleFavorite={onToggleFavorite} />);
      const card = screen.getByRole('article');
      const favBtn = screen.getByRole('button', { name: 'Add to favorites' });

      const favEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
      favBtn.dispatchEvent(favEvent);
      expect(favEvent.defaultPrevented).toBe(true);
      expect(onToggleFavorite).toHaveBeenCalledWith(BASE_GAME);
      expect(onLaunch).not.toHaveBeenCalled();
      expect(docClickSpy).toHaveBeenCalledTimes(1);

      fireEvent.click(card);
      expect(onLaunch).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(card, { key: 'Enter' });
      expect(onLaunch).toHaveBeenCalledTimes(2);

      fireEvent.keyDown(card, { key: ' ' });
      expect(onLaunch).toHaveBeenCalledTimes(3);
    } finally {
      document.removeEventListener('click', docClickSpy);
    }
  });

  it('opens dropdown menu with .show, renders native button items, supports conditional reset-save-folder, and dismisses on outside pointerdown or Escape', () => {
    const onMenuAction = vi.fn();
    const onOpenSaveEditor = vi.fn();
    const { container, rerender } = render(
      <GameCard
        game={BASE_GAME}
        onMenuAction={onMenuAction}
        onOpenSaveEditor={onOpenSaveEditor}
      />
    );

    const menuBtn = screen.getByRole('button', { name: 'Game options' });
    fireEvent.click(menuBtn);

    const menu = screen.getByRole('menu', { name: 'Game options' });
    expect(menu).toHaveClass('dropdown-menu', 'show');
    expect(menuBtn).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector('.action-reset-save-folder')).not.toBeInTheDocument();

    const items = menu.querySelectorAll('.dropdown-item:not(.has-submenu)');
    expect(items.length).toBeGreaterThan(0);
    items.forEach((item) => {
      expect(item.tagName).toBe('BUTTON');
      expect(item).toHaveAttribute('type', 'button');
    });
    const submenus = menu.querySelectorAll('.dropdown-item.has-submenu');
    expect(submenus).toHaveLength(2);
    submenus.forEach((submenu) => {
      expect(submenu).toHaveAttribute('role', 'menuitem');
      expect(submenu).toHaveAttribute('aria-haspopup', 'menu');
    });

    // Escape dismisses and restores focus to menuBtn
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(menuBtn);

    // Re-open with saveFolderOverride present
    rerender(
      <GameCard
        game={{ ...BASE_GAME, saveFolderOverride: 'D:\\CustomSaves' }}
        onMenuAction={onMenuAction}
        onOpenSaveEditor={onOpenSaveEditor}
      />
    );
    fireEvent.click(menuBtn);
    const resetItem = container.querySelector('.action-reset-save-folder') as HTMLButtonElement;
    expect(resetItem).toBeInTheDocument();
    fireEvent.click(resetItem);
    expect(onMenuAction).toHaveBeenCalledWith(
      'reset-save-folder',
      expect.objectContaining({ gameKey: 'main::rpg/alpha' }),
      undefined
    );
    expect(document.activeElement).toBe(menuBtn);

    // Open Save Editor restores focus and invokes callback
    fireEvent.click(menuBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open Save Editor' }));
    expect(onOpenSaveEditor).toHaveBeenCalledWith('main::rpg/alpha');
    expect(document.activeElement).toBe(menuBtn);

    // Outside pointerdown dismisses menu
    fireEvent.click(menuBtn);
    expect(screen.getByRole('menu', { name: 'Game options' })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('handles inline rename lifecycle: focus+select, Enter commit without duplicate blur, Escape cancel, and external blur without focus hijacking', () => {
    const onMenuAction = vi.fn();
    const onLaunch = vi.fn();
    render(
      <div>
        <GameCard game={BASE_GAME} onMenuAction={onMenuAction} onLaunch={onLaunch} />
        <button type="button" data-testid="external-btn">
          External
        </button>
      </div>
    );

    const card = screen.getByRole('article');
    const menuBtn = screen.getByRole('button', { name: 'Game options' });

    // Start rename
    fireEvent.click(menuBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));

    const input = screen.getByRole('textbox', { name: 'Rename game title' }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(BASE_GAME.name.length);

    // Clicking inside input does not launch card
    fireEvent.click(input);
    expect(onLaunch).not.toHaveBeenCalled();

    // Commit via Enter trims whitespace and dispatches once
    fireEvent.change(input, { target: { value: '  Alpha Reloaded  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(onMenuAction).toHaveBeenCalledTimes(1);
    expect(onMenuAction).toHaveBeenCalledWith('rename', BASE_GAME, { newName: 'Alpha Reloaded' });
    expect(document.activeElement).toBe(card);

    // Escape cancels without dispatching and restores focus to menuBtn
    onMenuAction.mockClear();
    fireEvent.click(menuBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input2 = screen.getByRole('textbox', { name: 'Rename game title' });
    fireEvent.change(input2, { target: { value: 'Cancelled Name' } });
    fireEvent.keyDown(input2, { key: 'Escape' });
    fireEvent.blur(input2);
    expect(onMenuAction).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menuBtn);

    // Blur to external interactive target commits without stealing focus
    fireEvent.click(menuBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const input3 = screen.getByRole('textbox', { name: 'Rename game title' });
    const externalBtn = screen.getByTestId('external-btn');
    fireEvent.change(input3, { target: { value: 'Beta Name' } });
    externalBtn.focus();
    fireEvent.blur(input3, { relatedTarget: externalBtn });
    expect(onMenuAction).toHaveBeenCalledWith('rename', BASE_GAME, { newName: 'Beta Name' });
    expect(document.activeElement).toBe(externalBtn);
  });

  it('satisfies stylesheet contracts in menus-tooltips.css and game-cards.css', () => {
    const rootDir = path.resolve(__dirname, '../../..');
    const menusCss = fs.readFileSync(path.join(rootDir, 'src/styles/menus-tooltips.css'), 'utf8');
    const cardsCss = fs.readFileSync(path.join(rootDir, 'src/styles/game-cards.css'), 'utf8');

    expect(menusCss).toContain('width: 100%');
    expect(menusCss).toContain('background: transparent');
    expect(menusCss).toContain('border: none');
    expect(menusCss).toContain('font-family: inherit');
    expect(menusCss).toContain('text-align: left');
    expect(menusCss).toMatch(/\.dropdown-item:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\)/);

    expect(cardsCss).toMatch(/\.game-card:focus-within\s+\.menu-btn[\s\S]*?opacity:\s*1/);
    expect(cardsCss).toMatch(/\.fav-btn,\s*\.menu-btn[\s\S]*?border:\s*none[\s\S]*?padding:\s*0[\s\S]*?font-family:\s*inherit/);
    expect(cardsCss).toMatch(/\.fav-btn:focus-visible,\s*\.menu-btn:focus-visible[\s\S]*?outline:\s*2px solid var\(--accent\)[\s\S]*?opacity:\s*1/);
  });

  it('resolves dataUrl icon payloads returned by window.electronAPI.getIcon, respects iconFit, fades in, and falls back to 🎮', async () => {
    const getIcon = vi.fn().mockResolvedValue({
      dataUrl: 'data:image/png;base64,QUJD',
      fit: 'cover',
      source: 'pe-icon',
    });
    const prevApi = window.electronAPI;
    window.electronAPI = { ...prevApi, getIcon } as typeof window.electronAPI;
    try {
      const { container, rerender } = render(
        <GameCard game={{ ...BASE_GAME, exePath: 'C:/Games/Test/Game.exe' }} />
      );
      await waitFor(() => {
        const img = container.querySelector('.game-icon img') as HTMLImageElement | null;
        expect(img).toBeTruthy();
        expect(img?.getAttribute('src')).toBe('data:image/png;base64,QUJD');
        expect(img?.getAttribute('data-icon-fit')).toBe('cover');
        expect(img?.style.objectFit).toBe('cover');
        expect(img).toHaveClass('fade-in-icon');
      });

      const img = container.querySelector('.game-icon img') as HTMLImageElement;
      fireEvent.load(img);
      expect(img).toHaveClass('fade-in-icon', 'loaded');

      fireEvent.error(img);
      expect(container.querySelector('.game-icon-fallback')).toHaveTextContent('🎮');

      rerender(<GameCard game={{ ...BASE_GAME, exePath: undefined }} />);
      expect(container.querySelector('.game-icon-fallback')).toHaveTextContent('🎮');
    } finally {
      window.electronAPI = prevApi;
    }
  });

  it('places .game-duplicate-chip before .game-title and does not render legacy translation menu items', () => {
    const { container } = render(
      <GameCard
        game={{ ...BASE_GAME, duplicateCount: 2 }}
        showDuplicateChip
      />
    );

    const chip = container.querySelector('.game-duplicate-chip');
    const title = container.querySelector('.game-title');
    expect(chip).toHaveTextContent('2x');
    expect(chip && title && Boolean(chip.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Game options' }));
    expect(container.querySelector('.action-live-translate')).not.toBeInTheDocument();
    expect(container.querySelector('.action-pre-translate')).not.toBeInTheDocument();
  });

  it('toggles dropdown menu on card right-click, closes sibling menu on right-click elsewhere, and preserves native context menu on rename input', () => {
    const parentContextMenuSpy = vi.fn();
    render(
      <div onContextMenu={parentContextMenuSpy}>
        <GameCard game={BASE_GAME} data-testid="card-1" />
        <GameCard
          game={{ ...BASE_GAME, gameKey: 'main::rpg/beta', gameId: 'beta-id', name: 'Beta Quest' }}
          data-testid="card-2"
        />
      </div>
    );

    const card1 = screen.getByTestId('card-1');
    const card2 = screen.getByTestId('card-2');

    // First right-click opens Card 1 menu and prevents native menu & bubbling
    const openCard1Event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
    });
    expect(fireEvent(card1, openCard1Event)).toBe(false);
    expect(openCard1Event.defaultPrevented).toBe(true);
    expect(parentContextMenuSpy).not.toHaveBeenCalled();
    expect(screen.getAllByRole('menu', { name: 'Game options' })).toHaveLength(1);
    expect(card1.querySelector('.dropdown-menu')).toHaveClass('show');

    // Right-clicking Card 2 (pointerdown button=2 then contextmenu) closes Card 1 and opens Card 2
    fireEvent(
      card2,
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 })
    );
    const openCard2Event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
    });
    expect(fireEvent(card2, openCard2Event)).toBe(false);
    expect(card1.querySelector('.dropdown-menu')).not.toBeInTheDocument();
    expect(card2.querySelector('.dropdown-menu')).toHaveClass('show');

    // Second right-click on Card 2 (pointerdown button=2 then contextmenu) closes Card 2 cleanly
    fireEvent(
      card2,
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 })
    );
    const closeCard2Event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
    });
    expect(fireEvent(card2, closeCard2Event)).toBe(false);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    // During inline rename, right-clicking .rename-input preserves native context menu and does not open dropdown
    fireEvent.contextMenu(card1);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const renameInput = screen.getByRole('textbox', { name: 'Rename game title' });
    const inputCtxEvent = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
    });
    expect(fireEvent(renameInput, inputCtxEvent)).toBe(true);
    expect(inputCtxEvent.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('lazily fetches listAddonsForGame only when menu opens, renders Manage Add-ons & Pinned Add-ons (filtering unpinned/incompatible, locking when running, compact empty state, and sanitized warn on rejection)', async () => {
    const previousApi = window.electronAPI;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const makeRecord = (id: string, name: string, pinned: boolean): InstalledAddonRecord => ({
      id,
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      pinned,
      autoUpdate: true,
      manifest: {
        manifestVersion: 1,
        id,
        name,
        version: '1.0.0',
        author: 'Dev',
        description: 'Desc',
        engineCompatibility: ['Unity'],
        category: 'utility',
        strategy: 'launch-args',
      } as AddonManifest,
    });

    const entries: GameAddonCompatibilityIpcEntry[] = [
      { record: makeRecord('pinned-ok', 'Pinned Compatible', true), compatibility: 'exact' },
      { record: makeRecord('unpinned-ok', 'Unpinned Compatible', false), compatibility: 'exact' },
      { record: makeRecord('pinned-incompat', 'Pinned Incompatible', true), compatibility: 'incompatible' },
    ];

    let resolveFetch!: (val: GameAddonCompatibilityIpcEntry[]) => void;
    const listAddonsForGame = vi.fn(
      () =>
        new Promise<GameAddonCompatibilityIpcEntry[]>((res) => {
          resolveFetch = res;
        })
    );
    const addonApiMock = {
      listAddonsForGame,
    } satisfies Pick<ElectronAPI, 'listAddonsForGame'>;

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: addonApiMock,
    });

    const store = createUiRuntimeState();
    const onMenuAction = vi.fn();

    try {
      const { rerender } = render(
        <LibraryStateProvider store={store}>
          <GameCard
            game={{
              ...BASE_GAME,
              isRunning: false,
              addons: [{ addonId: 'pinned-ok', enabled: false }],
            }}
            onMenuAction={onMenuAction}
          />
        </LibraryStateProvider>
      );

      // Must NOT fetch on initial mount
      expect(listAddonsForGame).not.toHaveBeenCalled();

      // Opening menu triggers lazy fetch and distinguishes loading state from empty state
      const menuBtn = screen.getByRole('button', { name: 'Game options' });
      fireEvent.click(menuBtn);
      expect(listAddonsForGame).toHaveBeenCalledTimes(1);
      expect(listAddonsForGame).toHaveBeenCalledWith('main::rpg/alpha');
      expect(screen.getByTestId('pinned-addons-loading')).toBeInTheDocument();
      expect(screen.queryByTestId('pinned-addons-empty')).toBeNull();

      // Resolve fetch -> only pinned & compatible add-on is rendered
      await act(async () => {
        resolveFetch(entries);
        await Promise.resolve();
      });

      const pinnedItem = screen.getByTestId('pinned-addon-item-pinned-ok');
      expect(pinnedItem).toHaveAttribute('role', 'menuitemcheckbox');
      expect(pinnedItem).toHaveAttribute('aria-checked', 'false');
      expect(pinnedItem).not.toBeDisabled();
      expect(screen.queryByTestId('pinned-addon-item-unpinned-ok')).toBeNull();
      expect(screen.queryByTestId('pinned-addon-item-pinned-incompat')).toBeNull();

      // Manage Add-ons dispatches 'manage-addons'
      fireEvent.click(screen.getByRole('menuitem', { name: 'Manage Add-ons' }));
      expect(onMenuAction).toHaveBeenCalledWith(
        'manage-addons',
        expect.objectContaining({ gameKey: 'main::rpg/alpha' }),
        undefined
      );

      // Re-open and toggle pinned add-on -> dispatches 'toggle-addon' while keeping menu open
      listAddonsForGame.mockResolvedValueOnce(entries);
      fireEvent.click(menuBtn);
      const pinnedItem2 = await screen.findByTestId('pinned-addon-item-pinned-ok');
      fireEvent.click(pinnedItem2);
      expect(onMenuAction).toHaveBeenCalledWith(
        'toggle-addon',
        expect.objectContaining({ gameKey: 'main::rpg/alpha' }),
        { addonId: 'pinned-ok', enabled: true }
      );
      expect(screen.getByRole('menu', { name: 'Game options' })).toHaveClass('show');
      fireEvent.keyDown(document, { key: 'Escape' });

      // Running game locks pinned add-on checkboxes
      listAddonsForGame.mockResolvedValueOnce(entries);
      rerender(
        <LibraryStateProvider store={store}>
          <GameCard
            game={{
              ...BASE_GAME,
              isRunning: true,
              addons: [{ addonId: 'pinned-ok', enabled: true }],
            }}
            onMenuAction={onMenuAction}
          />
        </LibraryStateProvider>
      );
      fireEvent.click(menuBtn);
      const lockedPinned = await screen.findByTestId('pinned-addon-item-pinned-ok');
      expect(lockedPinned).toBeDisabled();
      expect(lockedPinned).toHaveAttribute('aria-disabled', 'true');
      fireEvent.keyDown(document, { key: 'Escape' });

      // Compact empty state when no pinned compatible add-ons exist
      listAddonsForGame.mockResolvedValueOnce([]);
      fireEvent.click(menuBtn);
      expect(await screen.findByTestId('pinned-addons-empty')).toHaveTextContent('No pinned add-ons');
      fireEvent.keyDown(document, { key: 'Escape' });

      // Rejection emits sanitized console.warn with <USER_DIR> and falls back to empty state
      listAddonsForGame.mockRejectedValueOnce(
        new Error('Failed reading C:\\Users\\alice\\addons\\installed.json')
      );
      fireEvent.click(menuBtn);
      expect(await screen.findByTestId('pinned-addons-empty')).toBeInTheDocument();
      expect(warnSpy).toHaveBeenCalledWith(
        '[GameCard] Failed to load pinned addons:',
        expect.objectContaining({
          gameKey: 'main::rpg/alpha',
          error: expect.stringContaining('<USER_DIR>'),
        })
      );
      const warnMeta = warnSpy.mock.calls[0]?.[1] as { error?: string };
      expect(warnMeta.error).not.toContain('alice');
    } finally {
      warnSpy.mockRestore();
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: previousApi,
      });
    }
  });

  it('shows task-in-progress indicator and blocks launch with localized conflict notification when isTaskBlocking is true', () => {
    const onLaunch = vi.fn();
    const onTaskLaunchBlocked = vi.fn();

    render(
      <GameCard
        game={BASE_GAME}
        isTaskBlocking
        onLaunch={onLaunch}
        onTaskLaunchBlocked={onTaskLaunchBlocked}
      />
    );

    const card = screen.getByRole('article');
    expect(card).toHaveClass('task-blocking');
    expect(card).toHaveAttribute('data-task-blocking', 'true');

    const indicator = screen.getByTestId('game-card-task-indicator');
    expect(indicator).toHaveTextContent('Task running');
    expect(indicator).toHaveAttribute(
      'title',
      'Cannot launch while an add-on task is modifying this game.'
    );

    fireEvent.click(card);
    fireEvent.keyDown(card, { key: 'Enter' });

    expect(onLaunch).not.toHaveBeenCalled();
    expect(onTaskLaunchBlocked).toHaveBeenCalledTimes(2);
    expect(onTaskLaunchBlocked).toHaveBeenCalledWith(
      'Cannot launch while an add-on task is modifying this game.',
      BASE_GAME
    );
  });

  it('renders pinned strategy="task" actions as menuitem triggers inside Pinned Add-ons >>, locks mutating actions while running, and preserves launch-bound checkboxes', async () => {
    const store = createUiRuntimeState();
    const taskEntries: GameAddonCompatibilityIpcEntry[] = [
      {
        compatibility: 'exact',
        record: {
          id: 'pinned-launch',
          version: '1.0.0',
          installedAt: '2026-01-01T00:00:00.000Z',
          pinned: true,
          autoUpdate: true,
          manifest: {
            manifestVersion: 1,
            id: 'pinned-launch',
            name: 'Launch Shim',
            version: '1.0.0',
            author: 'A',
            description: 'Launch-bound',
            engineCompatibility: ['RPGM'],
            category: 'translation',
            strategy: 'launch-args',
          },
        },
      },
      {
        compatibility: 'exact',
        record: {
          id: 'pinned-task',
          version: '1.0.0',
          installedAt: '2026-01-01T00:00:00.000Z',
          pinned: true,
          autoUpdate: true,
          manifest: {
            manifestVersion: 1,
            id: 'pinned-task',
            name: 'Pre-Translator',
            version: '1.0.0',
            author: 'YumeShelf',
            description: 'Batch tool',
            engineCompatibility: ['RPGM'],
            category: 'translation',
            strategy: 'task',
            variants: [
              {
                downloadUrl: 'https://example.com/tool.zip',
                sha256: 'a'.repeat(64),
                entryPoint: 'tool.exe',
              },
            ],
            credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
            actions: [
              {
                id: 'translate',
                label: 'Pre-Translate',
                argsTemplate: ['--run'],
              },
              {
                id: 'inspect',
                label: 'Inspect',
                argsTemplate: ['--inspect'],
                mutatesGameFiles: false,
              },
            ],
          },
        },
      },
    ];

    const listAddonsForGame = vi.fn().mockResolvedValue(taskEntries);
    const previousApi = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: { listAddonsForGame },
    });

    const onMenuAction = vi.fn();

    try {
      const { rerender } = render(
        <LibraryStateProvider store={store}>
          <GameCard
            game={{
              ...BASE_GAME,
              isRunning: false,
              addons: [{ addonId: 'pinned-launch', enabled: true }],
            }}
            onMenuAction={onMenuAction}
          />
        </LibraryStateProvider>
      );

      const menuBtn = screen.getByRole('button', { name: 'Game options' });
      fireEvent.click(menuBtn);

      const launchCheckbox = await screen.findByTestId('pinned-addon-item-pinned-launch');
      expect(launchCheckbox).toHaveAttribute('role', 'menuitemcheckbox');
      expect(launchCheckbox).toHaveAttribute('aria-checked', 'true');

      const mutatingTaskItem = screen.getByTestId('pinned-addon-task-pinned-task-translate');
      const readonlyTaskItem = screen.getByTestId('pinned-addon-task-pinned-task-inspect');
      expect(mutatingTaskItem).toHaveAttribute('role', 'menuitem');
      expect(readonlyTaskItem).toHaveAttribute('role', 'menuitem');
      expect(mutatingTaskItem).not.toBeDisabled();
      expect(readonlyTaskItem).not.toBeDisabled();

      fireEvent.click(mutatingTaskItem);
      expect(onMenuAction).toHaveBeenCalledWith(
        'run-addon-task',
        expect.objectContaining({ gameKey: 'main::rpg/alpha' }),
        expect.objectContaining({
          addonId: 'pinned-task',
          addonName: 'Pre-Translator',
          taskAction: expect.objectContaining({ id: 'translate', label: 'Pre-Translate' }),
          credentialsSchema: [{ key: 'apiKey', label: 'API Key', required: true }],
        })
      );

      // While game is running: mutating task action is disabled, read-only task action stays enabled
      rerender(
        <LibraryStateProvider store={store}>
          <GameCard
            game={{
              ...BASE_GAME,
              isRunning: true,
              addons: [{ addonId: 'pinned-launch', enabled: true }],
            }}
            onMenuAction={onMenuAction}
          />
        </LibraryStateProvider>
      );

      fireEvent.click(menuBtn);
      const lockedMutating = await screen.findByTestId('pinned-addon-task-pinned-task-translate');
      const unlockedReadonly = screen.getByTestId('pinned-addon-task-pinned-task-inspect');
      expect(lockedMutating).toBeDisabled();
      expect(lockedMutating).toHaveAttribute('aria-disabled', 'true');
      expect(unlockedReadonly).not.toBeDisabled();
    } finally {
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: previousApi,
      });
    }
  });

  it('flips Saves and Add-ons submenus to open-left when near the right viewport edge and renders Pinned Add-ons inline without a 3rd-level flyout', () => {
    const store = createUiRuntimeState();
    const originalInnerWidth = window.innerWidth;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 800 });

      render(
        <LibraryStateProvider store={store}>
          <GameCard game={BASE_GAME} />
        </LibraryStateProvider>
      );

      fireEvent.click(screen.getByRole('button', { name: 'Game options' }));

      const savesGroup = document.querySelector('.action-saves-group') as HTMLElement;
      const addonsGroup = document.querySelector('.action-addons-group') as HTMLElement;
      const savesSubmenu = savesGroup.querySelector(':scope > .dropdown-submenu') as HTMLElement;
      const addonsSubmenu = addonsGroup.querySelector(':scope > .dropdown-submenu') as HTMLElement;

      // Pinned Add-ons is rendered inline inside Add-ons submenu (no 3rd-level cascading flyout)
      expect(addonsSubmenu.querySelector('.dropdown-submenu')).toBeNull();
      expect(screen.getByTestId('pinned-addons-header')).toHaveTextContent('Pinned Add-ons');
      expect(screen.getByTestId('pinned-addons-list')).toBeInTheDocument();

      // Simulate card near the right viewport edge (left=600, right=760, viewport=800 -> only 40px on right)
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('dropdown-submenu')) {
          return { left: 0, right: 180, top: 0, bottom: 100, width: 180, height: 100, x: 0, y: 0, toJSON: () => ({}) };
        }
        return { left: 600, right: 760, top: 100, bottom: 132, width: 160, height: 32, x: 600, y: 100, toJSON: () => ({}) };
      });

      fireEvent.mouseEnter(savesGroup);
      expect(savesSubmenu.classList.contains('open-left')).toBe(true);

      fireEvent.mouseEnter(addonsGroup);
      expect(addonsSubmenu.classList.contains('open-left')).toBe(true);

      // Simulate card near the left viewport edge (left=40, right=200, viewport=800 -> plenty of space on right)
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('dropdown-submenu')) {
          return { left: 0, right: 180, top: 0, bottom: 100, width: 180, height: 100, x: 0, y: 0, toJSON: () => ({}) };
        }
        return { left: 40, right: 200, top: 100, bottom: 132, width: 160, height: 32, x: 40, y: 100, toJSON: () => ({}) };
      });

      fireEvent.mouseLeave(addonsGroup);
      fireEvent.mouseEnter(addonsGroup);
      expect(addonsSubmenu.classList.contains('open-left')).toBe(false);
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalInnerWidth,
      });
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      vi.restoreAllMocks();
    }
  });

  it('shows inline Pinned Add-ons count badge only when loaded with compatible items and preserves full-name title tooltips', async () => {
    let resolveFetch!: (entries: GameAddonCompatibilityIpcEntry[]) => void;
    const listAddonsForGame = vi.fn(
      () =>
        new Promise<GameAddonCompatibilityIpcEntry[]>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const originalElectronApi = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: { ...(originalElectronApi ?? {}), listAddonsForGame },
    });

    try {
      const store = createUiRuntimeState();
      render(
        <LibraryStateProvider store={store}>
          <GameCard game={BASE_GAME} />
        </LibraryStateProvider>
      );

      fireEvent.click(screen.getByRole('button', { name: 'Game options' }));

      // While loading: count badge is hidden
      expect(screen.getByTestId('pinned-addons-loading')).toBeInTheDocument();
      expect(screen.queryByTestId('pinned-addons-count')).toBeNull();

      const entries: GameAddonCompatibilityIpcEntry[] = [
        {
          record: {
            id: 'bg-win32',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: true,
            autoUpdate: false,
            manifest: {
              manifestVersion: 1,
              id: 'bg-win32',
              name: 'Background Runner (Win32 Hook)',
              version: '1.0.0',
              author: 'loerei',
              description: 'Keep Win32 running',
              category: 'utility',
              engineCompatibility: ['RPGM'],
              strategy: 'shim',
              variants: [],
            },
          },
          compatibility: 'exact',
        },
        {
          record: {
            id: 'patcher',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: true,
            autoUpdate: false,
            manifest: {
              manifestVersion: 1,
              id: 'patcher',
              name: 'Asset Patcher',
              version: '1.0.0',
              author: 'loerei',
              description: 'Patch assets',
              category: 'translation',
              engineCompatibility: ['RPGM'],
              strategy: 'task',
              variants: [
                {
                  downloadUrl: 'https://example.com/patcher.zip',
                  sha256: 'a'.repeat(64),
                  entryPoint: 'run.js',
                },
              ],
              actions: [
                {
                  id: 'apply',
                  label: 'Apply Patch',
                  description: 'Applies patch files',
                  argsTemplate: ['--apply'],
                },
              ],
            },
          },
          compatibility: 'exact',
        },
        {
          record: {
            id: 'incompat-pinned',
            version: '1.0.0',
            installedAt: '2026-01-01T00:00:00.000Z',
            pinned: true,
            autoUpdate: false,
            manifest: {
              manifestVersion: 1,
              id: 'incompat-pinned',
              name: 'Incompatible Tool',
              version: '1.0.0',
              author: 'loerei',
              description: 'Not compatible',
              category: 'utility',
              engineCompatibility: ['Unity'],
              strategy: 'shim',
              variants: [],
            },
          },
          compatibility: 'incompatible',
        },
      ];

      await act(async () => {
        resolveFetch(entries);
        await Promise.resolve();
      });

      expect(screen.getByTestId('pinned-addons-count')).toHaveTextContent('2');
      expect(screen.getByTestId('pinned-addon-item-bg-win32')).toHaveAttribute(
        'title',
        'Background Runner (Win32 Hook)'
      );
      expect(screen.getByTestId('pinned-addon-task-patcher-apply')).toHaveAttribute(
        'title',
        'Asset Patcher: Apply Patch - Applies patch files'
      );
    } finally {
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: originalElectronApi,
      });
    }
  });

  it('never launches game when clicking or double-clicking menu container, div menuitem, separator, or SVG icon inside menu', async () => {
    const entries: GameAddonCompatibilityIpcEntry[] = [
      {
        record: {
          id: 'pinned-ok',
          version: '1.0.0',
          installedAt: '2026-01-01T00:00:00.000Z',
          pinned: true,
          autoUpdate: false,
          manifest: {
            manifestVersion: 1,
            id: 'pinned-ok',
            name: 'BG Hook',
            version: '1.0.0',
            author: 'YumeShelf',
            description: 'Keep running',
            category: 'utility',
            engineCompatibility: ['Unity'],
            strategy: 'launch-args',
          } as AddonManifest,
        },
        compatibility: 'exact',
      },
    ];
    const listAddonsForGame = vi.fn().mockResolvedValue(entries);
    const originalElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: { listAddonsForGame },
    });

    const onLaunch = vi.fn();
    try {
      const store = createUiRuntimeState();
      render(
        <LibraryStateProvider store={store}>
          <GameCard game={BASE_GAME} launchMode="double" onLaunch={onLaunch} />
        </LibraryStateProvider>
      );

      const card = screen.getByRole('article');
      const menuBtn = screen.getByRole('button', { name: 'Game options' });
      fireEvent.click(menuBtn);

      const menu = screen.getByRole('menu', { name: 'Game options' });
      const pinnedItem = await screen.findByTestId('pinned-addon-item-pinned-ok');
      const pinnedSvg = pinnedItem.querySelector('svg') as SVGElement;
      const addonsGroup = document.querySelector('.action-addons-group') as HTMLElement;
      const separator = menu.querySelector('[role="separator"]') as HTMLElement;

      fireEvent.doubleClick(menu);
      fireEvent.doubleClick(addonsGroup);
      fireEvent.doubleClick(separator);
      fireEvent.doubleClick(pinnedSvg);
      expect(onLaunch).not.toHaveBeenCalled();

      // Dismiss menu via Escape and verify double-clicking card itself launches in double mode
      fireEvent.keyDown(document, { key: 'Escape' });
      fireEvent.doubleClick(card);
      expect(onLaunch).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        writable: true,
        value: originalElectronApi,
      });
    }
  });
});
