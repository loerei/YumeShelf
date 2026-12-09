/**
 * @yumeshelf/addons — Headless Add-on Core & Runtime Engine
 */

export {
  AddonError,
  ShimFileCollisionError,
  isAddonError,
  type AddonErrorCode,
} from './errors.js';

export {
  InMemoryAddonFileSystem,
  NodeAddonFileSystem,
  type AddonFileStat,
  type IAddonFileSystem,
  type NodeAddonFileSystemOptions,
  type NodeFsOps,
} from './fs-adapter.js';
