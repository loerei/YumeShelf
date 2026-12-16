import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { dirnameCrossPlatform, toPosixPath } from './path-utils.js';

export interface AddonFileStat {
  size: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  mtimeMs?: number;
}

export interface IAddonFileSystem {
  readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Buffer>;
  readRange(filePath: string, offset: number, length: number): Promise<Buffer>;
  createReadStream(filePath: string, options?: { start?: number; end?: number }): Readable;
  writeFile(filePath: string, data: string | Buffer): Promise<void>;
  writeFileAtomic(filePath: string, data: string | Buffer): Promise<void>;
  createWriteStream(filePath: string): Writable;
  stat(filePath: string): Promise<AddonFileStat>;
  lstat(filePath: string): Promise<AddonFileStat>;
  realpath(filePath: string): Promise<string>;
  readdir(dirPath: string): Promise<string[]>;
  mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void>;
  copyFile(src: string, dest: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  rmdir(dirPath: string): Promise<void>;
  rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  exists(targetPath: string): Promise<boolean>;
  getAvailableBytes?(dirPath: string): Promise<number | null>;
}

export type NodeFsOps = Pick<
  typeof fsPromises,
  | 'open'
  | 'readFile'
  | 'writeFile'
  | 'stat'
  | 'lstat'
  | 'realpath'
  | 'readdir'
  | 'mkdir'
  | 'copyFile'
  | 'rename'
  | 'unlink'
  | 'rmdir'
  | 'rm'
  | 'access'
> & {
  statfs?: typeof fsPromises.statfs;
};

export interface NodeAddonFileSystemOptions {
  readonly fsOps?: Partial<NodeFsOps>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200] as const;
const TRANSIENT_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

export class NodeAddonFileSystem implements IAddonFileSystem {
  private readonly fsOps: NodeFsOps;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options?: NodeAddonFileSystemOptions) {
    this.fsOps = {
      open: fsPromises.open,
      readFile: fsPromises.readFile,
      writeFile: fsPromises.writeFile,
      stat: fsPromises.stat,
      lstat: fsPromises.lstat,
      realpath: fsPromises.realpath,
      readdir: fsPromises.readdir,
      mkdir: fsPromises.mkdir,
      copyFile: fsPromises.copyFile,
      rename: fsPromises.rename,
      unlink: fsPromises.unlink,
      rmdir: fsPromises.rmdir,
      rm: fsPromises.rm,
      access: fsPromises.access,
      statfs: fsPromises.statfs,
      ...options?.fsOps,
    };
    this.sleepFn = options?.sleepFn ?? defaultSleep;
  }

