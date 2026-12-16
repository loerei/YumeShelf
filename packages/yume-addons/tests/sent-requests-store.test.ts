import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADDON_REGISTRY_REPO_BASE_URL,
  InMemoryAddonFileSystem,
  MAX_SENT_REQUEST_DESCRIPTION_LENGTH,
  MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH,
  MAX_SENT_REQUEST_TOOL_NAME_LENGTH,
  MAX_SENT_REQUEST_URL_LENGTH,
  SENT_REQUESTS_SCHEMA_VERSION,
  SentRequestsStore,
  buildGitHubDraftIssueUrl,
  buildGitHubSearchIssueUrl,
  validateHttpOrHttpsUrl,
  type AddonLogger,
  type IAddonFileSystem,
  type SentRequestsStoreOptions,
} from '../dist/index.js';

/**
 * Compile-time type-contract checks (never invoked at runtime; verified by tsc --noEmit -p tsconfig.test.json).
 */
function _typeContractChecks(): void {
  const validOpts: SentRequestsStoreOptions = {
    filePath: '/addons/sent-requests.json',
  };
  const excessOpts: SentRequestsStoreOptions = {
    filePath: '/addons/sent-requests.json',
    // @ts-expect-error excess properties must be rejected on SentRequestsStoreOptions
    unknownExtra: true,
  };
  // @ts-expect-error filePath is required on SentRequestsStoreOptions
  const missingFilePathOpts: SentRequestsStoreOptions = {};
  void validOpts;
  void excessOpts;
  void missingFilePathOpts;
}
void _typeContractChecks;

