const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseFragment,
  readFragments,
  computeNextVersion,
  consumeFragments,
  evaluatePrGate,
} = require('../scripts/changes');

test('parseFragment parses valid LF and CRLF fragments', () => {
  const lf = '---\nbump: minor\n---\n- [save-codecs] Added Utage codec.\n';
  const crlf = '---\r\nbump: patch\r\n---\r\n- [ui] Fixed NumberInput live emission.\r\n';

  const parsedLf = parseFragment(lf, 'utage.md');
  assert.equal(parsedLf.fileName, 'utage.md');
  assert.equal(parsedLf.bump, 'minor');
  assert.equal(parsedLf.body, '- [save-codecs] Added Utage codec.');

  const parsedCrlf = parseFragment(crlf, 'number-input.md');
  assert.equal(parsedCrlf.bump, 'patch');
  assert.equal(parsedCrlf.body, '- [ui] Fixed NumberInput live emission.');
});

test('parseFragment rejects missing frontmatter, invalid bump, or empty body', () => {
  assert.throws(() => parseFragment('- no frontmatter', 'bad.md'), /frontmatter/i);
  assert.throws(() => parseFragment('---\nbump: hotfix\n---\n- body', 'bad.md'), /invalid or missing "bump"/i);
  assert.throws(() => parseFragment('---\nbump: patch\n---\n   \n', 'bad.md'), /empty/i);
});

test('computeNextVersion picks max bump deterministically', () => {
  assert.equal(computeNextVersion('2.10.0', []), null);

  const patchRes = computeNextVersion('2.10.0', [{ bump: 'patch' }]);
  assert.deepEqual(patchRes, { currentVersion: '2.10.0', bump: 'patch', nextVersion: '2.10.1' });

  const minorRes = computeNextVersion('2.10.3', [{ bump: 'patch' }, { bump: 'minor' }]);
  assert.deepEqual(minorRes, { currentVersion: '2.10.3', bump: 'minor', nextVersion: '2.11.0' });

  const majorRes = computeNextVersion('2.10.3', [{ bump: 'minor' }, { bump: 'major' }, { bump: 'patch' }]);
  assert.deepEqual(majorRes, { currentVersion: '2.10.3', bump: 'major', nextVersion: '3.0.0' });
});

test('readFragments and consumeFragments ignore README.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yumeshelf-changes-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Readme\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'b-fix.md'), '---\nbump: patch\n---\n- Fixed bug.\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'a-feat.md'), '---\nbump: minor\n---\n- Added feat.\n', 'utf8');

    const fragments = readFragments(tmpDir);
    assert.deepEqual(
      fragments.map((f) => `${f.fileName}:${f.bump}`),
      ['a-feat.md:minor', 'b-fix.md:patch']
    );

    const deleted = consumeFragments(tmpDir);
    assert.deepEqual(deleted, ['a-feat.md', 'b-fix.md']);
    assert.equal(fs.existsSync(path.join(tmpDir, 'README.md')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'a-feat.md')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('evaluatePrGate enforces fragment presence and validity on tracked source edits', () => {
  const missing = evaluatePrGate(['src/main/app.ts'], () => null);
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /without adding a changelog fragment/i);

  const readmeOnly = evaluatePrGate(['src/main/app.ts', '.changes/README.md'], () => '# Readme');
  assert.equal(readmeOnly.ok, false);

  const docsOnly = evaluatePrGate(['docs/release-policy.md', 'AGENTS.md'], () => null);
  assert.equal(docsOnly.ok, true);

  const valid = evaluatePrGate(['packages/yume-engine/src/types.ts', '.changes/add-codec.md'], (relPath) =>
    relPath === '.changes/add-codec.md' ? '---\nbump: minor\n---\n- Added codec.\n' : null
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.validFragments.length, 1);

  const invalidFragment = evaluatePrGate(['src/main/app.ts', '.changes/bad.md'], () => '---\nbump: nope\n---\n- x');
  assert.equal(invalidFragment.ok, false);
  assert.match(invalidFragment.errors[0], /invalid or missing "bump"/i);
});
