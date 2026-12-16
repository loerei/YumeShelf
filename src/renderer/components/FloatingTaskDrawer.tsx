import React, { useRef, useState } from 'react';
import { sanitizeUserPaths } from '../../shared/path-sanitizer';
import { useLocaleStrings } from '../i18n/locale-strings';
import {
  useAddonTasks,
  type AddonTasksElectronAPI,
} from '../hooks/useAddonTasks';

export interface FloatingTaskDrawerProps {
  readonly electronAPI?: AddonTasksElectronAPI;
  readonly fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  readonly showToast?: (message: string) => void;
}

export function FloatingTaskDrawer({
  electronAPI,
  fallbackFocusRef,
  showToast,
}: FloatingTaskDrawerProps): React.ReactElement | null {
  const { active, queued, recent, cancelTask, dismissFinished } = useAddonTasks(electronAPI);
  const strings = useLocaleStrings();

  const [collapsed, setCollapsed] = useState(false);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineError, setInlineError] = useState<string | null>(null);

  const cancelBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const drawerToggleRef = useRef<HTMLButtonElement | null>(null);

  const totalCount = (active ? 1 : 0) + queued.length + recent.length;
  if (totalCount === 0) {
    return null;
  }

  const labelTitle =
    typeof strings.addons_task_drawer_title === 'string'
      ? strings.addons_task_drawer_title
      : 'Add-on Tasks';
  const labelDrawerAria =
    typeof strings.addons_task_drawer_aria === 'string'
      ? strings.addons_task_drawer_aria
      : 'Add-on tasks drawer';
  const labelCollapse =
    typeof strings.addons_task_drawer_collapse === 'string'
      ? strings.addons_task_drawer_collapse
      : 'Collapse tasks';
  const labelExpand =
    typeof strings.addons_task_drawer_expand === 'string'
      ? strings.addons_task_drawer_expand
      : 'Expand tasks';
  const labelActiveHeading =
    typeof strings.addons_task_active_heading === 'string'
      ? strings.addons_task_active_heading
      : 'Running';
  const labelQueuedTemplate =
    typeof strings.addons_task_queued_heading === 'string'
      ? strings.addons_task_queued_heading
      : 'Queued ({count})';
  const labelRecentHeading =
    typeof strings.addons_task_recent_heading === 'string'
      ? strings.addons_task_recent_heading
      : 'Recent';
  const labelCancel =
    typeof strings.addons_task_cancel === 'string' ? strings.addons_task_cancel : 'Cancel';
  const labelCancelling =
    typeof strings.addons_task_cancelling === 'string'
      ? strings.addons_task_cancelling
      : 'Cancelling...';
  const labelDismiss =
    typeof strings.addons_task_dismiss === 'string' ? strings.addons_task_dismiss : 'Dismiss';
  const labelCompleted =
    typeof strings.addons_task_status_completed === 'string'
      ? strings.addons_task_status_completed
      : 'Completed';
  const labelFailed =
    typeof strings.addons_task_status_failed === 'string'
      ? strings.addons_task_status_failed
      : 'Failed';
  const labelCancelled =
    typeof strings.addons_task_status_cancelled === 'string'
      ? strings.addons_task_status_cancelled
      : 'Cancelled';

  const handleCancelActive = async (taskId: string) => {
    if (cancellingIds.has(taskId)) return;
    setInlineError(null);
    setCancellingIds((prev) => new Set(prev).add(taskId));
    try {
      await cancelTask(taskId);
    } catch (err: unknown) {
      const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
      setInlineError(safeMsg);
      showToast?.(safeMsg);
    } finally {
      setCancellingIds((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const handleCancelQueued = async (index: number, taskId: string) => {
    if (cancellingIds.has(taskId)) return;
    const neighbor = queued[index + 1] ?? queued[index - 1];
    setInlineError(null);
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
    } catch (err: unknown) {
      const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
      setInlineError(safeMsg);
      showToast?.(safeMsg);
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
    setInlineError(null);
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

  const activePercent =
    active && typeof active.percent === 'number' && Number.isFinite(active.percent)
      ? Math.max(0, Math.min(100, Math.round(active.percent)))
      : null;

  const isActiveCancelling = Boolean(
    active && (cancellingIds.has(active.taskId) || active.cancelling === true)
  );

  return (
    <aside
      className={`addons-task-drawer${collapsed ? ' is-collapsed' : ''}`}
      role="region"
      aria-label={labelDrawerAria}
      data-testid="floating-task-drawer"
    >
      <div className="addons-task-drawer-header">
        <button
          ref={drawerToggleRef}
          type="button"
          className="addons-task-drawer-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? labelExpand : labelCollapse}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <span className="addons-task-drawer-title">
            {labelTitle} ({totalCount})
          </span>
          <span className="addons-task-drawer-chevron" aria-hidden="true">
            {collapsed ? '▲' : '▼'}
          </span>
        </button>
      </div>

      {!collapsed && (
        <div className="addons-task-drawer-body">
          {inlineError && (
            <div className="addons-task-inline-error" role="alert">
              {inlineError}
            </div>
          )}

          {active && (
            <div className="addons-task-section" data-testid="task-drawer-active">
              <div className="addons-task-section-heading">{labelActiveHeading}</div>
              <div className="addons-task-card is-active">
                <div className="addons-task-row">
                  <div className="addons-task-meta">
                    <div className="addons-task-title" title={`${active.actionLabel} — ${active.addonName}`}>
                      {active.actionLabel} · {active.addonName}
                    </div>
                    <div className="addons-task-step" title={active.gameName ?? active.gameKey}>
                      {active.gameName ?? active.gameKey}
                    </div>
                  </div>
                  {active.cancellable !== false && (
                    <div className="addons-task-actions">
                      <button
                        type="button"
                        className="addons-task-btn"
                        aria-disabled={isActiveCancelling ? 'true' : 'false'}
                        data-testid={`cancel-active-${active.taskId}`}
                        onClick={() => {
                          void handleCancelActive(active.taskId);
                        }}
                      >
                        {isActiveCancelling ? labelCancelling : labelCancel}
                      </button>
                    </div>
                  )}
                </div>

                <div
                  className="addons-task-progress-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={activePercent !== null ? activePercent : undefined}
                >
                  <div
                    className={`addons-task-progress-fill${activePercent === null ? ' is-indeterminate' : ''}`}
                    style={activePercent !== null ? { width: `${activePercent}%` } : undefined}
                  />
                </div>

                <div className="addons-task-row addons-task-progress-meta">
                  <span className="addons-task-step" title={active.step ?? undefined}>
                    {active.step ?? ''}
                  </span>
                  {activePercent !== null && (
                    <span className="addons-task-percent">{activePercent}%</span>
                  )}
                </div>
              </div>
            </div>
          )}

          {queued.length > 0 && (
            <div className="addons-task-section" data-testid="task-drawer-queued">
              <div className="addons-task-section-heading">
                {labelQueuedTemplate.replace('{count}', String(queued.length))}
              </div>
              <div className="addons-task-list">
                {queued.map((task, index) => {
                  const isCancelling = cancellingIds.has(task.taskId);
                  return (
                    <div key={task.taskId} className="addons-task-row addons-task-item">
                      <div className="addons-task-meta">
                        <div className="addons-task-title" title={`${task.actionLabel} · ${task.addonName}`}>
                          {task.actionLabel} · {task.addonName}
                        </div>
                        <div className="addons-task-step" title={task.gameName ?? task.gameKey}>
                          {task.gameName ?? task.gameKey}
                        </div>
                      </div>
                      <div className="addons-task-actions">
                        <button
                          ref={(el) => {
                            if (el) {
                              cancelBtnRefs.current.set(task.taskId, el);
                            } else {
                              cancelBtnRefs.current.delete(task.taskId);
                            }
                          }}
                          type="button"
                          className="addons-task-btn"
                          aria-disabled={isCancelling ? 'true' : 'false'}
                          data-testid={`cancel-queued-${task.taskId}`}
                          onClick={() => {
                            void handleCancelQueued(index, task.taskId);
                          }}
                        >
                          {isCancelling ? labelCancelling : labelCancel}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {recent.length > 0 && (
            <div className="addons-task-section" data-testid="task-drawer-recent">
              <div className="addons-task-section-header">
                <span className="addons-task-section-heading">{labelRecentHeading}</span>
                <button
                  type="button"
                  className="addons-task-btn addons-task-dismiss-btn"
                  aria-disabled="false"
                  data-testid="task-drawer-dismiss"
                  onClick={handleDismissFinished}
                >
                  {labelDismiss}
                </button>
              </div>
              <div className="addons-task-list">
                {recent.map((task) => {
                  const statusLabel =
                    task.status === 'completed'
                      ? labelCompleted
                      : task.status === 'failed'
                        ? labelFailed
                        : labelCancelled;
                  return (
                    <div
                      key={task.taskId}
                      className={`addons-task-row addons-task-item is-${task.status}`}
                    >
                      <div className="addons-task-meta">
                        <div className="addons-task-title" title={`${task.actionLabel} · ${task.addonName}`}>
                          {task.actionLabel} · {task.addonName}
                        </div>
                        <div className="addons-task-step" title={task.gameName ?? task.gameKey}>
                          {task.gameName ?? task.gameKey} · {statusLabel}
                        </div>
                        {task.status === 'failed' && task.errorMessage && (
                          <div
                            className="addons-task-error-msg"
                            title={task.errorMessage}
                          >
                            {task.errorMessage}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
