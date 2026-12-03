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
    if (!content) return;
    try {
      await navigator.clipboard?.writeText(content);
      markCopied('json');
    } catch (err) {
      console.warn(
        '[SaveEditorAiDialog] Failed to copy JSON:',
        sanitizeUserPaths(err instanceof Error ? err.message : String(err)),
      );
    }
  };

  const handleCopySkill = async () => {
    try {
      await navigator.clipboard?.writeText(YUMESHELF_SAVE_PATCHER_SKILL);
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
            strings.save_editor_ai_empty_error || 'Paste a patch payload before running.',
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
  const copiedLabel = strings.save_editor_ai_copied || 'Copied';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={titleText}
      panelClassName="save-editor-ai-dialog"
      fallbackFocusRef={fallbackFocusRef}
    >
      <Modal.Header onClose={onClose}>{titleText}</Modal.Header>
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
          placeholder={
            strings.save_editor_ai_patch_placeholder ||
            'variables:1 += 5000\nswitches:2 = true\nactors:1.name = "Luna"'
          }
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
