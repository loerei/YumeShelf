import { compareSemver } from './manifest-parser.js';
import type {
  AddonCatalogUpdateSummary,
  AddonManifest,
  InstalledAddonRecord,
} from './types.js';

export const DEFAULT_AUTO_UPDATE_CONCURRENCY = 3;

export interface AddonUpdateCandidate {
  readonly addonId: string;
  readonly manifest: AddonManifest;
}

export interface AddonUpdatePlan {
  readonly autoUpdateCandidates: readonly AddonUpdateCandidate[];
  readonly availableAddonIds: readonly string[];
}

export interface PlanAddonUpdatesOptions {
  readonly installed: readonly InstalledAddonRecord[];
  readonly catalog: readonly AddonManifest[];
  readonly appVersion: string;
  readonly isAddonBlocked?: (addonId: string) => boolean | Promise<boolean>;
  readonly signal?: AbortSignal;
}

export interface ExecuteAddonUpdatesOptions extends PlanAddonUpdatesOptions {
  readonly concurrency?: number;
  readonly applyUpdate: (candidate: AddonUpdateCandidate) => Promise<boolean | void>;
  readonly onUpdateError?: (candidate: AddonUpdateCandidate, error: unknown) => void;
}

/**
 * Partition installed add-ons with compatible catalog upgrades into
 * auto-update candidates and manual/deferred available updates.
 */
export async function planAddonUpdates(
  options: PlanAddonUpdatesOptions
): Promise<AddonUpdatePlan> {
  const catalogById = new Map(options.catalog.map((item) => [item.id, item]));
  const autoUpdateCandidates: AddonUpdateCandidate[] = [];
  const availableAddonIds: string[] = [];

  for (const inst of options.installed) {
    if (options.signal?.aborted) {
      break;
    }
    const remote = catalogById.get(inst.id);
    if (!remote) {
      continue;
    }
    if (compareSemver(remote.version, inst.version) <= 0) {
      continue;
    }
    if (
      remote.minAppVersion &&
      options.appVersion &&
      compareSemver(options.appVersion, remote.minAppVersion) < 0
    ) {
      continue;
    }
    if (!inst.autoUpdate) {
      availableAddonIds.push(inst.id);
      continue;
    }
    if (options.isAddonBlocked && (await options.isAddonBlocked(inst.id))) {
      availableAddonIds.push(inst.id);
      continue;
    }
    autoUpdateCandidates.push({ addonId: inst.id, manifest: remote });
  }

  return {
    autoUpdateCandidates,
    availableAddonIds,
  };
}

/**
 * Plan and execute bounded auto-updates, returning exact per-ID outcomes.
 */
export async function executePlannedAddonUpdates(
  options: ExecuteAddonUpdatesOptions
): Promise<AddonCatalogUpdateSummary> {
  const batchSize = options.concurrency ?? DEFAULT_AUTO_UPDATE_CONCURRENCY;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError(
      `concurrency must be a positive integer (got ${String(options.concurrency)})`
    );
  }

  const plan = await planAddonUpdates(options);
  const updatedAddonIds: string[] = [];
  const failedAddonIds: string[] = [];
  const remainingAvailable = [...plan.availableAddonIds];

  for (let i = 0; i < plan.autoUpdateCandidates.length; i += batchSize) {
    if (options.signal?.aborted) {
      for (let j = i; j < plan.autoUpdateCandidates.length; j++) {
        remainingAvailable.push(plan.autoUpdateCandidates[j]!.addonId);
      }
      break;
    }
    const batch = plan.autoUpdateCandidates.slice(i, i + batchSize);
    await Promise.allSettled(
      batch.map(async (candidate) => {
        try {
          const applied = await options.applyUpdate(candidate);
          if (applied === false) {
            remainingAvailable.push(candidate.addonId);
          } else {
            updatedAddonIds.push(candidate.addonId);
          }
        } catch (err) {
          failedAddonIds.push(candidate.addonId);
          remainingAvailable.push(candidate.addonId);
          options.onUpdateError?.(candidate, err);
        }
      })
    );
  }

  return {
    updatedAddonIds,
    availableAddonIds: remainingAvailable,
    failedAddonIds,
  };
}