  async readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    if (encoding) {
      return this.fsOps.readFile(filePath, { encoding });
    }
    return this.fsOps.readFile(filePath);
  }

  async readRange(filePath: string, offset: number, length: number): Promise<Buffer> {
    const handle = await this.fsOps.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.max(0, length));
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  createReadStream(filePath: string, options?: { start?: number; end?: number }): Readable {
    return fs.createReadStream(filePath, options);
  }

  async writeFile(filePath: string, data: string | Buffer): Promise<void> {
    await this.fsOps.writeFile(filePath, data);
  }

  async writeFileAtomic(filePath: string, data: string | Buffer): Promise<void> {
    const dir = path.dirname(filePath);
    const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
    let handle: fsPromises.FileHandle | undefined;

    try {
      handle = await this.fsOps.open(tmpPath, 'w');
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = undefined;

      let lastErr: unknown;
      for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
        try {
          await this.fsOps.rename(tmpPath, filePath);
          return;
        } catch (err) {
          lastErr = err;
          const code = getErrorCode(err);
          if (!code || !TRANSIENT_RENAME_CODES.has(code) || attempt === RENAME_RETRY_DELAYS_MS.length) {
            throw err;
          }
          await this.sleepFn(RENAME_RETRY_DELAYS_MS[attempt]);
        }
      }
      throw lastErr;
    } catch (err) {
      if (handle !== undefined) {
        await handle.close().catch(() => {});
      }
      await this.fsOps.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  createWriteStream(filePath: string): Writable {
    return fs.createWriteStream(filePath);
  }

  async stat(filePath: string): Promise<AddonFileStat> {
    return this.fsOps.stat(filePath);
  }

  async lstat(filePath: string): Promise<AddonFileStat> {
    return this.fsOps.lstat(filePath);
  }

  async realpath(filePath: string): Promise<string> {
    return this.fsOps.realpath(filePath);
  }

  async readdir(dirPath: string): Promise<string[]> {
    return this.fsOps.readdir(dirPath);
  }

  async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void> {
    await this.fsOps.mkdir(dirPath, options);
  }

  async copyFile(src: string, dest: string): Promise<void> {
    await this.fsOps.copyFile(src, dest);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.fsOps.rename(oldPath, newPath);
  }

  async unlink(filePath: string): Promise<void> {
    await this.fsOps.unlink(filePath);
  }

  async rmdir(dirPath: string): Promise<void> {
    await this.fsOps.rmdir(dirPath);
  }

  async rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    await this.fsOps.rm(targetPath, options);
  }

  async exists(targetPath: string): Promise<boolean> {
    try {
      await this.fsOps.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async getAvailableBytes(dirPath: string): Promise<number | null> {
    if (typeof this.fsOps.statfs !== 'function') return null;
    let current = toPosixPath(dirPath);
    while (true) {
      try {
        const stats = await this.fsOps.statfs(current);
        const available = Number(stats.bavail) * Number(stats.bsize);
        return Number.isFinite(available) && available >= 0 ? available : null;
      } catch (err) {
        const code = getErrorCode(err);
        if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP') {
          return null;
        }
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          const parent = dirnameCrossPlatform(current);
          if (parent === current) return null;
          current = parent;
          continue;
        }
        throw err;
      }
    }
  }
}

type InMemoryNode =
  | { kind: 'file'; data: Buffer; mtimeMs: number }
  | { kind: 'dir'; mtimeMs: number }
  | { kind: 'symlink'; target: string; mtimeMs: number };

function makeFsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: ${message}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function normalizeMemPath(input: string): string {
  const posix = input.replace(/\\/g, '/');
  const driveMatch = /^([a-zA-Z]:)(\/.*)?$/.exec(posix);
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase();
    const rest = path.posix.normalize(driveMatch[2] ?? '/');
    const cleanRest = rest.length > 1 && rest.endsWith('/') ? rest.slice(0, -1) : rest;
    return `${drive}${cleanRest}`;
  }
  const normalized = path.posix.normalize(posix.startsWith('/') ? posix : `/${posix}`);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

function dirnameMemPath(normalized: string): string {
  const driveMatch = /^([a-zA-Z]:)(\/.*)$/.exec(normalized);
  if (driveMatch) {
    const parent = path.posix.dirname(driveMatch[2]);
    return `${driveMatch[1]}${parent}`;
  }
  return path.posix.dirname(normalized);
}

function makeStat(node: InMemoryNode): AddonFileStat {
  return {
    size: node.kind === 'file' ? node.data.length : 0,
    isDirectory: () => node.kind === 'dir',
    isFile: () => node.kind === 'file',
    isSymbolicLink: () => node.kind === 'symlink',
    mtimeMs: node.mtimeMs,
  };
}

export interface InMemoryAddonFileSystemOptions {
  readonly availableBytes?: number | null;
}

export class InMemoryAddonFileSystem implements IAddonFileSystem {
  private readonly nodes = new Map<string, InMemoryNode>();
  public availableBytes: number | null;

  constructor(options?: InMemoryAddonFileSystemOptions) {
    this.nodes.set('/', { kind: 'dir', mtimeMs: Date.now() });
    this.availableBytes = options?.availableBytes ?? null;
  }

  async getAvailableBytes(_dirPath: string): Promise<number | null> {
    return this.availableBytes;
  }

