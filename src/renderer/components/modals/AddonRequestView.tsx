import React, { useEffect, useRef, useState } from 'react';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import type {
  CreateSentAddonRequestIpcInput,
  CreateSentRequestIpcResult,
  SentAddonRequestIpcRecord,
  SentAddonRequestToggleAnswer,
} from '../../../shared/types/ipc';
import type { LocaleStrings } from '../../i18n/locale-strings';

export const MAX_ADDON_REQUEST_DESCRIPTION_LENGTH = 1500;

export const ADDON_REQUEST_TRIAGE_QUESTIONS = [
  {
    id: 'developer',
    issueKey: "You are this tool's developer and will work with us on Github Issue.",
    localeKey: 'addons_request_q_developer',
  },
  {
    id: 'openSource',
    issueKey: "This tool's source code is publicly available.",
    localeKey: 'addons_request_q_open_source',
  },
  {
    id: 'downloadable',
    issueKey:
      'This tool is generally downloadable using well-known APIs (e.g., Github Release) without restriction.',
    localeKey: 'addons_request_q_downloadable',
  },
  {
    id: 'paywalled',
    issueKey: 'This tool is paywalled.',
    localeKey: 'addons_request_q_paywalled',
  },
] as const;

type TriageQuestionId = (typeof ADDON_REQUEST_TRIAGE_QUESTIONS)[number]['id'];
type TriageValue = 'yes' | 'no' | 'unknown';

export function isValidHttpOrHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export interface AddonRequestViewProps {
  readonly mode: 'request' | 'sent-requests';
  readonly defaultTargetEngines?: string;
  readonly sentRequests: readonly SentAddonRequestIpcRecord[];
  readonly strings: LocaleStrings;
  readonly onCreateRequest: (
    input: CreateSentAddonRequestIpcInput
  ) => Promise<CreateSentRequestIpcResult | null>;
  readonly onUpdateIssueUrl: (
    id: string,
    issueUrl: string | null
  ) => Promise<SentAddonRequestIpcRecord | null>;
  readonly onDeleteRequest: (id: string) => Promise<boolean>;
  readonly onOpenExternalUrl?: (url: string) => Promise<unknown> | void;
  readonly onShowToast?: (message: string) => void;
}

function createInitialTriageState(): Record<TriageQuestionId, TriageValue> {
  return {
    developer: 'unknown',
    openSource: 'unknown',
    downloadable: 'unknown',
    paywalled: 'unknown',
  };
}

