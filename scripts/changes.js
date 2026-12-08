/**
 * Deterministic changelog fragment validator, SemVer calculator, consumer, and PR gate.
 * Usage:
 *   node scripts/changes.js check [file ...]
 *   node scripts/changes.js plan [--json]
 *   node scripts/changes.js consume
 *   node scripts/changes.js gate --base <git-ref>
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CHANGES_DIR = path.join(REPO_ROOT, '.changes');
const DEFAULT_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');

const IGNORED_FRAGMENT_FILES = new Set(['README.md']);
const BUMP_RANK = Object.freeze({ patch: 1, minor: 2, major: 3 });

const TRACKED_SOURCE_PREFIXES = [
  'src/',
  'packages/',
  'native/',
  'language-packs/',
];
const TRACKED_SOURCE_FILES = new Set(['package.json']);

function normalizePosixPath(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isFragmentFilePath(relPath) {
  const normalized = normalizePosixPath(relPath);
  if (!normalized.startsWith('.changes/') || !normalized.endsWith('.md')) {
    return false;
  }
  const baseName = path.posix.basename(normalized);
  if (IGNORED_FRAGMENT_FILES.has(baseName)) {
    return false;
  }
  // Only top-level .changes/<slug>.md files
  return normalized.indexOf('/', '.changes/'.length) === -1;
}

function isTrackedSourcePath(relPath) {
  const normalized = normalizePosixPath(relPath);
  if (TRACKED_SOURCE_FILES.has(normalized)) {
    return true;
  }
  return TRACKED_SOURCE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function parseFragment(content, fileName = '<fragment>') {
  const normalized = String(content).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new Error(
      `${fileName}: missing YAML frontmatter delimited by "---" lines (expected "bump: patch | minor | major").`
    );
  }

  const frontmatter = match[1];
  const body = match[2].trim();

  let bump = null;
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line);
    if (!kv) {
      throw new Error(`${fileName}: invalid frontmatter line "${line}".`);
    }
    if (kv[1] === 'bump') {
      bump = kv[2].trim().replace(/^['"]|['"]$/g, '');
    }
  }

  if (!bump || !Object.prototype.hasOwnProperty.call(BUMP_RANK, bump)) {
    throw new Error(
      `${fileName}: invalid or missing "bump" value "${bump ?? ''}". Expected one of: patch, minor, major.`
    );
  }

  if (!body) {
    throw new Error(`${fileName}: fragment body must not be empty.`);
  }

  return { fileName, bump, body };
}

function listFragmentFiles(changesDir = DEFAULT_CHANGES_DIR) {
  if (!fs.existsSync(changesDir)) {
    return [];
  }
  return fs
    .readdirSync(changesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.md') &&
        !IGNORED_FRAGMENT_FILES.has(entry.name)
    )
    .map((entry) => entry.name)
    .sort();
}

function readFragments(changesDir = DEFAULT_CHANGES_DIR) {
  const files = listFragmentFiles(changesDir);
  return files.map((fileName) => {
    const fullPath = path.join(changesDir, fileName);
    const content = fs.readFileSync(fullPath, 'utf8');
    return parseFragment(content, fileName);
  });
}

function computeNextVersion(currentVersion, fragments) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(String(currentVersion).trim());
  if (!match) {
    throw new Error(`Invalid current version "${currentVersion}". Expected SemVer x.y.z.`);
  }
  if (!Array.isArray(fragments) || fragments.length === 0) {
    return null;
  }

  let highestBump = 'patch';
  for (const fragment of fragments) {
    if (!fragment || !Object.prototype.hasOwnProperty.call(BUMP_RANK, fragment.bump)) {
      throw new Error(`Invalid bump "${fragment ? fragment.bump : ''}" in fragment list.`);
    }
    if (BUMP_RANK[fragment.bump] > BUMP_RANK[highestBump]) {
      highestBump = fragment.bump;
    }
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  let nextVersion;
  if (highestBump === 'major') {
    nextVersion = `${major + 1}.0.0`;
  } else if (highestBump === 'minor') {
    nextVersion = `${major}.${minor + 1}.0`;
  } else {
    nextVersion = `${major}.${minor}.${patch + 1}`;
  }

  return { currentVersion: match[0], bump: highestBump, nextVersion };
}

function consumeFragments(changesDir = DEFAULT_CHANGES_DIR) {
  const files = listFragmentFiles(changesDir);
  for (const fileName of files) {
    fs.unlinkSync(path.join(changesDir, fileName));
  }
  return files;
}

function evaluatePrGate(changedFiles, readFileFn) {
  const normalizedFiles = changedFiles.map(normalizePosixPath).filter(Boolean);
  const touchedSources = normalizedFiles.filter(isTrackedSourcePath);
  const touchedFragments = normalizedFiles.filter(isFragmentFilePath);

  const errors = [];
  const validFragments = [];

  for (const relPath of touchedFragments) {
    const content = readFileFn(relPath);
    if (content === null || content === undefined) {
      // Fragment was deleted in this PR; ignore deleted files
      continue;
    }
    try {
      validFragments.push(parseFragment(content, relPath));
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (touchedSources.length > 0 && validFragments.length === 0 && errors.length === 0) {
    errors.push(
      `PR modifies tracked source files (${touchedSources.slice(0, 5).join(', ')}${
        touchedSources.length > 5 ? `, +${touchedSources.length - 5} more` : ''
      }) without adding a changelog fragment in .changes/<slug>.md (or applying the "skip-changelog" label).`
    );
  }

  return {
    ok: errors.length === 0,
    touchedSources,
    validFragments,
    errors,
  };
}

function runCheck(targetFiles) {
  if (targetFiles.length > 0) {
    const parsed = targetFiles.map((filePath) => {
      const absPath = path.resolve(REPO_ROOT, filePath);
      const content = fs.readFileSync(absPath, 'utf8');
      return parseFragment(content, filePath);
    });
    console.log(`Validated ${parsed.length} changelog fragment(s).`);
    return;
  }

  const fragments = readFragments(DEFAULT_CHANGES_DIR);
  console.log(`Validated ${fragments.length} changelog fragment(s) in .changes/.`);
}

function runPlan(asJson) {
  const pkg = JSON.parse(fs.readFileSync(DEFAULT_PACKAGE_JSON, 'utf8'));
  const fragments = readFragments(DEFAULT_CHANGES_DIR);
  const computed = computeNextVersion(pkg.version, fragments);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          currentVersion: pkg.version,
          bump: computed ? computed.bump : null,
          nextVersion: computed ? computed.nextVersion : null,
          fragments,
        },
        null,
        2
      )
    );
    return;
  }

  if (!computed) {
    console.log(`Current version: ${pkg.version}`);
    console.log('No changelog fragments found in .changes/.');
    return;
  }

  console.log(`Current version: ${computed.currentVersion}`);
  console.log(`Highest bump:    ${computed.bump}`);
  console.log(`Next version:    ${computed.nextVersion}`);
  console.log(`Fragments (${fragments.length}):`);
  for (const fragment of fragments) {
    console.log(`\n--- ${fragment.fileName} (${fragment.bump}) ---`);
    console.log(fragment.body);
  }
}

function runConsume() {
  const deleted = consumeFragments(DEFAULT_CHANGES_DIR);
  if (deleted.length === 0) {
    console.log('No changelog fragments to consume.');
    return;
  }
  console.log(`Consumed ${deleted.length} changelog fragment(s): ${deleted.join(', ')}`);
}

function runGate(baseRef) {
  if (!baseRef) {
    throw new Error('Missing required "--base <git-ref>" argument for gate.');
  }
  const diffOutput = execFileSync(
    'git',
    ['diff', '--name-only', `${baseRef}...HEAD`],
    { cwd: REPO_ROOT, encoding: 'utf8' }
  );
  const changedFiles = diffOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const result = evaluatePrGate(changedFiles, (relPath) => {
    const absPath = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(absPath)) {
      return null;
    }
    return fs.readFileSync(absPath, 'utf8');
  });

  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`Error: ${err}`);
    }
    process.exit(1);
  }

  if (result.touchedSources.length === 0) {
    console.log('Changelog gate passed (no tracked source files modified).');
  } else {
    console.log(
      `Changelog gate passed (${result.validFragments.length} valid fragment(s): ${result.validFragments
        .map((f) => `${f.fileName}[${f.bump}]`)
        .join(', ')}).`
    );
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  try {
    switch (command) {
      case 'check':
        runCheck(rest);
        break;
      case 'plan':
        runPlan(rest.includes('--json'));
        break;
      case 'consume':
        runConsume();
        break;
      case 'gate': {
        const baseIdx = rest.indexOf('--base');
        const baseRef = baseIdx !== -1 ? rest[baseIdx + 1] : null;
        runGate(baseRef);
        break;
      }
      default:
        console.error(
          'Usage: node scripts/changes.js <check [files...] | plan [--json] | consume | gate --base <ref>>'
        );
        process.exit(1);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  IGNORED_FRAGMENT_FILES,
  BUMP_RANK,
  isFragmentFilePath,
  isTrackedSourcePath,
  parseFragment,
  listFragmentFiles,
  readFragments,
  computeNextVersion,
  consumeFragments,
  evaluatePrGate,
};
