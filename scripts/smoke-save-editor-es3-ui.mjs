import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const saveEditorHtmlPath = path.join(repoRoot, 'dist', 'renderer', 'save-editor.html');

const MAX_BUFFER_BYTES = 256 * 1024;
const TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;

if (!fs.existsSync(saveEditorHtmlPath)) {
  console.error(`Missing built save-editor.html at ${saveEditorHtmlPath}. Run npm run build:vite first.`);
  process.exit(1);
}

const electronBin = require('electron');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yumeshelf-es3-smoke-'));

const preloadSource = `
const { contextBridge } = require('electron');

let attemptCount = 0;

contextBridge.exposeInMainWorld('electronAPI', {
  getAppVersion: async () => '2.3.3',
  getLanguageState: async () => ({ builtIn: [], installed: [], locales: {} }),
  getSaveFolder: async () => ({
    path: '/virtual/saves/smoke-game',
    engine: 'unity',
    confidence: 'high',
    source: 'deterministic',
  }),
  listSaveFiles: async () => ['slot1.es3'],
  loadSaveData: async ({ options }) => {
    attemptCount += 1;
    const pw = options && typeof options.password === 'string' ? options.password : undefined;
    if (pw === undefined) {
      throw new Error('[ES3_KEY_REQUIRED] ES3 save is encrypted and requires a password');
    }
    if (pw !== 'valid-es3-pass') {
      throw new Error('[ES3_KEY_INVALID] Invalid ES3 password');
    }
    return {
      fileName: 'slot1.es3',
      format: 'unity-es3',
      engine: 'unity',
      tabs: [{ id: 'variables', label: 'Variables', count: 1 }],
      fields: [{ id: 'variables:1', tabId: 'variables', key: '1', label: 'Gold', value: 100, type: 'number' }],
    };
  },
  clearSaveEs3Password: async () => ({ ok: true }),
  cancelLoadSaveData: async () => ({ cancelled: true }),
  onSaveLoadProgress: () => () => {},
  loadTranslations: async () => ({}),
  saveTranslations: async () => ({ ok: true }),
  writeSaveData: async () => ({ ok: true }),
  renameSaveFile: async () => ({ ok: true, fileName: 'slot1.es3' }),
  deleteSaveFile: async () => ({ ok: true }),
});
`;

