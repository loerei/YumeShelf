import type {
  EngineCompatibilityRule,
  EngineCompatibilityRules,
  F95EngineTag,
} from '@yumeshelf/engine';
import type { AddonErrorCode } from './errors.js';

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

export type AddonStrategy = 'launch-args' | 'shim' | 'companion' | 'composite' | 'task';

export type AddonCategory =
  | 'translation'
  | 'utility'
  | 'performance'
  | 'visual'
  | 'audio'
  | 'other';

export interface ShimTemplateSpec {
  readonly source: string;
  readonly target: string;
}

export interface AddonVariantAsset {
  readonly id?: string;
  readonly os?: readonly ('win32' | 'linux' | 'darwin')[];
  readonly arch?: readonly ('x64' | 'arm64' | 'x86')[];
  readonly engineVariant?: string;
  readonly downloadUrl: string;
  readonly sha256: string;
  readonly shimRoot?: string;
  readonly shimFiles?: readonly string[];
  readonly shimTemplates?: readonly ShimTemplateSpec[];
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
}

export type ShimVariantAsset = AddonVariantAsset & {
  readonly shimFiles: readonly string[];
};

export type CompanionVariantAsset = AddonVariantAsset & {
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
};

export type CompositeVariantAsset = AddonVariantAsset & {
  readonly shimFiles?: readonly string[];
  readonly entryPoint?: string;
  readonly companionArgs?: readonly string[];
};

export type AddonTaskRuntime = 'native' | 'node';

export type TaskVariantAsset = AddonVariantAsset & {
  readonly entryPoint?: string;
  readonly runtime?: AddonTaskRuntime;
};

export type AddonActionProgressFormat = 'json-stream' | 'percent' | 'regex';

export interface AddonActionInputField {
  readonly key: string;
  readonly type: 'string' | 'number' | 'boolean' | 'select';
  readonly label: string;
  readonly description?: string;
  readonly default?: string | number | boolean;
  readonly required?: boolean;
  readonly options?: readonly string[];
}

export interface AddonActionSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly argsTemplate: readonly string[];
  readonly inputSchema?: readonly AddonActionInputField[];
  readonly progressFormat?: AddonActionProgressFormat;
  readonly progressRegex?: string;
  readonly mutatesGameFiles?: boolean; // default true
  readonly cancellable?: boolean; // default true
}

export interface AddonTaskBase {
  readonly taskId: string;
  readonly seq: number;
  readonly gameKey: string;
  readonly gameName?: string;
  readonly addonId: string;
  readonly addonName: string;
  readonly actionId: string;
  readonly actionLabel: string;
  readonly mutatesGameFiles: boolean;
  readonly cancellable: boolean;
  readonly createdAt: number;
}

export type AddonTaskRecord =
  | (AddonTaskBase & { readonly status: 'queued' })
  | (AddonTaskBase & {
      readonly status: 'running';
      readonly startedAt: number;
      readonly percent: number | null;
      readonly step: string | null;
      readonly cancelling?: boolean;
    })
  | (AddonTaskBase & {
      readonly status: 'completed';
      readonly startedAt: number;
      readonly finishedAt: number;
    })
  | (AddonTaskBase & {
      readonly status: 'failed';
      readonly startedAt?: number;
      readonly finishedAt: number;
      readonly errorCode?: AddonErrorCode;
      readonly errorMessage: string;
    })
  | (AddonTaskBase & {
      readonly status: 'cancelled';
      readonly startedAt?: number;
      readonly finishedAt: number;
    });

export interface AddonTaskListSnapshot {
  readonly active: (AddonTaskRecord & { readonly status: 'running' }) | null;
  readonly queued: readonly (AddonTaskRecord & { readonly status: 'queued' })[];
  readonly recent: readonly (AddonTaskRecord & {
    readonly status: 'completed' | 'failed' | 'cancelled';
  })[];
}

export type AddonTaskEvent = {
  readonly seq: number;
  readonly task: AddonTaskRecord;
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

export interface AddonCredentialField {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly envVar?: string;
  readonly required?: boolean;
}

export interface ExternalExecutableSpec {
  readonly label: string;
  readonly description?: string;
  readonly allowedFileNames?: readonly string[];
  readonly required?: boolean;
}

export interface AddonManifestBase {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly authorUrl?: string;
  readonly repositoryUrl?: string;
  readonly description: string;
  readonly engineCompatibility: EngineCompatibilityRules;
  readonly category: AddonCategory;
  readonly minAppVersion?: string;
  readonly readmeUrl?: string;
  readonly changelogUrl?: string;
  readonly licenseUrl?: string;
  readonly configSchema?: readonly AddonConfigField[];
  readonly credentialsSchema?: readonly AddonCredentialField[];
  readonly externalExecutable?: ExternalExecutableSpec;
}

export type TaskAddonManifest = AddonManifestBase & {
  readonly strategy: 'task';
  readonly variants?: readonly TaskVariantAsset[];
  readonly actions: readonly AddonActionSpec[];
};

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
      readonly variants?: readonly CompanionVariantAsset[];
    })
  | (AddonManifestBase & {
      readonly strategy: 'composite';
      readonly launchArgs?: readonly string[];
      readonly launchEnv?: Readonly<Record<string, string>>;
      readonly variants: readonly CompositeVariantAsset[];
    })
  | TaskAddonManifest;

export interface InstalledAddonRecord {
  readonly id: string;
  readonly version: string;
  readonly installedAt: string;
  readonly pinned: boolean;
  readonly autoUpdate: boolean;
  readonly selectedVariant?: string;
  readonly installDir?: string;
  readonly externalExecutablePath?: string;
  readonly manifest?: AddonManifest;
}

export interface GameAddonConfig {
  readonly addonId: string;
  readonly enabled: boolean;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
}

export interface AddonCatalogUpdateSummary {
  readonly updatedAddonIds: readonly string[];
  readonly availableAddonIds: readonly string[];
  readonly failedAddonIds: readonly string[];
}