  private ensureParentDir(normalizedPath: string): void {
    const parent = dirnameMemPath(normalizedPath);
    if (parent === normalizedPath) return;
    const node = this.nodes.get(parent);
    if (!node || node.kind !== 'dir') {
      throw makeFsError('ENOENT', `no such directory: ${parent}`);
    }
  }

  private ensureRootFor(normalizedPath: string): void {
    const driveMatch = /^([a-zA-Z]:)\//.exec(normalizedPath);
    if (driveMatch) {
      const root = `${driveMatch[1]}/`;
      if (!this.nodes.has(root)) {
        this.nodes.set(root, { kind: 'dir', mtimeMs: Date.now() });
      }
    }
  }

  private resolveSymlinks(targetPath: string, followFinal: boolean): string {
    const normalized = normalizeMemPath(targetPath);
    this.ensureRootFor(normalized);
    const driveMatch = /^([a-zA-Z]:)(\/.*)$/.exec(normalized);
    const root = driveMatch ? `${driveMatch[1]}/` : '/';
    const rel = driveMatch ? driveMatch[2].slice(1) : normalized.slice(1);
    const parts = rel === '' ? [] : rel.split('/');

    let current = root;
    let symlinkCount = 0;
    const queue = [...parts];

    while (queue.length > 0) {
      const segment = queue.shift()!;
      const next = current.endsWith('/') ? `${current}${segment}` : `${current}/${segment}`;
      const isLast = queue.length === 0;
      const node = this.nodes.get(next);

      if (node && node.kind === 'symlink' && (!isLast || followFinal)) {
        symlinkCount++;
        if (symlinkCount > 40) {
          throw makeFsError('ELOOP', `too many symbolic links: ${targetPath}`);
        }
        const resolvedTarget = node.target.startsWith('/') || /^[a-zA-Z]:/.test(node.target)
          ? normalizeMemPath(node.target)
          : normalizeMemPath(`${current}/${node.target}`);
        const targetDrive = /^([a-zA-Z]:)(\/.*)$/.exec(resolvedTarget);
        current = targetDrive ? `${targetDrive[1]}/` : '/';
        const targetRel = targetDrive ? targetDrive[2].slice(1) : resolvedTarget.slice(1);
        const targetParts = targetRel === '' ? [] : targetRel.split('/');
        queue.unshift(...targetParts);
      } else {
        current = next;
      }
    }

    return current;
  }

  addSymlink(linkPath: string, targetPath: string): void {
    const normalized = normalizeMemPath(linkPath);
    this.ensureRootFor(normalized);
    const parent = dirnameMemPath(normalized);
    if (!this.nodes.has(parent)) {
      this.mkdirSyncInternal(parent);
    }
    this.nodes.set(normalized, {
      kind: 'symlink',
      target: targetPath.replace(/\\/g, '/'),
      mtimeMs: Date.now(),
    });
  }

  private mkdirSyncInternal(dirPath: string): void {
    const normalized = normalizeMemPath(dirPath);
    this.ensureRootFor(normalized);
    const driveMatch = /^([a-zA-Z]:)(\/.*)$/.exec(normalized);
    const root = driveMatch ? `${driveMatch[1]}/` : '/';
    const rel = driveMatch ? driveMatch[2].slice(1) : normalized.slice(1);
    const parts = rel === '' ? [] : rel.split('/');
    let current = root;
    for (const part of parts) {
      current = current.endsWith('/') ? `${current}${part}` : `${current}/${part}`;
      if (!this.nodes.has(current)) {
        this.nodes.set(current, { kind: 'dir', mtimeMs: Date.now() });
      }
    }
  }

  private listDirectChildren(dirPath: string): string[] {
    const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
    const children: string[] = [];
    for (const key of this.nodes.keys()) {
      if (key === dirPath || !key.startsWith(prefix)) continue;
      const remainder = key.slice(prefix.length);
      if (remainder.length > 0 && !remainder.includes('/')) {
        children.push(remainder);
      }
    }
    return children.sort();
  }