const mainSource = `
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const saveEditorHtmlPath = ${JSON.stringify(saveEditorHtmlPath)};
const preloadPath = ${JSON.stringify(path.join(tempDir, 'preload.cjs'))};

const consoleErrors = [];

async function run() {
  await app.whenReady();

  const win = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: preloadPath,
    },
  });

  win.webContents.on('console-message', (event, legacyLevel, legacyMessage) => {
    const level = event?.level ?? legacyLevel;
    const message = typeof event?.message === 'string' ? event.message : legacyMessage;
    if (/^\\[SaveFileList\\] Failed to load save file:/.test(message)) {
      return;
    }
    const isError = level === 'error' || (typeof level === 'number' && level >= 3);
    if (isError || /Content Security Policy|CSP|Refused to/i.test(message)) {
      consoleErrors.push(message);
    }
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    consoleErrors.push(\`did-fail-load(\${errorCode}): \${errorDescription}\`);
  });

  await win.loadFile(saveEditorHtmlPath, {
    query: { gameKey: 'smoke-game', file: 'slot1.es3' },
  });

  const requiredCheck = await win.webContents.executeJavaScript(\`
    (async () => {
      const waitFor = async (fn, timeoutMs = 8000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const val = fn();
          if (val) return val;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error('Timed out waiting for condition');
      };

      const stateEl = await waitFor(() => document.querySelector('.save-editor-es3-key-state'));
      const inputEl = await waitFor(() => document.querySelector('.save-editor-es3-key-input'));
      const unlockBtn = await waitFor(() => document.querySelector('.save-editor-es3-key-actions button.primary-btn'));

      const cs = window.getComputedStyle(stateEl);
      const stateRect = stateEl.getBoundingClientRect();
      const inputRect = inputEl.getBoundingClientRect();

      return {
        hasAlertOnOuter: stateEl.getAttribute('role') === 'alert',
        display: cs.display,
        overflowY: cs.overflowY,
        minWidth: cs.minWidth,
        inputType: inputEl.type,
        ariaLabel: inputEl.getAttribute('aria-label'),
        inputWithinBounds: inputRect.left >= stateRect.left - 1 && inputRect.right <= stateRect.right + 1,
        unlockText: unlockBtn.textContent.trim(),
      };
    })();
  \`);

  if (requiredCheck.hasAlertOnOuter) {
    throw new Error('Outer .save-editor-es3-key-state should not have role="alert"');
  }
  if (requiredCheck.display !== 'flex' || requiredCheck.overflowY !== 'auto' || requiredCheck.minWidth !== '0px') {
    throw new Error('Unexpected computed styles on .save-editor-es3-key-state: ' + JSON.stringify(requiredCheck));
  }
  if (requiredCheck.inputType !== 'password' || !requiredCheck.ariaLabel || !requiredCheck.inputWithinBounds) {
    throw new Error('Invalid ES3 input attributes or bounds: ' + JSON.stringify(requiredCheck));
  }

  // Resize to narrow/short viewport and trigger [ES3_KEY_INVALID]
  win.setSize(360, 280);

  const invalidCheck = await win.webContents.executeJavaScript(\`
    (async () => {
      const inputEl = document.querySelector('.save-editor-es3-key-input');
      const unlockBtn = document.querySelector('.save-editor-es3-key-actions button.primary-btn');

      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(inputEl, 'wrong-password');
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      unlockBtn.click();

      const waitFor = async (fn, timeoutMs = 8000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const val = fn();
          if (val) return val;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error('Timed out waiting for ES3_KEY_INVALID state');
      };

      const errorEl = await waitFor(() => document.querySelector('.save-editor-es3-key-error'));
      const clearBtn = await waitFor(() => document.querySelector('.save-editor-es3-key-actions button.secondary-btn'));
      const stateEl = document.querySelector('.save-editor-es3-key-state');
      const stateRect = stateEl.getBoundingClientRect();
      const inputRect = document.querySelector('.save-editor-es3-key-input').getBoundingClientRect();

      return {
        errorRole: errorEl.getAttribute('role'),
        clearText: clearBtn.textContent.trim(),
        inputWithinBoundsNarrow: inputRect.left >= stateRect.left - 1 && inputRect.right <= stateRect.right + 1,
        scrollHeight: stateEl.scrollHeight,
        clientHeight: stateEl.clientHeight,
      };
    })();
  \`);

  if (invalidCheck.errorRole !== 'alert') {
    throw new Error('Expected role="alert" on .save-editor-es3-key-error');
  }
  if (!invalidCheck.inputWithinBoundsNarrow) {
    throw new Error('ES3 input overflowed narrow container: ' + JSON.stringify(invalidCheck));
  }
  if (consoleErrors.length > 0) {
    throw new Error('Console/CSP errors detected: ' + JSON.stringify(consoleErrors));
  }

  console.log(JSON.stringify({ ok: true, requiredCheck, invalidCheck }));
  win.destroy();
  app.quit();
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  app.exit(1);
});
`;

try {
  fs.writeFileSync(path.join(tempDir, 'preload.cjs'), preloadSource, 'utf8');
  const mainPath = path.join(tempDir, 'main.cjs');
  fs.writeFileSync(mainPath, mainSource, 'utf8');

  const args = [];
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    args.push('--ozone-platform=headless', '--no-sandbox');
  }
  args.push(mainPath);

  const result = await new Promise((resolve, reject) => {
    const child = spawn(electronBin, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let killTimer = null;

    const appendLimited = (chunks, currentBytes, chunk) => {
      if (currentBytes >= MAX_BUFFER_BYTES) return currentBytes;
      const remaining = MAX_BUFFER_BYTES - currentBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      return currentBytes + slice.length;
    };

    child.stdout.on('data', (chunk) => {
      stdoutBytes = appendLimited(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes = appendLimited(stderrChunks, stderrBytes, chunk);
    });

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (!settled) {
          child.kill('SIGKILL');
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
      settled = true;
      reject(new Error(`Electron smoke check timed out after ${TIMEOUT_MS}ms`));
    }, TIMEOUT_MS);
    timeoutTimer.unref();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });

  if (result.stdout.trim()) {
    console.log(result.stdout.trim());
  }
  if (result.code !== 0) {
    if (result.stderr.trim()) {
      console.error(result.stderr.trim());
    }
    process.exit(result.code);
  }
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
