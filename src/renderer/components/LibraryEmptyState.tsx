import React from 'react';
import type { ElectronAPI } from '../../shared/types/ipc';
import { useLocaleStrings } from '../i18n/locale-strings';

export interface LibraryEmptyStateProps {
  electronAPI?: ElectronAPI;
  onRefreshLibrary?: () => Promise<void> | void;
  onSetupSuccess?: () => void;
  onOpenFolder?: () => void;
}

export function LibraryEmptyState({
  electronAPI,
  onOpenFolder,
}: LibraryEmptyStateProps): React.ReactElement {
  const strings = useLocaleStrings();

  const handleOpenFolder = () => {
    if (onOpenFolder) {
      onOpenFolder();
      return;
    }
    const api = electronAPI ?? (typeof window !== 'undefined' ? window.electronAPI : undefined);
    api?.openFolder?.();
  };

  return (
    <div className="empty-zaako" role="status" aria-live="polite">
      <p>{strings.zaako}</p>
      <button type="button" className="zaako-btn" id="zaako-open-btn" onClick={handleOpenFolder}>
        {strings.open_btn}
      </button>
    </div>
  );
}

export interface FilteredEmptyStateProps {
  onClearFilter: () => void;
  categoryName?: string;
}

export const FilteredEmptyState: React.FC<FilteredEmptyStateProps> = ({
  onClearFilter,
  categoryName,
}) => {
  const strings = useLocaleStrings();
  const localizedMatchedDesc =
    categoryName && typeof strings.category_empty_desc_matched === 'string'
      ? strings.category_empty_desc_matched.replace('{name}', categoryName)
      : undefined;

  return (
    <div className="empty-zaako filtered-empty-state" role="status" aria-live="polite">
      <p>{strings.category_empty_title}</p>
      {localizedMatchedDesc && <p className="filtered-empty-desc">{localizedMatchedDesc}</p>}
      <button
        type="button"
        className="zaako-btn"
        id="zaako-clear-filter-btn"
        onClick={onClearFilter}
      >
        {strings.category_clear_filter}
      </button>
    </div>
  );
};
