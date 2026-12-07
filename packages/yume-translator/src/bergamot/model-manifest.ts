export interface BergamotArtifactSpec {
  readonly role: 'model' | 'vocab' | 'srcvocab' | 'trgvocab' | 'lex';
  readonly filename: string;
  readonly url: string; // pinned https:// URL from allowlisted host
  readonly bytes: number;
  readonly sha256: string; // lowercase 64-hex
}

export interface BergamotModelManifestEntry {
  readonly pairId: string; // e.g. 'ja-en', 'zh-en', 'en-vi'
  readonly from: string;
  readonly to: string;
  readonly version: string;
  readonly license: string;
  readonly totalBytes: number;
  readonly artifacts: readonly BergamotArtifactSpec[];
}

export type BergamotRoutePlan =
  | { readonly kind: 'noop' }
  | { readonly kind: 'direct'; readonly pairs: readonly [string] }
  | { readonly kind: 'pivot'; readonly pairs: readonly [string, string] }
  | {
      readonly kind: 'missing';
      readonly requiredPairs: readonly string[];
      readonly missingPairs: readonly string[];
      readonly isPivot: boolean;
    }
  | { readonly kind: 'unsupported'; readonly sourceLang: string; readonly targetLang: string };

export const PAIR_ID_REGEX = /^[a-z]{2,3}-[a-z]{2,3}$/;
export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const SAFE_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const ALLOWED_MODEL_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
  'storage.googleapis.com',
]);

export function isValidPairId(pairId: string): boolean {
  return PAIR_ID_REGEX.test(pairId);
}

export function assertValidPairId(pairId: string): string {
  if (!isValidPairId(pairId)) {
    throw new Error(`Invalid Bergamot model pairId: ${pairId}`);
  }
  return pairId;
}

export function isSafeArtifactFilename(filename: string): boolean {
  if (!SAFE_FILENAME_REGEX.test(filename)) {
    return false;
  }
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return false;
  }
  return true;
}

export function assertSafeArtifactFilename(filename: string): string {
  if (!isSafeArtifactFilename(filename)) {
    throw new Error(`Unsafe Bergamot artifact filename: ${filename}`);
  }
  return filename;
}

export function normalizeLangPrimarySubtag(lang: string): string {
  return lang.trim().toLowerCase().split('-')[0] ?? '';
}

const GCS_BASE_URL =
  'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data';

/**
 * Pinned catalog of verified Mozilla Firefox Translations (Bergamot Marian int8) models.
 * Artifacts are hosted on Mozilla's official Google Cloud Storage bucket (`mozilla/translations` /
 * `mozilla/firefox-translations-models`) under MPL-2.0.
 */