describe('SentRequestsStore (in-memory headless)', () => {
  it('returns empty envelope/list on cold-start ENOENT without creating a file', async () => {
    const fs = new InMemoryAddonFileSystem();
    const filePath = '/addons/sent-requests.json';
    const store = new SentRequestsStore({ filePath, fs });

    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await store.load(), {
      schemaVersion: SENT_REQUESTS_SCHEMA_VERSION,
      requests: [],
    });
    assert.equal(await fs.exists(filePath), false);
  });

  it('creates missing parent directories on POSIX and Windows paths during create()', async () => {
    const paths = [
      '/missing/nested/sent-requests.json',
      'C:/missing/nested/sent-requests.json',
    ] as const;

    for (const filePath of paths) {
      const fs = new InMemoryAddonFileSystem();
      const store = new SentRequestsStore({
        filePath,
        fs,
        nowFn: () => 1_710_000_000_000,
        idGenerator: () => 'req-cold-1',
      });

      const result = await store.create({
        toolName: 'RPGM Patcher & Helper #1?',
        toolUrl: 'https://example.com/tool?a=1&b=2#top',
        targetEngines: 'RPG Maker MZ / MV',
        description: 'UTF-8 日本語 & special chars',
        questions: { isOpenSource: 'yes', modifiesGameFiles: false, needsAdmin: null },
      });

      assert.equal(result.record.id, 'req-cold-1');
      assert.equal(result.record.toolName, 'RPGM Patcher & Helper #1?');
      assert.equal(result.record.toolUrl, 'https://example.com/tool?a=1&b=2#top');
      assert.equal(result.record.createdAt, new Date(1_710_000_000_000).toISOString());

      const searchUrl = new URL(result.record.searchIssueUrl);
      assert.equal(searchUrl.origin + searchUrl.pathname, `${ADDON_REGISTRY_REPO_BASE_URL}/issues`);
      assert.equal(
        searchUrl.searchParams.get('q'),
        'is:issue in:title RPGM Patcher & Helper #1?'
      );

      const draftUrl = new URL(result.draftIssueUrl);
      assert.equal(
        draftUrl.origin + draftUrl.pathname,
        `${ADDON_REGISTRY_REPO_BASE_URL}/issues/new`
      );
      assert.equal(draftUrl.searchParams.get('title'), '[Add-on Request] RPGM Patcher & Helper #1?');
      assert.equal(draftUrl.searchParams.get('labels'), 'addon-request');
      const body = draftUrl.searchParams.get('body') ?? '';
      assert.ok(body.includes('RPG Maker MZ / MV'));
      assert.ok(body.includes('UTF-8 日本語 & special chars'));
      assert.ok(body.includes('- **isOpenSource**: Yes'));
      assert.ok(body.includes('- **modifiesGameFiles**: No'));
      assert.ok(body.includes('- **needsAdmin**: Unknown'));

      assert.equal(await fs.exists(filePath), true);
      const listed = await store.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, 'req-cold-1');
    }
  });

  it('serializes concurrent create() writes without losing entries', async () => {
    const fs = new InMemoryAddonFileSystem();
    let seq = 0;
    const store = new SentRequestsStore({
      filePath: '/addons/sent-requests.json',
      fs,
      nowFn: () => 1_710_000_000_000 + seq * 1000,
      idGenerator: () => `req-${++seq}`,
    });

    const created = await Promise.all([
      store.create({ toolName: 'Tool A', toolUrl: 'https://example.com/a' }),
      store.create({ toolName: 'Tool B', toolUrl: 'http://example.org/b' }),
      store.create({ toolName: 'Tool C', toolUrl: 'https://example.net/c' }),
    ]);

    assert.equal(created.length, 3);
    const all = await store.list();
    assert.deepEqual(
      all.map((r) => r.id),
      ['req-1', 'req-2', 'req-3']
    );
  });

  it('supports updateIssueUrl() set, clear (null), unknown id rejection, and delete()', async () => {
    const fs = new InMemoryAddonFileSystem();
    let seq = 0;
    const store = new SentRequestsStore({
      filePath: '/addons/sent-requests.json',
      fs,
      nowFn: () => 1_710_000_000_000,
      idGenerator: () => `req-${++seq}`,
    });

    const first = await store.create({ toolName: 'First', toolUrl: 'https://example.com/1' });
    const second = await store.create({ toolName: 'Second', toolUrl: 'https://example.com/2' });

    const withIssue = await store.updateIssueUrl(
      first.record.id,
      'https://github.com/yumeshelf/addon-registry/issues/42'
    );
    assert.equal(withIssue.issueUrl, 'https://github.com/yumeshelf/addon-registry/issues/42');

    const cleared = await store.updateIssueUrl(first.record.id, null);
    assert.equal('issueUrl' in cleared, false);
    const reloadedAfterClear = await store.list();
    assert.equal('issueUrl' in reloadedAfterClear[0], false);

    await assert.rejects(
      () => store.updateIssueUrl('missing-id', 'https://example.com/issue/1'),
      /Sent request not found/
    );

    assert.equal(await store.delete(second.record.id), true);
    assert.equal(await store.delete('non-existent'), false);

    const remaining = await store.list();
    assert.deepEqual(
      remaining.map((r) => r.id),
      [first.record.id]
    );
  });

  it('quarantines corrupt JSON and prototype-pollution payloads with monotonic sequence suffixes under a constant nowFn', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons', { recursive: true });
    const filePath = '/addons/sent-requests.json';
    const warnings: Array<{ message: string; meta?: Readonly<Record<string, unknown>> }> = [];
    const logger: AddonLogger = {
      warn: (message, meta) => {
        warnings.push({ message, meta });
      },
    };

    const constantNow = 1_710_000_123_456;
    const store = new SentRequestsStore({
      filePath,
      fs,
      nowFn: () => constantNow,
      logger,
    });

    // First corrupt payload: malformed JSON
    await fs.writeFile(filePath, '{not valid json');
    assert.deepEqual(await store.list(), []);

    // Second corrupt payload: prototype-pollution key under the exact same timestamp
    const pollutedPayload = '{"schemaVersion":1,"__proto__":{"polluted":true},"requests":[]}';
    await fs.writeFile(filePath, pollutedPayload);
    assert.deepEqual(await store.list(), []);

    const entries = await fs.readdir('/addons');
    const corruptFiles = entries.filter((name) => name.includes('.corrupt.')).sort();
    assert.deepEqual(corruptFiles, [
      `sent-requests.json.corrupt.${constantNow}.1`,
      `sent-requests.json.corrupt.${constantNow}.2`,
    ]);

    assert.equal(
      String(await fs.readFile(`/addons/${corruptFiles[0]}`, 'utf8')),
      '{not valid json'
    );
    assert.equal(
      String(await fs.readFile(`/addons/${corruptFiles[1]}`, 'utf8')),
      pollutedPayload
    );
    assert.equal(warnings.length, 2);
    assert.equal(warnings[0].message, '[ADDONS][SENT_REQUESTS] Quarantined corrupt sent-requests.json');
    assert.equal(warnings[1].message, '[ADDONS][SENT_REQUESTS] Quarantined corrupt sent-requests.json');
  });

  it('isolates fs.rename failures (EACCES/EPERM) during quarantine, resolves cleanly to [], and logs raw Error via logger.warn', async () => {
    const baseFs = new InMemoryAddonFileSystem();
    await baseFs.mkdir('/addons', { recursive: true });
    const filePath = '/addons/sent-requests.json';
    await baseFs.writeFile(filePath, '{corrupt');

    const renameError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const failingFs: IAddonFileSystem = {
      readFile: (p, enc) => baseFs.readFile(p, enc),
      readRange: (p, o, l) => baseFs.readRange(p, o, l),
      createReadStream: (p, opts) => baseFs.createReadStream(p, opts),
      writeFile: (p, d) => baseFs.writeFile(p, d),
      writeFileAtomic: (p, d) => baseFs.writeFileAtomic(p, d),
      createWriteStream: (p) => baseFs.createWriteStream(p),
      stat: (p) => baseFs.stat(p),
      lstat: (p) => baseFs.lstat(p),
      realpath: (p) => baseFs.realpath(p),
      readdir: (p) => baseFs.readdir(p),
      mkdir: (p, opts) => baseFs.mkdir(p, opts),
      copyFile: (s, d) => baseFs.copyFile(s, d),
      rename: async () => {
        throw renameError;
      },
      unlink: (p) => baseFs.unlink(p),
      rmdir: (p) => baseFs.rmdir(p),
      rm: (p, opts) => baseFs.rm(p, opts),
      exists: (p) => baseFs.exists(p),
    };

    const warnings: Array<{ message: string; meta?: Readonly<Record<string, unknown>> }> = [];
    const logger: AddonLogger = {
      warn: (message, meta) => {
        warnings.push({ message, meta });
      },
    };

    const store = new SentRequestsStore({
      filePath,
      fs: failingFs,
      nowFn: () => 1_710_000_000_000,
      logger,
    });

    assert.deepEqual(await store.list(), []);
    assert.equal(warnings.length, 1);
    assert.equal(
      warnings[0].message,
      '[ADDONS][SENT_REQUESTS] Failed to quarantine corrupt sent-requests.json'
    );
    assert.equal(warnings[0].meta?.error, renameError);
    assert.equal(warnings[0].meta?.filePath, filePath);
  });

  it('rejects unsupported future schemaVersion > 1 without quarantining or modifying the file', async () => {
    const fs = new InMemoryAddonFileSystem();
    await fs.mkdir('/addons', { recursive: true });
    const filePath = '/addons/sent-requests.json';
    const futurePayload = JSON.stringify({ schemaVersion: 2, requests: [] }, null, 2);
    await fs.writeFile(filePath, futurePayload);

    const store = new SentRequestsStore({ filePath, fs });
    await assert.rejects(() => store.list(), /schemaVersion/i);

    assert.equal(String(await fs.readFile(filePath, 'utf8')), futurePayload);
    const entries = await fs.readdir('/addons');
    assert.equal(
      entries.filter((name) => name.includes('.corrupt.')).length,
      0
    );
  });

  it('enforces URL and field length validation guards', async () => {
    const fs = new InMemoryAddonFileSystem();
    const store = new SentRequestsStore({ filePath: '/addons/sent-requests.json', fs });

    assert.equal(validateHttpOrHttpsUrl(' https://example.com/a ', 'toolUrl'), 'https://example.com/a');
    assert.throws(() => validateHttpOrHttpsUrl('javascript:alert(1)', 'toolUrl'), /https:|http:/);
    assert.throws(() => validateHttpOrHttpsUrl('file:///etc/passwd', 'toolUrl'), /https:|http:/);
    assert.throws(
      () => validateHttpOrHttpsUrl(`https://example.com/${'a'.repeat(MAX_SENT_REQUEST_URL_LENGTH)}`, 'toolUrl'),
      new RegExp(String(MAX_SENT_REQUEST_URL_LENGTH))
    );

    await assert.rejects(
      () =>
        store.create({
          toolName: 'x'.repeat(MAX_SENT_REQUEST_TOOL_NAME_LENGTH + 1),
          toolUrl: 'https://example.com',
        }),
      new RegExp(String(MAX_SENT_REQUEST_TOOL_NAME_LENGTH))
    );

    await assert.rejects(
      () =>
        store.create({
          toolName: 'Valid Tool',
          toolUrl: 'https://example.com',
          targetEngines: 'x'.repeat(MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH + 1),
        }),
      new RegExp(String(MAX_SENT_REQUEST_TARGET_ENGINES_LENGTH))
    );

    await assert.rejects(
      () =>
        store.create({
          toolName: 'Valid Tool',
          toolUrl: 'https://example.com',
          description: 'x'.repeat(MAX_SENT_REQUEST_DESCRIPTION_LENGTH + 1),
        }),
      new RegExp(String(MAX_SENT_REQUEST_DESCRIPTION_LENGTH))
    );

    await assert.rejects(
      () =>
        store.create({
          toolName: 'Bad Url',
          toolUrl: 'ftp://example.com/file',
        }),
      /https:|http:/
    );
  });

  it('encodes GitHub search and draft URLs via URLSearchParams', () => {
    const search = new URL(buildGitHubSearchIssueUrl('Tool & Name #1?'));
    assert.equal(search.origin + search.pathname, `${ADDON_REGISTRY_REPO_BASE_URL}/issues`);
    assert.equal(search.searchParams.get('q'), 'is:issue in:title Tool & Name #1?');

    const draft = new URL(
      buildGitHubDraftIssueUrl({
        toolName: 'Tool & Name #1?',
        toolUrl: 'https://example.com/tool?x=1&y=2',
        targetEngines: 'Unity / Ren\'Py',
        description: 'Line 1\nLine 2',
        questions: { openSource: true },
      })
    );
    assert.equal(draft.origin + draft.pathname, `${ADDON_REGISTRY_REPO_BASE_URL}/issues/new`);
    assert.equal(draft.searchParams.get('title'), '[Add-on Request] Tool & Name #1?');
    assert.equal(draft.searchParams.get('labels'), 'addon-request');
    assert.ok((draft.searchParams.get('body') ?? '').includes('- **openSource**: Yes'));
  });
});
