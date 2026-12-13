# 03 - Floating Task Drawer & Play-Button Conflict Guard

## Epic
PRD: Add-on Task Runner, Floating Drawer & Credential Vault (Epic 04.3)

## Status
planned

## Blocked by
- `01` - Task Manifest Extension, Parameter/Stream Parser & FIFO Task Queue

## What to Build
> **Scope Guard:** Implement only what is explicitly specified; preserve initial intended UXUI and all unmentioned existing behaviors. Do NOT alter, restyle, or remove anything unasked.

- [x] 1. **Task Runner IPC Channels & Preload Bridge**:
  - **Files:** **[MODIFY]** [addons.controller.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.ts), **[MODIFY]** [addons.controller.test.ts](file:///d:/Projects/YumeShelf/src/main/ipc/controllers/addons.controller.test.ts), **[MODIFY]** [preload.ts](file:///d:/Projects/YumeShelf/src/preload.ts), **[MODIFY]** [ipc.d.ts](file:///d:/Projects/YumeShelf/src/shared/types/ipc.d.ts)
  - Register validated IPC handlers in `AddonsIpcController` with `assertAllowedSenderFrame`:
    - `addons:task-run`: validates `{ gameKey, addonId, actionId, inputs? }` (strict plain object, safe keys, bounded scalar inputs) and delegates to `addonHostService.enqueueAddonTask(...)` (which enforces `action.inputSchema` allowlist validation via `validateTaskActionInputs`).
    - `addons:task-cancel`: validates `{ taskId }` and delegates to `addonHostService.cancelAddonTask(taskId)`.
    - `addons:task-list`: returns current `AddonTaskListSnapshot` (`{ active, queued, recent }` from `@yumeshelf/addons`) for renderer hydration on mount.
  - Extend `AddonsIpcController.logAndRethrow`'s `meta` parameter to accept optional `taskId?: unknown` and include `errorCode: isAddonError(err) ? err.code : undefined` in the structured `console.error` payload so `addons:task-cancel` and `addons:task-run` failures are immediately correlatable by task ID and `AddonErrorCode` in main-process logs.
  - Subscribe once to `addonHostService.onTaskEvent(...)` and enumerate windows through the existing injectable `RegisterIpcOptions.browserWindow` seam (`(this.options.browserWindow ?? electronBrowserWindow).getAllWindows()`) when broadcasting sanitized `AddonTaskEvent` payloads (`addons:task-event`) to live `BrowserWindow` instances (checking `!win.isDestroyed() && !win.webContents.isDestroyed()`), so tests do not depend on live Electron `BrowserWindow` globals.
  - Add unit tests in `src/main/ipc/controllers/addons.controller.test.ts` (injecting `browserWindow: { fromWebContents, getAllWindows }` into `createHarness`) covering:
    - `addons:task-run` payload validation (rejecting non-plain objects, unsafe keys, and disallowed sender frames; delegating valid payloads to `addonHostService.enqueueAddonTask`),
    - `addons:task-cancel` and `addons:task-list` delegation and return shape (`AddonTaskListSnapshot`),
    - `addons:task-event` single-subscription broadcasting to live `BrowserWindow` instances while skipping windows where `win.isDestroyed()` or `win.webContents.isDestroyed()` is `true`.
  - Expose `runAddonTask`, `cancelAddonTask`, `listAddonTasks` (returning `Promise<AddonTaskListSnapshot>`), and `onAddonTaskEvent` (receiving `AddonTaskEvent`, returning an unsubscribe function) in `src/preload.ts` and `src/shared/types/ipc.d.ts`.

- [x] 2. **Renderer `useAddonTasks` Hook & `FloatingTaskDrawer` Overlay**:
  - **Files:** **[NEW]** [useAddonTasks.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useAddonTasks.ts), **[NEW]** [useAddonTasks.test.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useAddonTasks.test.ts), **[NEW]** [FloatingTaskDrawer.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/FloatingTaskDrawer.tsx), **[NEW]** [FloatingTaskDrawer.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/FloatingTaskDrawer.test.tsx), **[MODIFY]** [App.tsx](file:///d:/Projects/YumeShelf/src/renderer/App.tsx), **[MODIFY]** [addons.css](file:///d:/Projects/YumeShelf/src/styles/addons.css)
  - Implement `src/renderer/hooks/useAddonTasks.ts` using a single-subscription external store (`useSyncExternalStore`) keyed per `electronAPI` reference via a `WeakMap` (avoiding duplicate `listAddonTasks()` hydration calls and duplicate `onAddonTaskEvent` listeners):
    - The shared external store hydrates from `listAddonTasks()` (`AddonTaskListSnapshot`), subscribes once to `onAddonTaskEvent` (`AddonTaskEvent` / `AddonTaskRecord`) when its first subscriber mounts, deduplicates out-of-order events by monotonic `seq`, trims `recent` to at most 20 entries when appending terminal `AddonTaskEvent` records (matching `maxRecentHistory = 20` so long-running sessions remain strictly bounded in renderer memory), tracks a monotonic subscription generation counter so an in-flight `listAddonTasks()` promise resolving after the last subscriber unmounts is discarded instead of repopulating the reset snapshot, and unsubscribes + resets its cached snapshot when its last subscriber unmounts (preventing stale state or lingering listeners across tests).
    - Export `useAddonTasks(electronAPI)` (mounted inside `FloatingTaskDrawer` for full task list/progress rendering, exposing `active`, `queued`, `recent`, `cancelTask(taskId)`, and `dismissFinished()`) and a structural selector hook `useBlockingAddonGameKeys(electronAPI)` (consumed by `AppShell` / `useLibraryActions`) backed by the same store that compares previous vs. next blocking `gameKey`s (active/queued tasks with `mutatesGameFiles !== false`, by size + element membership) and **retains the previous `ReadonlySet<string>` reference** whenever membership is unchanged (i.e. on all `running` progress-only ticks).
    - Include tests in `useAddonTasks.test.ts` verifying that: (a) an `onAddonTaskEvent` emission with a higher `seq` arriving before `listAddonTasks()` resolves is not overwritten by stale snapshot state, (b) consecutive `running` progress events for the same active task preserve `blockingGameKeys` reference identity (`Object.is(prev, next) === true`) and trigger 0 re-renders in a `useBlockingAddonGameKeys` consumer, and (c) the `onAddonTaskEvent` unsubscribe callback is invoked when the last subscriber unmounts.
  - `FloatingTaskDrawer` renders as a non-blocking bottom-right collapsible drawer in `App.tsx` (mounting `useAddonTasks` internally so 100 ms `addons:task-event` emissions only re-render the small `FloatingTaskDrawer` subtree, never `AppShell`, `Header`, `LibraryGrid`, or `GameCard`; hidden when zero active, queued, or undismissed recent tasks exist; never steals keyboard focus from library browsing):
    - Accept `fallbackFocusRef?: React.RefObject<HTMLElement | null>` in `FloatingTaskDrawerProps` (passed `fallbackFocusRef={gridContainerRef}` from `App.tsx`, mirroring `AddonsManagerModal` and `DeleteGameModal`).
    - Displays active task name, target game name, progress bar (`0-100%` or indeterminate when `percent === null`), current step label, and Cancel button. Replace native HTML `disabled` on Cancel/Dismiss buttons with a pending guard + `aria-disabled` (matching `AddonDetailView.tsx`) so activating Cancel via keyboard never blurs `document.activeElement` to `document.body`; always reset pending state in `finally` while surfacing a sanitized error toast/inline error if `cancelTask(taskId)` rejects.
    - Lists queued tasks (keyed by `task.taskId`) with individual Cancel buttons and recently completed/failed/cancelled tasks (surfacing `task.errorMessage` on failed tasks) with a Dismiss action.
    - Implement deterministic ref-based focus handoff when a focused queued task is cancelled or when dismissing recent tasks unmounts `FloatingTaskDrawer` (zero `setTimeout` DOM queries), importing `sanitizeUserPaths` from `../../shared/path-sanitizer` and mirroring `Modal.tsx` `tabindex="-1"` guard on non-focusable fallback targets:
      ```tsx
      import { sanitizeUserPaths } from '../../shared/path-sanitizer';

      const cancelBtnRefs = useRef(new Map<string, HTMLButtonElement>());
      const drawerToggleRef = useRef<HTMLButtonElement | null>(null);
      const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());

      const handleCancelQueued = async (index: number, taskId: string) => {
        if (cancellingIds.has(taskId)) return;
        const neighbor = queued[index + 1] ?? queued[index - 1];
        setCancellingIds((prev) => new Set(prev).add(taskId));
        try {
          await cancelTask(taskId);
          queueMicrotask(() => {
            if (neighbor) {
              cancelBtnRefs.current.get(neighbor.taskId)?.focus();
            } else {
              drawerToggleRef.current?.focus();
            }
          });
        } catch (err) {
          showToast?.(sanitizeUserPaths(err instanceof Error ? err.message : String(err)));
        } finally {
          setCancellingIds((prev) => {
            const next = new Set(prev);
            next.delete(taskId);
            return next;
          });
        }
      };

      const handleDismissFinished = () => {
        const willHideDrawer = !active && queued.length === 0;
        dismissFinished();
        if (willHideDrawer) {
          queueMicrotask(() => {
            const fallback = fallbackFocusRef?.current;
            if (fallback && fallback.isConnected) {
              if (!fallback.hasAttribute('tabindex') && fallback.tabIndex < 0) {
                fallback.setAttribute('tabindex', '-1');
              }
              fallback.focus();
            }
          });
        }
      };
      ```
  - Use fluid tokenized CSS (`rem`, `%`, `clamp()`, flex layout) inside `src/styles/addons.css` matching verified tokens from `src/styles/theme.css` (`--zIndex-notification: 1800` below `--zIndex-modal: 2000`, `min-width: 0` truncation, and `max-height` + `scrollbar-gutter: stable` scroll containment):
    ```css
    .addons-task-drawer {
      position: fixed;
      right: 1rem;
      bottom: 1rem;
      width: clamp(18rem, 28vw, 24rem);
      max-height: min(60vh, 28rem);
      z-index: var(--zIndex-notification, 1800);
      isolation: isolate;
      display: flex;
      flex-direction: column;
      background: var(--card-bg);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      box-shadow: var(--menu-shadow);
      overflow: hidden;
    }

    .addons-task-drawer-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      scrollbar-gutter: stable;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      padding: 0.75rem;
    }

    .addons-task-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      min-width: 0;
    }

    .addons-task-meta {
      flex: 1 1 0%;
      min-width: 0;
    }

    .addons-task-title,
    .addons-task-step {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .addons-task-actions {
      flex-shrink: 0;
    }
    ```
  - Add synchronized Vitest assertions in `src/renderer/components/FloatingTaskDrawer.test.tsx` covering in-flight `aria-disabled` focus retention and error surfacing, queued row cancellation focus handoff to neighbor/drawer toggle, and drawer-unmount focus handoff to `fallbackFocusRef.current`.

- [ ] 3. **Play-Button Conflict Guard & 5-Locale Parity**:
  - **Files:** **[MODIFY]** [useLibraryActions.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.ts), **[MODIFY]** [useLibraryActions.test.ts](file:///d:/Projects/YumeShelf/src/renderer/hooks/useLibraryActions.test.ts), **[MODIFY]** [GameCard.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.tsx), **[MODIFY]** [GameCard.test.tsx](file:///d:/Projects/YumeShelf/src/renderer/components/GameCard.test.tsx), **[MODIFY]** [en.json](file:///d:/Projects/YumeShelf/src/locales/builtins/en.json), **[MODIFY]** [ja.json](file:///d:/Projects/YumeShelf/src/locales/builtins/ja.json), **[MODIFY]** [zh.json](file:///d:/Projects/YumeShelf/src/locales/builtins/zh.json), **[MODIFY]** [vi.json](file:///d:/Projects/YumeShelf/language-packs/packs/vi.json), **[MODIFY]** [en.sample.json](file:///d:/Projects/YumeShelf/language-packs/templates/en.sample.json)
  - Pass `isTaskBlocking` (derived from `blockingGameKeys.has(gameKey)`) to `GameCard` and `handleLaunch`:
    - When `isTaskBlocking` is true, `GameCard` displays a subtle task-in-progress indicator and clicking Play shows a clear conflict notification / tooltip (`addons_task_play_conflict`) instead of launching the game.
    - If a race still reaches main-process `launchTrackedGame`, catch `GAME_LAUNCH_TASK_CONFLICT` in `handleLaunch` and surface the localized conflict message cleanly.
  - Add all new task drawer and conflict-guard i18n keys with full 5-locale parity (`en`, `ja`, `zh`, `vi`, `en.sample.json`).

## Acceptance Criteria
- [x] `AddonsIpcController` validates `addons:task-run`, `addons:task-cancel`, and `addons:task-list` payloads, enforces `assertAllowedSenderFrame`, and broadcasts `addons:task-event` exclusively to non-destroyed `BrowserWindow` instances via the injected `browserWindow` seam.
- [x] `FloatingTaskDrawer` hydrates existing tasks on mount via the shared `useSyncExternalStore` store, renders live progress and queue updates without blocking library interaction or re-rendering `AppShell` / `LibraryGrid` on progress ticks (`useBlockingAddonGameKeys` preserves `ReadonlySet<string>` reference identity across `running` progress events and unsubscribes cleanly when the last subscriber unmounts), and cancels both queued and active tasks via IPC.
- [x] *Given* keyboard focus is on an active task's Cancel button, *when* Cancel is clicked and `cancelTask` is pending, *then* the button sets `aria-disabled="true"` (without native `disabled`), retains `document.activeElement`, blocks duplicate clicks, and resets `aria-disabled="false"` in `finally` (surfacing a sanitized error notification if `cancelTask` rejects).
- [x] *Given* keyboard focus is on the Cancel button of queued task `k` (keyed by `task.taskId`), *when* task `k` is cancelled and removed, *then* focus transfers synchronously via `queueMicrotask` to queued task `k+1` (or `k-1`, or the drawer header toggle) with zero drop to `document.body`.
- [x] *Given* `FloatingTaskDrawer` has only finished tasks and keyboard focus is on Dismiss, *when* Dismiss is clicked and the drawer hides, *then* focus transfers to `fallbackFocusRef.current` (setting `tabindex="-1"` if non-focusable) instead of `document.body`.
- [x] *Given* `FloatingTaskDrawer` is open alongside `AddonsManagerModal` or `AddonTaskInputModal` with a 256-character `step` label and 20 queued tasks, *when* rendered in the desktop window, *then* the drawer uses `z-index: var(--zIndex-notification, 1800)` (staying below `--zIndex-modal: 2000`), truncates long task/step text with `min-width: 0` + `text-overflow: ellipsis` while keeping `.addons-task-actions` (`flex-shrink: 0`) visible, and scrolls internally within `max-height` with `scrollbar-gutter: stable`.
- [ ] Attempting to launch a game with an active or queued mutating task is blocked in both the renderer (`GameCard` / `useLibraryActions`) and main process (`GAME_LAUNCH_TASK_CONFLICT`) with a localized message.
- [ ] All 5 locale files (`en.json`, `ja.json`, `zh.json`, `vi.json`, `en.sample.json`) contain matching keys for the task drawer and conflict guard.
- [ ] Execute automated verification command: `pnpm run typecheck && pnpm exec vitest run src/main/ipc/controllers/addons.controller.test.ts src/renderer/hooks/useAddonTasks.test.ts src/renderer/components/FloatingTaskDrawer.test.tsx src/renderer/hooks/useLibraryActions.test.ts src/renderer/components/GameCard.test.tsx src/renderer/i18n/locale-strings.test.ts && pnpm run build:vite && pnpm run build:main && pnpm run build:preload`.

## Verification Command
```bash
pnpm run typecheck && pnpm exec vitest run src/main/ipc/controllers/addons.controller.test.ts src/renderer/hooks/useAddonTasks.test.ts src/renderer/components/FloatingTaskDrawer.test.tsx src/renderer/hooks/useLibraryActions.test.ts src/renderer/components/GameCard.test.tsx src/renderer/i18n/locale-strings.test.ts && pnpm run build:vite && pnpm run build:main && pnpm run build:preload
```
