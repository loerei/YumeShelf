import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddonLifecycleEngine,
  InMemoryAddonFileSystem,
  SESSION_FILE_NAME,
  parseAddonManifest,
  type AddonManifest,
} from '../dist/index.js';

const BUNDLE_SHA256 = '0ddb0c01e75faaf36c6290166d10d5a675075fc6895951380cdeb2ec33c86189';
const BUNDLE_URL =
  'https://github.com/yumeshelf/addon-xunity-autotranslator/releases/download/v1.0.0/addon-xunity-autotranslator-win32-v1.0.0.zip';

const AUTO_TRANSLATOR_TEMPLATE = `[Service]
Endpoint={{settings.endpoint}}

[General]
Language={{settings.targetLanguage}}
FromLanguage={{settings.fromLanguage}}

[Behaviour]
EnableBatching=False
EnableUIResizing=True
MaxCharactersPerTranslation=200
IgnoreWhitespaceInDialogue=True
MinDialogueChars=1
TextGetterCompatibilityMode=True
`;

function makeXUnityManifest(): AddonManifest {
  const makeVariant = (
    id: 'mono-x64' | 'mono-x86' | 'il2cpp-x64' | 'il2cpp-x86',
    arch: 'x64' | 'x86',
    engineVariant: 'mono' | 'il2cpp'
  ) => ({
    id,
    os: ['win32'] as const,
    arch: [arch] as const,
    engineVariant,
    downloadUrl: BUNDLE_URL,
    sha256: BUNDLE_SHA256,
    shimRoot: id,
    shimFiles: [
      'winhttp.dll',
      'doorstop_config.ini',
      engineVariant === 'mono'
        ? 'BepInEx/core/BepInEx.Preloader.dll'
        : 'BepInEx/core/BepInEx.Preloader.Core.dll',
      'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx.dll',
    ],
    shimTemplates: [
      {
        source: 'templates/AutoTranslatorConfig.ini.template',
        target: 'BepInEx/config/AutoTranslatorConfig.ini',
      },
    ],
  });

  return parseAddonManifest({
    manifestVersion: 1,
    id: 'xunity-autotranslator',
    name: 'XUnity.AutoTranslator',
    version: '1.0.0',
    author: 'loerei',
    authorUrl: 'https://github.com/loerei',
    repositoryUrl: 'https://github.com/yumeshelf/addon-xunity-autotranslator',
    description:
      'Automatic in-game text translation for Unity (Mono & IL2CPP, x86 & x64) games powered by BepInEx and XUnity.AutoTranslator.',
    category: 'translation',
    engineCompatibility: ['Unity'],
    strategy: 'shim',
    configSchema: [
      {
        key: 'endpoint',
        type: 'select',
        label: 'Translation Endpoint',
        default: 'GoogleTranslateV2',
        options: ['GoogleTranslateV2', 'DeepLTranslate', 'BingTranslate'],
      },
      { key: 'targetLanguage', type: 'string', label: 'Target Language', default: 'en' },
      { key: 'fromLanguage', type: 'string', label: 'Source Language', default: 'ja' },
    ],
    variants: [
      makeVariant('mono-x64', 'x64', 'mono'),
      makeVariant('mono-x86', 'x86', 'mono'),
      makeVariant('il2cpp-x64', 'x64', 'il2cpp'),
      makeVariant('il2cpp-x86', 'x86', 'il2cpp'),
    ],
    readmeUrl: 'https://raw.githubusercontent.com/yumeshelf/addon-xunity-autotranslator/main/README.md',
  });
}

async function seedXUnityAddonDir(fs: InMemoryAddonFileSystem, installDir: string): Promise<void> {
  const variants = [
    { id: 'mono-x64', preloader: 'BepInEx.Preloader.dll' },
    { id: 'mono-x86', preloader: 'BepInEx.Preloader.dll' },
    { id: 'il2cpp-x64', preloader: 'BepInEx.Preloader.Core.dll' },
    { id: 'il2cpp-x86', preloader: 'BepInEx.Preloader.Core.dll' },
  ];
  for (const v of variants) {
    await fs.mkdir(`${installDir}/${v.id}/BepInEx/core`, { recursive: true });
    await fs.mkdir(`${installDir}/${v.id}/BepInEx/plugins/XUnity.AutoTranslator`, { recursive: true });
    await fs.mkdir(`${installDir}/${v.id}/templates`, { recursive: true });
    await fs.writeFile(`${installDir}/${v.id}/winhttp.dll`, `winhttp-${v.id}`);
    await fs.writeFile(
      `${installDir}/${v.id}/doorstop_config.ini`,
      `[General]\nenabled=true\ntarget_assembly=BepInEx\\core\\${v.preloader}\nredirect_output_log=true\n`
    );
    await fs.writeFile(`${installDir}/${v.id}/BepInEx/core/${v.preloader}`, `preloader-${v.id}`);
    await fs.writeFile(
      `${installDir}/${v.id}/BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx.dll`,
      `plugin-${v.id}`
    );
    await fs.writeFile(
      `${installDir}/${v.id}/templates/AutoTranslatorConfig.ini.template`,
      AUTO_TRANSLATOR_TEMPLATE
    );
  }
}