export const BERGAMOT_MODEL_MANIFEST: readonly BergamotModelManifestEntry[] = [
  {
    pairId: 'ja-en',
    from: 'ja',
    to: 'en',
    version: 'cjk_icu_base_U4VUAW3STh-bF0Sr-dX69g',
    license: 'MPL-2.0',
    totalBytes: 48_650_784,
    artifacts: [
      {
        role: 'model',
        filename: 'model.jaen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/ja-en/cjk_icu_base_U4VUAW3STh-bF0Sr-dX69g/exported/model.jaen.intgemm.alphas.bin.gz`,
        bytes: 43_084_737,
        sha256: '483c9ad18e85fd0a8ccb15b305daf7929ee939abd606fdb55a4cacfa89a5be1f',
      },
      {
        role: 'vocab',
        filename: 'vocab.jaen.spm.gz',
        url: `${GCS_BASE_URL}/models/ja-en/cjk_icu_base_U4VUAW3STh-bF0Sr-dX69g/exported/vocab.jaen.spm.gz`,
        bytes: 746_616,
        sha256: '339c8df4205f81e6a192ef2f7d1bbea928c183a2b07878723df895cf23daedac',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.jaen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/ja-en/cjk_icu_base_U4VUAW3STh-bF0Sr-dX69g/exported/lex.50.50.jaen.s2t.bin.gz`,
        bytes: 4_819_431,
        sha256: '266617374a94add490a115f0594c0df18bbb696c94a056b396ddc53e5393dc7b',
      },
    ],
  },
  {
    pairId: 'en-ja',
    from: 'en',
    to: 'ja',
    version: 'llmaat_finetune10M_qe8_f2_ApiGGQIwTKuF9i_k3n9Q2Q',
    license: 'MPL-2.0',
    totalBytes: 36_229_257,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enja.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ja/llmaat_finetune10M_qe8_f2_ApiGGQIwTKuF9i_k3n9Q2Q/exported/model.enja.intgemm.alphas.bin.gz`,
        bytes: 33_052_218,
        sha256: '99fc8fc120189930beadacb2eef4b049d0794ac6132d1266340e457c95730368',
      },
      {
        role: 'srcvocab',
        filename: 'srcvocab.enja.spm.gz',
        url: `${GCS_BASE_URL}/models/en-ja/llmaat_finetune10M_qe8_f2_ApiGGQIwTKuF9i_k3n9Q2Q/exported/srcvocab.enja.spm.gz`,
        bytes: 404_352,
        sha256: '12d8ffc83fc0bb61494d95701f6a298bbad5c999a043d4a48a1c1bd61e092167',
      },
      {
        role: 'trgvocab',
        filename: 'trgvocab.enja.spm.gz',
        url: `${GCS_BASE_URL}/models/en-ja/llmaat_finetune10M_qe8_f2_ApiGGQIwTKuF9i_k3n9Q2Q/exported/trgvocab.enja.spm.gz`,
        bytes: 431_278,
        sha256: 'be7fec234b5fc94616276ee6cca69f3a8cbfa6762fdf278dfc6b11eaf669cc48',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enja.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ja/llmaat_finetune10M_qe8_f2_ApiGGQIwTKuF9i_k3n9Q2Q/exported/lex.50.50.enja.s2t.bin.gz`,
        bytes: 2_341_409,
        sha256: '7966382f7a9ba15993c67721526921d8901caa0f8add56eff04e4bb327d57c11',
      },
    ],
  },
  {
    pairId: 'zh-en',
    from: 'zh',
    to: 'en',
    version: 'cjk_icu_base_LQeOIbF7Sbq3XA8lsRPotw',
    license: 'MPL-2.0',
    totalBytes: 49_932_172,
    artifacts: [
      {
        role: 'model',
        filename: 'model.zhen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/zh-en/cjk_icu_base_LQeOIbF7Sbq3XA8lsRPotw/exported/model.zhen.intgemm.alphas.bin.gz`,
        bytes: 44_369_188,
        sha256: '820f50dc36b1e25c97208fff0470bae7fda62bd6f371c4c4bf94947a9de58497',
      },
      {
        role: 'vocab',
        filename: 'vocab.zhen.spm.gz',
        url: `${GCS_BASE_URL}/models/zh-en/cjk_icu_base_LQeOIbF7Sbq3XA8lsRPotw/exported/vocab.zhen.spm.gz`,
        bytes: 738_862,
        sha256: 'fd0cc08ddcbe480e3be06e6a86cb8aaf75f946263a5d9fc7d2773a197990cfb2',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.zhen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/zh-en/cjk_icu_base_LQeOIbF7Sbq3XA8lsRPotw/exported/lex.50.50.zhen.s2t.bin.gz`,
        bytes: 4_824_122,
        sha256: 'b1bef5f75f5068877afdb2db0eeb670129165976bfa2af4889928f59c264b7b9',
      },
    ],
  },
  {
    pairId: 'en-zh',
    from: 'en',
    to: 'zh',
    version: 'llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g',
    license: 'MPL-2.0',
    totalBytes: 36_745_493,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enzh.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/model.enzh.intgemm.alphas.bin.gz`,
        bytes: 33_375_922,
        sha256: '7f255403b3bb2502f08ac4d5ca397a8a5a13f899d2f2e987a4934e089d241d16',
      },
      {
        role: 'srcvocab',
        filename: 'srcvocab.enzh.spm.gz',
        url: `${GCS_BASE_URL}/models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/srcvocab.enzh.spm.gz`,
        bytes: 407_784,
        sha256: '7846e3c236388390f4e5d321f8413d67f34c1bab5f066165eeb673bfd07607cc',
      },
      {
        role: 'trgvocab',
        filename: 'trgvocab.enzh.spm.gz',
        url: `${GCS_BASE_URL}/models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/trgvocab.enzh.spm.gz`,
        bytes: 425_748,
        sha256: '4d641ce165b1f8478ee2ffb5149d2d46fab3779dc8fa1e9b97f9af1d2206c091',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enzh.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/lex.50.50.enzh.s2t.bin.gz`,
        bytes: 2_536_039,
        sha256: '806f75821c0b838f4a8f4afe5bab3db8289cb7e5187753ba04c3bceadd75687a',
      },
    ],
  },
  {
    pairId: 'en-vi',
    from: 'en',
    to: 'vi',
    version: 'test_prompsit_Ep8JhBQ3QRizDT91JVy8KQ',
    license: 'MPL-2.0',
    totalBytes: 26_890_915,
    artifacts: [
      {
        role: 'model',
        filename: 'model.envi.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-vi/test_prompsit_Ep8JhBQ3QRizDT91JVy8KQ/exported/model.envi.intgemm.alphas.bin.gz`,
        bytes: 24_244_705,
        sha256: '0c0c339e218ca55ee577e4f0f800ba5bd0ad57f76ac940978e95663cf36bbe4a',
      },
      {
        role: 'vocab',
        filename: 'vocab.envi.spm.gz',
        url: `${GCS_BASE_URL}/models/en-vi/test_prompsit_Ep8JhBQ3QRizDT91JVy8KQ/exported/vocab.envi.spm.gz`,
        bytes: 400_183,
        sha256: '497f3de63d59fd9f89bafc5e215e5cc8a308981f49a94de813c8fd0490885e25',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.envi.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-vi/test_prompsit_Ep8JhBQ3QRizDT91JVy8KQ/exported/lex.50.50.envi.s2t.bin.gz`,
        bytes: 2_246_027,
        sha256: '12e8809c89d33dd1052c1619733d84fb7be9f49e5e72102e71fcf9f13c47737a',
      },
    ],
  },
  {
    pairId: 'vi-en',
    from: 'vi',
    to: 'en',
    version: 'spring-2024_Nc0SHbrgQaiFt4_FmKBXOA',
    license: 'MPL-2.0',
    totalBytes: 15_177_910,
    artifacts: [
      {
        role: 'model',
        filename: 'model.vien.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/vi-en/spring-2024_Nc0SHbrgQaiFt4_FmKBXOA/exported/model.vien.intgemm.alphas.bin.gz`,
        bytes: 12_914_609,
        sha256: '30239a051e58cbc0f8e256b46b9234a2a59b714bb09c091897f92786942e9861',
      },
      {
        role: 'vocab',
        filename: 'vocab.vien.spm.gz',
        url: `${GCS_BASE_URL}/models/vi-en/spring-2024_Nc0SHbrgQaiFt4_FmKBXOA/exported/vocab.vien.spm.gz`,
        bytes: 375_643,
        sha256: 'cb532c07aeeb22e22f1319b0cff91659e7e8a8bbfd67b18f1eb513d277368474',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.vien.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/vi-en/spring-2024_Nc0SHbrgQaiFt4_FmKBXOA/exported/lex.50.50.vien.s2t.bin.gz`,
        bytes: 1_887_658,
        sha256: '46a1a63af1fc0828e34ee23a2b2bc3daecf8ea30681a1b21dcb2461c61d1076f',
      },
    ],
  },
  {
    pairId: 'ko-en',
    from: 'ko',
    to: 'en',
    version: 'cjk_icu_base_BnKgBdd0Rzq87oUYN3L9-A',
    license: 'MPL-2.0',
    totalBytes: 48_227_909,
    artifacts: [
      {
        role: 'model',
        filename: 'model.koen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/ko-en/cjk_icu_base_BnKgBdd0Rzq87oUYN3L9-A/exported/model.koen.intgemm.alphas.bin.gz`,
        bytes: 43_140_465,
        sha256: 'ef93436a9acfcb21945379a08ca876b1a3bfa90d03d1040c28b3b03bf701a5bd',
      },
      {
        role: 'vocab',
        filename: 'vocab.koen.spm.gz',
        url: `${GCS_BASE_URL}/models/ko-en/cjk_icu_base_BnKgBdd0Rzq87oUYN3L9-A/exported/vocab.koen.spm.gz`,
        bytes: 706_864,
        sha256: '8b2222617bf1dff2f129dbd5f609e8576c3a57f6ea952111dfb2a6f2da848dd6',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.koen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/ko-en/cjk_icu_base_BnKgBdd0Rzq87oUYN3L9-A/exported/lex.50.50.koen.s2t.bin.gz`,
        bytes: 4_380_580,
        sha256: '18b4ecaf51d3aaaf96468d3132f27b4fd93e14b61ea2dc1450142533855ae0e8',
      },
    ],
  },
  {
    pairId: 'en-ko',
    from: 'en',
    to: 'ko',
    version: 'cjk_hplt2_Fzrv_XPwTs6KVNkktUeuOA',
    license: 'MPL-2.0',
    totalBytes: 49_892_728,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enko.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ko/cjk_hplt2_Fzrv_XPwTs6KVNkktUeuOA/exported/model.enko.intgemm.alphas.bin.gz`,
        bytes: 45_488_445,
        sha256: '582f6dfeb263b3131f59e76155ce625d7147ae7961c271e2df7512a205268318',
      },
      {
        role: 'vocab',
        filename: 'vocab.enko.spm.gz',
        url: `${GCS_BASE_URL}/models/en-ko/cjk_hplt2_Fzrv_XPwTs6KVNkktUeuOA/exported/vocab.enko.spm.gz`,
        bytes: 706_904,
        sha256: '898aaf7e3cb7a2c93f8cb7905f878b87624b1a00ab183f4338e5aa2ff793f203',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enko.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ko/cjk_hplt2_Fzrv_XPwTs6KVNkktUeuOA/exported/lex.50.50.enko.s2t.bin.gz`,
        bytes: 3_697_379,
        sha256: 'edba23122463a94c4c6038ac6ac78ec3ae3655d73c717bc14a92b7a3a285cbe6',
      },
    ],
  },
  {
    pairId: 'de-en',
    from: 'de',
    to: 'en',
    version: 'retrain_hr2_WZOW24i4QJmIib61LeHfwg',
    license: 'MPL-2.0',
    totalBytes: 25_444_292,
    artifacts: [
      {
        role: 'model',
        filename: 'model.deen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/de-en/retrain_hr2_WZOW24i4QJmIib61LeHfwg/exported/model.deen.intgemm.alphas.bin.gz`,
        bytes: 22_403_755,
        sha256: '38b245bcfc23f6d61fd98a187436ea1320a38f41896df411b103df3e83f51681',
      },
      {
        role: 'vocab',
        filename: 'vocab.deen.spm.gz',
        url: `${GCS_BASE_URL}/models/de-en/retrain_hr2_WZOW24i4QJmIib61LeHfwg/exported/vocab.deen.spm.gz`,
        bytes: 413_879,
        sha256: '88dcd7fdbf20dc60837ce837244d0d55b20f7079f2cbd2ba8e63530632028310',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.deen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/de-en/retrain_hr2_WZOW24i4QJmIib61LeHfwg/exported/lex.50.50.deen.s2t.bin.gz`,
        bytes: 2_626_658,
        sha256: '231e9caf62e0e867775d5f4c1f4cfae21e37c70d9bf2bd628fa468aeeb2ba869',
      },
    ],
  },
  {
    pairId: 'en-de',
    from: 'en',
    to: 'de',
    version: 'retrain_hr_fix_names_SCgGhxUPQ2WAECHLRtzrMg',
    license: 'MPL-2.0',
    totalBytes: 25_720_702,
    artifacts: [
      {
        role: 'model',
        filename: 'model.ende.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-de/retrain_hr_fix_names_SCgGhxUPQ2WAECHLRtzrMg/exported/model.ende.intgemm.alphas.bin.gz`,
        bytes: 22_992_073,
        sha256: 'e3a74458faba3ab2752ed8355c5e3979f13395279c8fc1bd3f54a3c2316e4975',
      },
      {
        role: 'vocab',
        filename: 'vocab.ende.spm.gz',
        url: `${GCS_BASE_URL}/models/en-de/retrain_hr_fix_names_SCgGhxUPQ2WAECHLRtzrMg/exported/vocab.ende.spm.gz`,
        bytes: 413_879,
        sha256: '3b2ddbfac73f994f151a8994447d6b3d41ab0d3435da56f79c233f34d03e45c2',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.ende.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-de/retrain_hr_fix_names_SCgGhxUPQ2WAECHLRtzrMg/exported/lex.50.50.ende.s2t.bin.gz`,
        bytes: 2_314_750,
        sha256: '0370d79cda6fed5dfa8f9b2a0009459bd2766893825bb5b8b5114169d18da6c4',
      },
    ],
  },
  {
    pairId: 'fr-en',
    from: 'fr',
    to: 'en',
    version: 'retrain_hr_EFgIftH_RrCyzl5gjemVNg',
    license: 'MPL-2.0',
    totalBytes: 26_234_715,
    artifacts: [
      {
        role: 'model',
        filename: 'model.fren.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/fr-en/retrain_hr_EFgIftH_RrCyzl5gjemVNg/exported/model.fren.intgemm.alphas.bin.gz`,
        bytes: 23_175_075,
        sha256: '06b1eeedd3944260d00a393d12ec7192490c5b7c930b97212faf4d5f5c90a2ee',
      },
      {
        role: 'vocab',
        filename: 'vocab.fren.spm.gz',
        url: `${GCS_BASE_URL}/models/fr-en/retrain_hr_EFgIftH_RrCyzl5gjemVNg/exported/vocab.fren.spm.gz`,
        bytes: 409_706,
        sha256: '8d15b219ffd32327b4cabf0d94a05a4fecb8923a4f386badbcbe5e86ede453a7',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.fren.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/fr-en/retrain_hr_EFgIftH_RrCyzl5gjemVNg/exported/lex.50.50.fren.s2t.bin.gz`,
        bytes: 2_649_934,
        sha256: '395aa7767220e1bcfc085f2b2787ff98005d0075e55451f1e0832885e3d9642a',
      },
    ],
  },
  {
    pairId: 'en-fr',
    from: 'en',
    to: 'fr',
    version: 'retrain_hr_NLIxDbE1TBGyOTI-zwZagw',
    license: 'MPL-2.0',
    totalBytes: 25_752_472,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enfr.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-fr/retrain_hr_NLIxDbE1TBGyOTI-zwZagw/exported/model.enfr.intgemm.alphas.bin.gz`,
        bytes: 23_045_432,
        sha256: '22cdaf3dc9a1da6e5818b5576737182467f3cd97e6fd6f94e4273eb7b56d1e3f',
      },
      {
        role: 'vocab',
        filename: 'vocab.enfr.spm.gz',
        url: `${GCS_BASE_URL}/models/en-fr/retrain_hr_NLIxDbE1TBGyOTI-zwZagw/exported/vocab.enfr.spm.gz`,
        bytes: 409_706,
        sha256: '5dcadaad8191fb4eb7677bce07098a20221dec95976a4db796f3a17cc82b4541',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enfr.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-fr/retrain_hr_NLIxDbE1TBGyOTI-zwZagw/exported/lex.50.50.enfr.s2t.bin.gz`,
        bytes: 2_297_334,
        sha256: '055987f0b585b61c4914fb4469e2392fda0b25d3f7784275974f920e7b631997',
      },
    ],
  },
  {
    pairId: 'es-en',
    from: 'es',
    to: 'en',
    version: 'retrain_hr_HbNjJ60BTwmVTbhfFxuduA',
    license: 'MPL-2.0',
    totalBytes: 26_241_052,
    artifacts: [
      {
        role: 'model',
        filename: 'model.esen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/es-en/retrain_hr_HbNjJ60BTwmVTbhfFxuduA/exported/model.esen.intgemm.alphas.bin.gz`,
        bytes: 23_288_494,
        sha256: '54247f1e057180bca1d404dfd5c12836f65bc96cef7af98e59e55acb8bd093b1',
      },
      {
        role: 'vocab',
        filename: 'vocab.esen.spm.gz',
        url: `${GCS_BASE_URL}/models/es-en/retrain_hr_HbNjJ60BTwmVTbhfFxuduA/exported/vocab.esen.spm.gz`,
        bytes: 409_312,
        sha256: '1658b529b8858cf2e1e8cef2c4e2d69654d77b5f714ac52205864b336dfeb3ee',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.esen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/es-en/retrain_hr_HbNjJ60BTwmVTbhfFxuduA/exported/lex.50.50.esen.s2t.bin.gz`,
        bytes: 2_543_246,
        sha256: '3d7856bfa3b12804bdc80f12fd828fd9062c462113ab73fbf87c5c3b68420813',
      },
    ],
  },
  {
    pairId: 'en-es',
    from: 'en',
    to: 'es',
    version: 'retrain_hr_fix_names_CUAEXUHoQum_cFqh-ZAryw',
    license: 'MPL-2.0',
    totalBytes: 25_373_354,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enes.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-es/retrain_hr_fix_names_CUAEXUHoQum_cFqh-ZAryw/exported/model.enes.intgemm.alphas.bin.gz`,
        bytes: 22_698_792,
        sha256: 'fe4025fde24a4d5f80533cfb7acd53d0eb7f194dfc2d8f427f0d4563cfb6ac06',
      },
      {
        role: 'vocab',
        filename: 'vocab.enes.spm.gz',
        url: `${GCS_BASE_URL}/models/en-es/retrain_hr_fix_names_CUAEXUHoQum_cFqh-ZAryw/exported/vocab.enes.spm.gz`,
        bytes: 409_312,
        sha256: 'ae2760c04bc6eb5362b16e5c2f145c376bb04bac421c33ba3c0766805e6f03b3',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enes.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-es/retrain_hr_fix_names_CUAEXUHoQum_cFqh-ZAryw/exported/lex.50.50.enes.s2t.bin.gz`,
        bytes: 2_265_250,
        sha256: '37a067966f28ff0ba430fddb7412bc5b07afa2cd2fd5a46d9ad74045a1a06380',
      },
    ],
  },
  {
    pairId: 'ru-en',
    from: 'ru',
    to: 'en',
    version: 'next26_RSpwfHrcSUC_rKTnhOEXzw',
    license: 'MPL-2.0',
    totalBytes: 25_387_047,
    artifacts: [
      {
        role: 'model',
        filename: 'model.ruen.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/ru-en/next26_RSpwfHrcSUC_rKTnhOEXzw/exported/model.ruen.intgemm.alphas.bin.gz`,
        bytes: 22_805_722,
        sha256: '1dc70ffc7dce84d46ad13b8c1908c46f0dfbf4e2ed1daaffb8b8b04315e00aa3',
      },
      {
        role: 'vocab',
        filename: 'vocab.ruen.spm.gz',
        url: `${GCS_BASE_URL}/models/ru-en/next26_RSpwfHrcSUC_rKTnhOEXzw/exported/vocab.ruen.spm.gz`,
        bytes: 441_622,
        sha256: '20f7d8032b12a7c1bba99784fca60ccf1d49e782f3cad8791e8cf0c2063b334c',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.ruen.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/ru-en/next26_RSpwfHrcSUC_rKTnhOEXzw/exported/lex.50.50.ruen.s2t.bin.gz`,
        bytes: 2_139_703,
        sha256: '012674431e3a248e5f647e88e254331eca37f661960ea82ceb93dab78850ccd8',
      },
    ],
  },
  {
    pairId: 'en-ru',
    from: 'en',
    to: 'ru',
    version: 'student_base_AYqN3ysXRp2EGkEqeaA5Rg',
    license: 'MPL-2.0',
    totalBytes: 32_465_951,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enru.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ru/student_base_AYqN3ysXRp2EGkEqeaA5Rg/exported/model.enru.intgemm.alphas.bin.gz`,
        bytes: 30_698_731,
        sha256: '3c6e3ffd275c96a220ae28ddb55b8c2b86b44ffecc1eeb6c8195c1536de4ac74',
      },
      {
        role: 'vocab',
        filename: 'vocab.enru.spm.gz',
        url: `${GCS_BASE_URL}/models/en-ru/student_base_AYqN3ysXRp2EGkEqeaA5Rg/exported/vocab.enru.spm.gz`,
        bytes: 419_005,
        sha256: '07ed9055319f2adc50a16bc7e636fe1547ab745eb986e40b6384956dc1fc6cfd',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enru.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-ru/student_base_AYqN3ysXRp2EGkEqeaA5Rg/exported/lex.50.50.enru.s2t.bin.gz`,
        bytes: 1_348_215,
        sha256: '6f00f5d955b8b259cb4a78e5badf0958e5fef3ce153fd77a6dea0324518bb1b8',
      },
    ],
  },
  {
    pairId: 'pt-en',
    from: 'pt',
    to: 'en',
    version: 'retrain_hr_drxrs5bGSsOWvfK9lyZISw',
    license: 'MPL-2.0',
    totalBytes: 25_596_942,
    artifacts: [
      {
        role: 'model',
        filename: 'model.pten.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/pt-en/retrain_hr_drxrs5bGSsOWvfK9lyZISw/exported/model.pten.intgemm.alphas.bin.gz`,
        bytes: 22_700_409,
        sha256: 'f2d2bb46d452cef561d35504bd198fa6c6ffc47187ee987406a2ac05d9c3935f',
      },
      {
        role: 'vocab',
        filename: 'vocab.pten.spm.gz',
        url: `${GCS_BASE_URL}/models/pt-en/retrain_hr_drxrs5bGSsOWvfK9lyZISw/exported/vocab.pten.spm.gz`,
        bytes: 408_686,
        sha256: '28c9eb4fb13f8eb661f6bb098560a1bf368d25ff890275028ea9d4f3f97b0416',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.pten.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/pt-en/retrain_hr_drxrs5bGSsOWvfK9lyZISw/exported/lex.50.50.pten.s2t.bin.gz`,
        bytes: 2_487_847,
        sha256: 'b31185389533a97177cbf68ea756b78bfbaa24d31a865d72c6ed203fa414b2f6',
      },
    ],
  },
  {
    pairId: 'en-pt',
    from: 'en',
    to: 'pt',
    version: 'retrain_hr_fix_names_Vnb0RUXTTd67hR-oLHM3eg',
    license: 'MPL-2.0',
    totalBytes: 25_866_313,
    artifacts: [
      {
        role: 'model',
        filename: 'model.enpt.intgemm.alphas.bin.gz',
        url: `${GCS_BASE_URL}/models/en-pt/retrain_hr_fix_names_Vnb0RUXTTd67hR-oLHM3eg/exported/model.enpt.intgemm.alphas.bin.gz`,
        bytes: 23_340_019,
        sha256: 'afb5ae08a2e40b622cd191584cca1df00721fea43de85cec74191fc180370f08',
      },
      {
        role: 'vocab',
        filename: 'vocab.enpt.spm.gz',
        url: `${GCS_BASE_URL}/models/en-pt/retrain_hr_fix_names_Vnb0RUXTTd67hR-oLHM3eg/exported/vocab.enpt.spm.gz`,
        bytes: 408_686,
        sha256: 'c2fbaf26f10563c77fa95cca465ad3666f61dd08bfaef5bb170abd582901f389',
      },
      {
        role: 'lex',
        filename: 'lex.50.50.enpt.s2t.bin.gz',
        url: `${GCS_BASE_URL}/models/en-pt/retrain_hr_fix_names_Vnb0RUXTTd67hR-oLHM3eg/exported/lex.50.50.enpt.s2t.bin.gz`,
        bytes: 2_117_608,
        sha256: '265cff4ca31d3fc95628181de98cf668868b44903d69680284dc456aa4191545',
      },
    ],
  },
] as const;

export function getBergamotManifestEntry(
  pairId: string,
  manifest: readonly BergamotModelManifestEntry[] = BERGAMOT_MODEL_MANIFEST
): BergamotModelManifestEntry | undefined {
  return manifest.find((entry) => entry.pairId === pairId);
}

export function planBergamotRoute(
  sourceLang: string,
  targetLang: string,
  installedPairIds: ReadonlySet<string> | readonly string[],
  manifest: readonly BergamotModelManifestEntry[] = BERGAMOT_MODEL_MANIFEST
): BergamotRoutePlan {
  const src = normalizeLangPrimarySubtag(sourceLang);
  const tgt = normalizeLangPrimarySubtag(targetLang);

  if (!src || !tgt) {
    return { kind: 'unsupported', sourceLang, targetLang };
  }
  if (src === tgt) {
    return { kind: 'noop' };
  }

  const installedSet: ReadonlySet<string> =
    installedPairIds instanceof Set ? installedPairIds : new Set(installedPairIds);
  const manifestIds = new Set(manifest.map((entry) => entry.pairId));

  const directPairId = `${src}-${tgt}`;
  if (installedSet.has(directPairId)) {
    return { kind: 'direct', pairs: [directPairId] };
  }

  const canPivotViaEnglish = src !== 'en' && tgt !== 'en' && src !== tgt;
  const pivotFirst = `${src}-en`;
  const pivotSecond = `en-${tgt}`;

  if (canPivotViaEnglish && installedSet.has(pivotFirst) && installedSet.has(pivotSecond)) {
    return { kind: 'pivot', pairs: [pivotFirst, pivotSecond] };
  }

  if (manifestIds.has(directPairId)) {
    return {
      kind: 'missing',
      requiredPairs: [directPairId],
      missingPairs: [directPairId],
      isPivot: false,
    };
  }

  if (canPivotViaEnglish && manifestIds.has(pivotFirst) && manifestIds.has(pivotSecond)) {
    const requiredPairs = [pivotFirst, pivotSecond];
    const missingPairs = requiredPairs.filter((pairId) => !installedSet.has(pairId));
    return {
      kind: 'missing',
      requiredPairs,
      missingPairs,
      isPivot: true,
    };
  }

  return { kind: 'unsupported', sourceLang, targetLang };
}
