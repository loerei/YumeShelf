import React, { useEffect, useState } from 'react';
import { useLocaleStrings } from '../i18n/locale-strings';

export type UpdateInstallPhase = 'install-preparing' | 'install-handoff' | 'restarting';

export interface UpdateInstallOverlayProps {
  readonly phase?: UpdateInstallPhase;
  readonly statusText?: string;
}

export function waitForNextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

export function useUpdateInstallPhaseSequence(active: boolean): UpdateInstallPhase {
  const [phase, setPhase] = useState<UpdateInstallPhase>('install-preparing');

  useEffect(() => {
    if (!active) {
      setPhase('install-preparing');
      return;
    }

    setPhase('install-preparing');
    const handoffTimer = setTimeout(() => setPhase('install-handoff'), 520);
    const restartingTimer = setTimeout(() => setPhase('restarting'), 1080);

    return () => {
      clearTimeout(handoffTimer);
      clearTimeout(restartingTimer);
    };
  }, [active]);

  return phase;
}

export function UpdateInstallOverlay({
  phase = 'install-preparing',
  statusText,
}: UpdateInstallOverlayProps): React.ReactElement {
  const strings = useLocaleStrings();

  const phaseMessage =
    statusText ||
    (phase === 'restarting'
      ? strings.boot_update_restarting || 'Restarting YumeShelf'
      : phase === 'install-handoff'
        ? strings.boot_update_installing || 'Installing update'
        : strings.boot_update_preparing_install || 'Preparing installation');

  const title = strings.boot_update_title || 'Installing YumeShelf update';

  return (
    <div className="loading-overlay" data-mode="update" role="status" aria-live="polite">
      <div className="loading-panel">
        <div className="loading-copy">
          <h2 className="loading-title" id="boot-title">
            {title}
          </h2>
          <p className="loading-status" id="boot-status">
            {phaseMessage}
          </p>
          <div className="loading-progress" id="boot-progress">
            <div className="loading-progress-track">
              <div className="loading-progress-bar" id="boot-progress-bar" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