  async readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    const resolved = this.resolveSymlinks(filePath, true);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such file: ${filePath}`);
    if (node.kind !== 'file') throw makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`);
    return encoding ? node.data.toString(encoding) : Buffer.from(node.data);
  }

  async readRange(filePath: string, offset: number, length: number): Promise<Buffer> {
    const resolved = this.resolveSymlinks(filePath, true);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such file: ${filePath}`);
    if (node.kind !== 'file') throw makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`);
    return Buffer.from(node.data.subarray(offset, offset + length));
  }

  createReadStream(filePath: string, options?: { start?: number; end?: number }): Readable {
    const resolved = this.resolveSymlinks(filePath, true);
    const node = this.nodes.get(resolved);
    if (!node) {
      const stream = new Readable({ read() {} });
      queueMicrotask(() => stream.destroy(makeFsError('ENOENT', `no such file: ${filePath}`)));
      return stream;
    }
    if (node.kind !== 'file') {
      const stream = new Readable({ read() {} });
      queueMicrotask(() => stream.destroy(makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`)));
      return stream;
    }
    const start = options?.start ?? 0;
    const end = options?.end !== undefined ? options.end + 1 : node.data.length;
    const slice = start < end ? Buffer.from(node.data.subarray(start, end)) : Buffer.alloc(0);
    return Readable.from(slice.length > 0 ? [slice] : []);
  }

  async writeFile(filePath: string, data: string | Buffer): Promise<void> {
    const resolved = this.resolveSymlinks(filePath, false);
    this.ensureRootFor(resolved);
    this.ensureParentDir(resolved);
    const existing = this.nodes.get(resolved);
    if (existing && existing.kind === 'dir') {
      throw makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`);
    }
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    this.nodes.set(resolved, { kind: 'file', data: buf, mtimeMs: Date.now() });
  }

  async writeFileAtomic(filePath: string, data: string | Buffer): Promise<void> {
    await this.writeFile(filePath, data);
  }

  createWriteStream(filePath: string): Writable {
    const chunks: Buffer[] = [];
    let aborted = false;
    const self = this;

    const stream = new Writable({
      write(chunk, encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), encoding));
        callback();
      },
      final(callback) {
        if (aborted) {
          callback();
          return;
        }
        try {
          const resolved = self.resolveSymlinks(filePath, false);
          self.ensureRootFor(resolved);
          self.ensureParentDir(resolved);
          const existing = self.nodes.get(resolved);
          if (existing && existing.kind === 'dir') {
            callback(makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`));
            return;
          }
          self.nodes.set(resolved, { kind: 'file', data: Buffer.concat(chunks), mtimeMs: Date.now() });
          callback();
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
      destroy(err, callback) {
        if (err) {
          aborted = true;
          chunks.length = 0;
        }
        callback(err);
      },
    });

    return stream;
  }

  async stat(filePath: string): Promise<AddonFileStat> {
    const resolved = this.resolveSymlinks(filePath, true);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such file or directory: ${filePath}`);
    return makeStat(node);
  }

  async lstat(filePath: string): Promise<AddonFileStat> {
    const resolved = this.resolveSymlinks(filePath, false);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such file or directory: ${filePath}`);
    return makeStat(node);
  }

  async realpath(filePath: string): Promise<string> {
    const resolved = this.resolveSymlinks(filePath, true);
    if (!this.nodes.has(resolved)) {
      throw makeFsError('ENOENT', `no such file or directory: ${filePath}`);
    }
    return resolved;
  }

  async readdir(dirPath: string): Promise<string[]> {
    const resolved = this.resolveSymlinks(dirPath, true);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such directory: ${dirPath}`);
    if (node.kind !== 'dir') throw makeFsError('ENOTDIR', `not a directory: ${dirPath}`);
    return this.listDirectChildren(resolved);
  }

  async mkdir(dirPath: string, options?: { recursive?: boolean }): Promise<void> {
    const normalized = normalizeMemPath(dirPath);
    this.ensureRootFor(normalized);
    if (options?.recursive) {
      this.mkdirSyncInternal(normalized);
      return;
    }
    this.ensureParentDir(normalized);
    if (this.nodes.has(normalized)) {
      throw makeFsError('EEXIST', `file already exists: ${dirPath}`);
    }
    this.nodes.set(normalized, { kind: 'dir', mtimeMs: Date.now() });
  }

  async copyFile(src: string, dest: string): Promise<void> {
    const data = await this.readFile(src);
    await this.writeFile(dest, data);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const src = this.resolveSymlinks(oldPath, false);
    const dst = this.resolveSymlinks(newPath, false);
    const srcNode = this.nodes.get(src);
    if (!srcNode) throw makeFsError('ENOENT', `no such file or directory: ${oldPath}`);
    this.ensureRootFor(dst);
    this.ensureParentDir(dst);

    const dstNode = this.nodes.get(dst);
    if (srcNode.kind === 'dir' && dstNode) {
      if (dstNode.kind !== 'dir') {
        throw makeFsError('ENOTDIR', `cannot rename directory over non-directory: ${newPath}`);
      }
      if (this.listDirectChildren(dst).length > 0) {
        throw makeFsError('ENOTEMPTY', `directory not empty: ${newPath}`);
      }
    }

    if (srcNode.kind === 'dir') {
      const prefix = src.endsWith('/') ? src : `${src}/`;
      const moves: Array<[string, InMemoryNode]> = [];
      for (const [key, value] of this.nodes.entries()) {
        if (key === src) {
          moves.push([dst, value]);
        } else if (key.startsWith(prefix)) {
          moves.push([`${dst}/${key.slice(prefix.length)}`, value]);
        }
      }
      for (const key of [...this.nodes.keys()]) {
        if (key === src || key.startsWith(prefix)) {
          this.nodes.delete(key);
        }
      }
      for (const [key, value] of moves) {
        this.nodes.set(key, value);
      }
    } else {
      this.nodes.delete(src);
      this.nodes.set(dst, srcNode);
    }
  }

  async unlink(filePath: string): Promise<void> {
    const resolved = this.resolveSymlinks(filePath, false);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such file: ${filePath}`);
    if (node.kind === 'dir') throw makeFsError('EISDIR', `illegal operation on a directory: ${filePath}`);
    this.nodes.delete(resolved);
  }

  async rmdir(dirPath: string): Promise<void> {
    const resolved = this.resolveSymlinks(dirPath, false);
    const node = this.nodes.get(resolved);
    if (!node) throw makeFsError('ENOENT', `no such directory: ${dirPath}`);
    if (node.kind !== 'dir') throw makeFsError('ENOTDIR', `not a directory: ${dirPath}`);
    if (this.listDirectChildren(resolved).length > 0) {
      throw makeFsError('ENOTEMPTY', `directory not empty: ${dirPath}`);
    }
    this.nodes.delete(resolved);
  }

  async rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    const resolved = this.resolveSymlinks(targetPath, false);
    const node = this.nodes.get(resolved);
    if (!node) {
      if (options?.force) return;
      throw makeFsError('ENOENT', `no such file or directory: ${targetPath}`);
    }
    if (node.kind === 'dir') {
      if (!options?.recursive) {
        throw makeFsError('EISDIR', `cannot rm directory without recursive: ${targetPath}`);
      }
      const prefix = resolved.endsWith('/') ? resolved : `${resolved}/`;
      for (const key of [...this.nodes.keys()]) {
        if (key === resolved || key.startsWith(prefix)) {
          this.nodes.delete(key);
        }
      }
    } else {
      this.nodes.delete(resolved);
    }
  }

  async exists(targetPath: string): Promise<boolean> {
    try {
      const resolved = this.resolveSymlinks(targetPath, true);
      return this.nodes.has(resolved);
    } catch {
      return false;
    }
  }
}
