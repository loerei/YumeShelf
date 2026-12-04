import React, { useEffect, useRef, useState } from 'react';
import type { SaveFieldDto, SaveUpdatesPayload } from '@yumeshelf/engine';
import { Modal } from '../../components/modals/Modal';
import type { LocaleStrings } from '../../i18n/locale-strings';
import { sanitizeUserPaths } from '../../../shared/path-sanitizer';
import {
  YUMESHELF_SAVE_PATCHER_SKILL,
  parseAndResolveSavePatchPayload,
  type SavePatchError,
  type SavePatchUpdate,
} from '../domain/save-patch-dsl';

export interface SaveEditorAiDialogProps {
  isOpen: boolean;
  onClose: () => void;
  fallbackFocusRef?: React.RefObject<HTMLElement | null>;
  buildExportJson: () => string | null;
  pristineFieldsById: ReadonlyMap<string, SaveFieldDto>;
  modifiedFields: Readonly<SaveUpdatesPayload>;
  onApplyUpdates: (updates: SavePatchUpdate[]) => void;
  strings: LocaleStrings;
}

export const SaveEditorAiDialog: React.FC<SaveEditorAiDialogProps> = ({
  isOpen,
  onClose,
  fallbackFocusRef,
  buildExportJson,
  pristineFieldsById,
  modifiedFields,
  onApplyUpdates,
  strings,
}) => {
  const [payloadText, setPayloadText] = useState('');
  const [errors, setErrors] = useState<SavePatchError[]>([]);
  const [copiedTarget, setCopiedTarget] = useState<'json' | 'skill' | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setCopiedTarget(null);
      return;
    }
    setErrors([]);
    const timer = setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const markCopied = (target: 'json' | 'skill') => {
    setCopiedTarget(target);
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedTarget(null);
    }, 1500);
  };

  const handleCopyJson = async () => {
    const content = buildExportJson();
    if (!content || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(content);
      markCopied('json');
    } catch (err) {
      console.warn(
        '[SaveEditorAiDialog] Failed to copy JSON:',
        sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
      );
    }
  };

  const handleCopySkill = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(YUMESHELF_SAVE_PATCHER_SKILL);
      markCopied('skill');
    } catch (err) {
      console.warn(
        '[SaveEditorAiDialog] Failed to copy skill:',
        sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
      );
    }
  };

  const handleRun = () => {
    if (!payloadText.trim()) {
      setErrors([
        {
          line: 1,
          message:
            strings.save_editor_ai_empty_error || "Paste the AI's reply before running.",
        },
      ]);
      textareaRef.current?.focus();
      return;
    }

    const result = parseAndResolveSavePatchPayload(
      payloadText,
      pristineFieldsById,
      modifiedFields,
    );

    if (!result.ok) {
      setErrors(result.errors);
      textareaRef.current?.focus();
      return;
    }

    onApplyUpdates(result.updates);
    setPayloadText('');
    setErrors([]);
    onClose();
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      handleRun();
    }
  };

  const titleText = strings.save_editor_ai_patch_title || 'AI Patch';
  const infoText =
    strings.save_editor_ai_patch_info ||
    'Copy the Skill and JSON, send them to your AI with your requested changes, then paste its reply here and click Run.';
  const copiedLabel = strings.save_editor_ai_copied || 'Copied';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={titleText}
      panelClassName="save-editor-ai-dialog"
      fallbackFocusRef={fallbackFocusRef}
    >
      <Modal.Header onClose={onClose} className="save-editor-ai-header">
        <span>{titleText}</span>
        <button
          type="button"
          className="save-editor-info-btn"
          aria-label={infoText}
          data-tooltip={infoText}
          data-tooltip-compact="true"
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 3a.9.9 0 1 1 0 1.8A.9.9 0 0 1 8 4zm-.75 3h1.5v5h-1.5V7z" />
          </svg>
        </button>
      </Modal.Header>
      <Modal.Body className="save-editor-ai-body">
        <textarea
          ref={textareaRef}
          className="save-editor-ai-textarea"
          rows={10}
          spellCheck={false}
          value={payloadText}
          onChange={(e) => {
            setPayloadText(e.target.value);
            if (errors.length > 0) {
              setErrors([]);
            }
          }}
          onKeyDown={handleTextareaKeyDown}
          aria-label={titleText}
        />
        {errors.length > 0 && (
          <ul className="save-editor-ai-errors" role="alert">
            {errors.map((err, idx) => (
              <li key={`${err.line}-${idx}`}>
                Line {err.line}: {err.message}
              </li>
            ))}
          </ul>
        )}
      </Modal.Body>
      <Modal.Footer className="save-editor-ai-footer">
        <div className="save-editor-ai-footer-left">
          <button
            type="button"
            className="secondary-btn save-editor-ai-copy-btn"
            onClick={handleCopyJson}
          >
            {copiedTarget === 'json'
              ? copiedLabel
              : strings.save_editor_ai_copy_json || 'Copy JSON'}
          </button>
          <button
            type="button"
            className="secondary-btn save-editor-ai-copy-btn"
            onClick={handleCopySkill}
          >
            {copiedTarget === 'skill'
              ? copiedLabel
              : strings.save_editor_ai_copy_skill || 'Copy Skill'}
          </button>
        </div>
        <div className="save-editor-ai-footer-right">
          <button
            type="button"
            className="primary-btn save-editor-ai-run-btn"
            onClick={handleRun}
          >
            {strings.save_editor_ai_run || 'Run'}
          </button>
        </div>
      </Modal.Footer>
    </Modal>
  );
};
