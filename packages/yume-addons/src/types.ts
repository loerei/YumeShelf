import type {
  EngineCompatibilityRule,
  EngineCompatibilityRules,
  F95EngineTag,
} from '@yumeshelf/engine';

export type { EngineCompatibilityRule, EngineCompatibilityRules, F95EngineTag };

export interface AddonLogger {
  debug?(message: string, meta?: Readonly<Record<string, unknown>>): void;
  info?(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn?(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error?(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

export const NOOP_LOGGER: AddonLogger = Object.freeze({});

export function safeLog(
  logger: AddonLogger | undefined,
  level: keyof AddonLogger,
  message: string,
  getMeta?: () => Readonly<Record<string, unknown>>
): void {
  if (!logger || logger === NOOP_LOGGER) {
    return;
  }
  const fn = logger[level];
  if (typeof fn !== 'function') {
    return;
  }
  try {
    const meta = getMeta ? getMeta() : undefined;
    fn.call(logger, message, meta);
  } catch {
    // Logger failures must never crash domain logic
  }
}

export type AddonStrategy = 'launch-args' | 'shim' | 'companion' | 'composite';

export type AddonCategory =
  | 'translation'
  | 'utility'
  | 'performance'
  | 'visual'
  | 'audio'
  | 'other';

export interface AddonVariantAsset {
  readonly id?: string;
  readonly os?: readonly ('win32' | 'linux' | 'darwin')[];
  readonly arch?: readonly ('x64' | 'arm64' | 'x86')[];
  readonly engineVariant?: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly shimFiles?: readonly string[];
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
}

export type ShimVariantAsset = AddonVariantAsset & {
  readonly shimFiles: readonly string[];
};

export type CompanionVariantAsset = AddonVariantAsset & {
  readonly entryPoint: string;
  readonly companionArgs?: readonly string[];
};

export type CompositeVariantAsset = AddonVariantAsset & {
  readonly shimFiles?: readonly string[];
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
};

export interface AddonConfigField {
  readonly key: string;
  readonly type: 'string' | 'number' | 'boolean' | 'select';
  readonly label: string;
  readonly description?: string;
  readonly default?: string | number | boolean;
  readonly required?: boolean;
  readonly options?: readonly string[];
}

export interface AddonManifestBase {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description: string;
  readonly engineCompatibility: EngineCompatibilityRules;
  readonly category: AddonCategory;
  readonly minAppVersion?: string;
  readonly readmeUrl?: string;
  readonly changelogUrl?: string;
  readonly configSchema?: readonly AddonConfigField[];
}

export type AddonManifest =
  | (AddonManifestBase & {
      readonly strategy: 'launch-args';
      readonly launchArgs?: readonly string[];
      readonly launchEnv?: Readonly<Record<string, string>>;
      readonly variants?: readonly AddonVariantAsset[];
    })
  | (AddonManifestBase & {
      readonly strategy: 'shim';
      readonly variants: readonly ShimVariantAsset[];
    })
  | (AddonManifestBase & {
      readonly strategy: 'companion';
      readonly variants: readonly CompanionVariantAsset[];
    })
  | (AddonManifestBase & {
      readonly strategy: 'composite';
      readonly launchArgs?: readonly string[];
      readonly launchEnv?: Readonly<Record<string, string>>;
      readonly variants: readonly CompositeVariantAsset[];
    });

export interface InstalledAddonRecord {
  readonly id: string;
  readonly version: string;
  readonly installedAt: string;
  readonly pinned: boolean;
  readonly autoUpdate: boolean;
  readonly selectedVariant?: string;
  readonly installDir?: string;
  readonly manifest?: AddonManifest;
}

export interface GameAddonConfig {
  readonly addonId: string;
  readonly enabled: boolean;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
}