export function AddonRequestView({
  mode,
  defaultTargetEngines = '',
  sentRequests,
  strings,
  onCreateRequest,
  onUpdateIssueUrl,
  onDeleteRequest,
  onOpenExternalUrl,
  onShowToast,
}: AddonRequestViewProps): React.ReactElement {
  const [toolName, setToolName] = useState('');
  const [toolUrl, setToolUrl] = useState('');
  const [targetEngines, setTargetEngines] = useState(defaultTargetEngines);
  const [description, setDescription] = useState('');
  const [triage, setTriage] = useState<Record<TriageQuestionId, TriageValue>>(
    createInitialTriageState
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [editingRequestId, setEditingRequestId] = useState<string | null>(null);
  const [editingIssueUrl, setEditingIssueUrl] = useState('');
  const [issueUrlError, setIssueUrlError] = useState<string | null>(null);
  const [savingIssueId, setSavingIssueId] = useState<string | null>(null);
  const [deletingRequestId, setDeletingRequestId] = useState<string | null>(null);

  const isComposingRef = useRef(false);
  const actionBtnRefs = useRef(new Map<string, HTMLButtonElement>());
  const emptyFallbackRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTargetEngines((prev) => (prev.trim().length === 0 ? defaultTargetEngines : prev));
  }, [defaultTargetEngines]);

  const isImeComposing = (e: React.KeyboardEvent): boolean =>
    Boolean(e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current);

  const handleOpenExternalSafe = async (url: string) => {
    if (!isValidHttpOrHttpsUrl(url)) return;
    try {
      await onOpenExternalUrl?.(url);
    } catch (err) {
      const safeMsg = sanitizeUserPaths(err instanceof Error ? err.message : String(err));
      const safeStack =
        err instanceof Error && err.stack ? sanitizeUserPaths(err.stack) : undefined;
      console.error('[AddonRequestView] Failed to open external URL:', {
        error: safeMsg,
        stack: safeStack,
      });
      onShowToast?.(safeMsg);
    }
  };

  const handleToggleTriage = (questionId: TriageQuestionId, value: 'yes' | 'no') => {
    setTriage((prev) => ({
      ...prev,
      [questionId]: prev[questionId] === value ? 'unknown' : value,
    }));
  };

  const submitRequest = async () => {
    if (isSubmitting) return;

    const trimmedName = toolName.trim();
    if (!trimmedName) {
      setValidationError(strings.addons_request_error_tool_name);
      return;
    }

    const trimmedUrl = toolUrl.trim();
    if (!isValidHttpOrHttpsUrl(trimmedUrl)) {
      setValidationError(strings.addons_request_error_link);
      return;
    }

    if (description.length > MAX_ADDON_REQUEST_DESCRIPTION_LENGTH) {
      setValidationError(strings.addons_request_error_description_length);
      return;
    }

    setValidationError(null);
    setIsSubmitting(true);
    try {
      const questions: Record<string, SentAddonRequestToggleAnswer> = {};
      for (const q of ADDON_REQUEST_TRIAGE_QUESTIONS) {
        questions[q.issueKey] = triage[q.id];
      }

      const result = await onCreateRequest({
        toolName: trimmedName,
        toolUrl: trimmedUrl,
        targetEngines: targetEngines.trim() || undefined,
        description: description.trim() || undefined,
        questions,
      });

      if (result) {
        setToolName('');
        setToolUrl('');
        setDescription('');
        setTriage(createInitialTriageState());
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submitRequest();
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      if (isImeComposing(e)) {
        e.preventDefault();
        return;
      }
    }
  };

  const handleStartEditIssueUrl = (record: SentAddonRequestIpcRecord) => {
    setEditingRequestId(record.id);
    setEditingIssueUrl(record.issueUrl ?? '');
    setIssueUrlError(null);
  };

  const handleCancelEditIssueUrl = () => {
    setEditingRequestId(null);
    setEditingIssueUrl('');
    setIssueUrlError(null);
  };

  const handleSaveIssueUrl = async (id: string) => {
    if (savingIssueId === id) return;
    const trimmed = editingIssueUrl.trim();
    if (trimmed.length > 0 && !isValidHttpOrHttpsUrl(trimmed)) {
      setIssueUrlError(strings.addons_request_error_link);
      return;
    }
    setIssueUrlError(null);
    setSavingIssueId(id);
    try {
      const updated = await onUpdateIssueUrl(id, trimmed.length > 0 ? trimmed : null);
      if (updated) {
        setEditingRequestId(null);
        setEditingIssueUrl('');
      }
    } finally {
      setSavingIssueId((prev) => (prev === id ? null : prev));
    }
  };

  const handleIssueInputKeyDown = (
    e: React.KeyboardEvent<HTMLInputElement>,
    requestId: string
  ) => {
    if (e.key === 'Enter') {
      if (isImeComposing(e)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      void handleSaveIssueUrl(requestId);
    } else if (e.key === 'Escape') {
      if (isImeComposing(e)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      handleCancelEditIssueUrl();
    }
  };

  const handleDeleteItem = async (index: number, id: string) => {
    if (deletingRequestId === id) return;
    const neighbor = sentRequests[index + 1] ?? sentRequests[index - 1];
    setDeletingRequestId(id);
    let removed = false;
    try {
      removed = await onDeleteRequest(id);
    } finally {
      setDeletingRequestId((prev) => (prev === id ? null : prev));
    }
    if (!removed) return;
    queueMicrotask(() => {
      if (neighbor) {
        actionBtnRefs.current.get(neighbor.id)?.focus();
      } else {
        emptyFallbackRef.current?.focus();
      }
    });
  };

  if (mode === 'sent-requests') {
    return (
      <div className="addons-list" data-testid="addons-sent-requests-view">
        {sentRequests.length === 0 ? (
          <div
            ref={emptyFallbackRef}
            tabIndex={-1}
            className="addons-empty-state"
            data-testid="sent-requests-empty"
          >
            {strings.addons_sent_requests_empty}
          </div>
        ) : (
          sentRequests.map((request, index) => {
            const isEditing = editingRequestId === request.id;
            const isSaving = savingIssueId === request.id;
            const isDeleting = deletingRequestId === request.id;

            return (
              <div key={request.id} className="addons-row" data-testid={`sent-request-row-${request.id}`}>
                <div className="addons-row-meta">
                  <div className="addons-row-header">
                    <span className="addons-row-title">{request.toolName}</span>
                  </div>
                  <div className="addons-row-url">{request.toolUrl}</div>
                  {request.issueUrl && !isEditing && (
                    <div className="addons-row-url">{request.issueUrl}</div>
                  )}
                  {isEditing && (
                    <div className="addons-inline-edit">
                      <input
                        type="url"
                        className="addons-form-input"
                        aria-label={strings.addons_sent_requests_attach_issue}
                        placeholder={strings.addons_sent_requests_issue_placeholder}
                        value={editingIssueUrl}
                        onChange={(e) => {
                          setEditingIssueUrl(e.target.value);
                          setIssueUrlError(null);
                        }}
                        onCompositionStart={() => {
                          isComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          isComposingRef.current = false;
                        }}
                        onKeyDown={(e) => handleIssueInputKeyDown(e, request.id)}
                      />
                      <button
                        type="button"
                        className="addons-btn is-primary"
                        aria-disabled={isSaving}
                        onClick={() => void handleSaveIssueUrl(request.id)}
                      >
                        {isSaving
                          ? strings.addons_sent_requests_saving
                          : strings.addons_sent_requests_save}
                      </button>
                      <button
                        type="button"
                        className="addons-btn"
                        onClick={handleCancelEditIssueUrl}
                      >
                        {strings.addons_sent_requests_cancel}
                      </button>
                    </div>
                  )}
                  {isEditing && issueUrlError && (
                    <p className="addons-form-error" role="alert">
                      {issueUrlError}
                    </p>
                  )}
                </div>
                <div className="addons-row-actions">
                  <button
                    type="button"
                    className="addons-btn"
                    onClick={() => void handleOpenExternalSafe(request.searchIssueUrl)}
                  >
                    {strings.addons_sent_requests_find_github}
                  </button>
                  {request.issueUrl && (
                    <button
                      type="button"
                      className="addons-btn"
                      onClick={() => void handleOpenExternalSafe(request.issueUrl!)}
                    >
                      {strings.addons_sent_requests_open_issue}
                    </button>
                  )}
                  {!isEditing && (
                    <button
                      type="button"
                      className="addons-btn"
                      onClick={() => handleStartEditIssueUrl(request)}
                    >
                      {request.issueUrl
                        ? strings.addons_sent_requests_edit_issue
                        : strings.addons_sent_requests_attach_issue}
                    </button>
                  )}
                  <button
                    ref={(el) => {
                      if (el) {
                        actionBtnRefs.current.set(request.id, el);
                      } else {
                        actionBtnRefs.current.delete(request.id);
                      }
                    }}
                    type="button"
                    className="addons-btn is-danger"
                    aria-disabled={isDeleting}
                    onClick={() => void handleDeleteItem(index, request.id)}
                  >
                    {isDeleting
                      ? strings.addons_sent_requests_deleting
                      : strings.addons_sent_requests_delete}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    );
  }

  const isDescriptionOverLimit = description.length > MAX_ADDON_REQUEST_DESCRIPTION_LENGTH;
  const counterText = strings.addons_request_description_counter
    .replace('{count}', String(description.length))
    .replace('{max}', String(MAX_ADDON_REQUEST_DESCRIPTION_LENGTH));

  return (
    <form
      className="addons-request-form"
      data-testid="addons-request-form"
      onSubmit={handleFormSubmit}
      noValidate
    >
      <div className="addons-form-field">
        <label htmlFor="addon-request-tool-name" className="addons-form-label">
          {strings.addons_request_tool_name_label}
        </label>
        <input
          id="addon-request-tool-name"
          type="text"
          className="addons-form-input"
          placeholder={strings.addons_request_tool_name_placeholder}
          value={toolName}
          onChange={(e) => {
            setToolName(e.target.value);
            if (validationError) setValidationError(null);
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleInputKeyDown}
          required
        />
      </div>

      <div className="addons-form-field">
        <label htmlFor="addon-request-link" className="addons-form-label">
          {strings.addons_request_link_label}
        </label>
        <input
          id="addon-request-link"
          type="url"
          className="addons-form-input"
          placeholder={strings.addons_request_link_placeholder}
          value={toolUrl}
          onChange={(e) => {
            setToolUrl(e.target.value);
            if (validationError) setValidationError(null);
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleInputKeyDown}
          required
        />
      </div>

      <div className="addons-form-field">
        <label htmlFor="addon-request-engines" className="addons-form-label">
          {strings.addons_request_engines_label}
        </label>
        <input
          id="addon-request-engines"
          type="text"
          className="addons-form-input"
          placeholder={strings.addons_request_engines_placeholder}
          value={targetEngines}
          onChange={(e) => setTargetEngines(e.target.value)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleInputKeyDown}
        />
      </div>

      <div className="addons-form-field">
        <div className="addons-form-label-row">
          <label htmlFor="addon-request-description" className="addons-form-label">
            {strings.addons_request_description_label}
          </label>
          <span className={`addons-form-counter ${isDescriptionOverLimit ? 'is-over' : ''}`}>
            {counterText}
          </span>
        </div>
        <textarea
          id="addon-request-description"
          className="addons-form-textarea"
          placeholder={strings.addons_request_description_placeholder}
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
            if (validationError) setValidationError(null);
          }}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          onKeyDown={handleInputKeyDown}
        />
      </div>

      <div className="addons-triage-section">
        <p className="addons-triage-helper">{strings.addons_request_triage_helper}</p>
        {ADDON_REQUEST_TRIAGE_QUESTIONS.map((q) => {
          const questionText = String(strings[q.localeKey] ?? q.issueKey);
          const current = triage[q.id];
          return (
            <div key={q.id} className="addons-triage-row" data-testid={`triage-row-${q.id}`}>
              <span className="addons-triage-question">{questionText}</span>
              <div className="addons-triage-toggle-group" role="group" aria-label={questionText}>
                <button
                  type="button"
                  className="addons-triage-toggle-btn"
                  aria-pressed={current === 'yes'}
                  onClick={() => handleToggleTriage(q.id, 'yes')}
                >
                  {strings.addons_request_yes}
                </button>
                <button
                  type="button"
                  className="addons-triage-toggle-btn"
                  aria-pressed={current === 'no'}
                  onClick={() => handleToggleTriage(q.id, 'no')}
                >
                  {strings.addons_request_no}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {validationError && (
        <p className="addons-form-error" role="alert" data-testid="addons-request-validation-error">
          {validationError}
        </p>
      )}

      <div>
        <button
          type="submit"
          className="addons-btn is-primary"
          aria-disabled={isSubmitting}
          onClick={(e) => {
            if (isSubmitting) {
              e.preventDefault();
            }
          }}
        >
          {isSubmitting ? strings.addons_request_submitting : strings.addons_request_submit}
        </button>
      </div>
    </form>
  );
}