describe('xunity-autotranslator shim parity', () => {
  it('validates manifest structure and deploys selected (mono|il2cpp, x86|x64) payload + rendered AutoTranslatorConfig.ini', async () => {
    const manifest = makeXUnityManifest();
    assert.equal(manifest.strategy, 'shim');
    assert.equal(manifest.variants.length, 4);

    const fs = new InMemoryAddonFileSystem();
    await seedXUnityAddonDir(fs, '/addons/xunity-autotranslator');

    const cases = [
      { variantIndex: 0, id: 'mono-x64', preloader: 'BepInEx.Preloader.dll' },
      { variantIndex: 1, id: 'mono-x86', preloader: 'BepInEx.Preloader.dll' },
      { variantIndex: 2, id: 'il2cpp-x64', preloader: 'BepInEx.Preloader.Core.dll' },
      { variantIndex: 3, id: 'il2cpp-x86', preloader: 'BepInEx.Preloader.Core.dll' },
    ];

    const engine = new AddonLifecycleEngine(fs, { targetPlatform: 'win32' });

    for (const c of cases) {
      const gameDir = `/games/${c.id}`;
      await fs.mkdir(`${gameDir}/BepInEx/config`, { recursive: true });
      await fs.writeFile(`${gameDir}/winhttp.dll`, 'vanilla-winhttp');
      await fs.writeFile(`${gameDir}/BepInEx/config/AutoTranslatorConfig.ini`, 'vanilla-ini');

      await engine.prepareLaunch(gameDir, [
        {
          manifest,
          installDir: '/addons/xunity-autotranslator',
          variantIndex: c.variantIndex,
          settings: {
            endpoint: 'DeepLTranslate',
            targetLanguage: 'en',
            fromLanguage: 'ja',
          },
        },
      ]);

      assert.equal(await fs.readFile(`${gameDir}/winhttp.dll`, 'utf8'), `winhttp-${c.id}`);
      assert.equal(await fs.readFile(`${gameDir}/BepInEx/core/${c.preloader}`, 'utf8'), `preloader-${c.id}`);

      const doorstop = await fs.readFile(`${gameDir}/doorstop_config.ini`, 'utf8');
      assert.ok(doorstop.includes('[General]'));
      assert.ok(doorstop.includes('enabled=true'));
      assert.ok(doorstop.includes(`target_assembly=BepInEx\\core\\${c.preloader}`));
      assert.ok(doorstop.includes('redirect_output_log=true'));

      const renderedIni = (await fs.readFile(`${gameDir}/BepInEx/config/AutoTranslatorConfig.ini`, 'utf8')) as string;
      assert.ok(renderedIni.includes('[Service]'));
      assert.ok(renderedIni.includes('Endpoint=DeepLTranslate'));
      assert.ok(renderedIni.includes('[General]'));
      assert.ok(renderedIni.includes('Language=en'));
      assert.ok(renderedIni.includes('FromLanguage=ja'));
      assert.ok(renderedIni.includes('[Behaviour]'));
      assert.ok(renderedIni.includes('TextGetterCompatibilityMode=True'));

      // User-created translation cache during gameplay
      await fs.mkdir(`${gameDir}/BepInEx/Translation/en/Text`, { recursive: true });
      await fs.writeFile(
        `${gameDir}/BepInEx/Translation/en/Text/_AutoGeneratedTranslations.txt`,
        'こんにちは=Hello'
      );

      await engine.cleanupSession(gameDir);

      // Vanilla files restored, shim files removed, translation cache preserved
      assert.equal(await fs.readFile(`${gameDir}/winhttp.dll`, 'utf8'), 'vanilla-winhttp');
      assert.equal(await fs.readFile(`${gameDir}/BepInEx/config/AutoTranslatorConfig.ini`, 'utf8'), 'vanilla-ini');
      assert.equal(await fs.exists(`${gameDir}/doorstop_config.ini`), false);
      assert.equal(
        await fs.readFile(`${gameDir}/BepInEx/Translation/en/Text/_AutoGeneratedTranslations.txt`, 'utf8'),
        'こんにちは=Hello'
      );
    }
  });

  it('restores pre-existing game files on crash recovery via recoverCrashedSessions', async () => {
    const manifest = makeXUnityManifest();
    const fs = new InMemoryAddonFileSystem();
    await seedXUnityAddonDir(fs, '/addons/xunity-autotranslator');

    const gameDir = '/games/crash-recovery';
    await fs.mkdir(gameDir, { recursive: true });
    await fs.writeFile(`${gameDir}/winhttp.dll`, 'vanilla-winhttp');

    const engine = new AddonLifecycleEngine(fs, { targetPlatform: 'win32' });
    await engine.prepareLaunch(gameDir, [
      {
        manifest,
        installDir: '/addons/xunity-autotranslator',
        variantIndex: 0,
      },
    ]);

    assert.equal(await fs.readFile(`${gameDir}/winhttp.dll`, 'utf8'), 'winhttp-mono-x64');
    assert.equal(await fs.exists(`${gameDir}/${SESSION_FILE_NAME}`), true);

    // Simulate next-launch crash recovery without prior cleanupSession
    await engine.recoverCrashedSessions([gameDir]);

    assert.equal(await fs.readFile(`${gameDir}/winhttp.dll`, 'utf8'), 'vanilla-winhttp');
    assert.equal(await fs.exists(`${gameDir}/${SESSION_FILE_NAME}`), false);
    assert.equal(await fs.exists(`${gameDir}/doorstop_config.ini`), false);
  });
});
