import { randomUUID } from 'node:crypto';
import {
  closeSync, constants as fs, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LabError } from '../contracts/check.js';

export function errno(error: unknown, value: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === value;
}

export function readText(path: string, limit: number): string {
  const fd = openSync(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) {
      throw new LabError('file', '文件必须是规定大小内的普通文件');
    }
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) {
      throw new LabError('file', '读取过程中输入长度改变');
    }
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new LabError('encoding', '文件必须使用 UTF-8 编码');
    }
  } finally {
    closeSync(fd);
  }
}

export function parse(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/u, '')) as unknown;
  } catch {
    throw new LabError('json', '输入不是有效的 JSON');
  }
}

export function readJson(path: string): unknown {
  return parse(readText(path, 8 * 1024 * 1024));
}

function directory(path: string): void {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new LabError('directory', '输出目录必须是普通目录');
  }
}

export function exactFiles(path: string, names: readonly string[]): void {
  directory(path);
  const actual = readdirSync(path).sort();
  const expected = [...names].sort();
  if (actual.length !== expected.length || actual.some((name, index) => name !== expected[index])) {
    throw new LabError('files', '证据目录中文件与清单不相符');
  }
}

function sync(path: string, directory: boolean): void {
  const fd = openSync(path, fs.O_RDONLY | (directory ? fs.O_DIRECTORY : 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomicDirectory(path: string, files: ReadonlyMap<string, string>): string {
  const full = resolve(path);
  const parent = dirname(full);
  directory(parent);
  const stage = join(parent, '.wave-' + randomUUID());
  const lock = stage + '.lock';
  mkdirSync(stage, { mode: 0o700 });
  let published = false;
  const matches = () => {
    try {
      exactFiles(full, [...files.keys()]);
      return [...files].every(([name, content]) =>
        readText(join(full, name), Buffer.byteLength(content)) === content);
    } catch (error) {
      if (error instanceof LabError || errno(error, 'ENOENT') || errno(error, 'ELOOP')) {
        return false;
      }
      throw error;
    }
  };
  try {
    for (const [name, content] of files) {
      const target = join(stage, name);
      writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
      sync(target, false);
    }
    sync(stage, true);
    const guard = full + '.publish-lock';
    writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
    try {
      linkSync(lock, guard);
    } catch (error) {
      if (errno(error, 'EEXIST') && matches()) {
        return full;
      }
      if (errno(error, 'EEXIST')) {
        throw new LabError('busy', '同一证据包正在交付或有待清理的上次交付锁');
      }
      throw error;
    }
    try {
      try {
        lstatSync(full);
        if (matches()) {
          return full;
        }
        throw new LabError('exists', '目标已存在且与本次报告内容不同');
      } catch (error) {
        if (!errno(error, 'ENOENT')) {
          throw error;
        }
      }
      renameSync(stage, full);
      published = true;
      sync(parent, true);
    } finally {
      unlinkSync(guard);
    }
    return full;
  } finally {
    if (!published) {
      rmSync(stage, { recursive: true, force: true });
    }
    if (lstatOrMissing(lock)) {
      unlinkSync(lock);
    }
  }
}

function lstatOrMissing(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (errno(error, 'ENOENT')) {
      return false;
    }
    throw error;
  }
}
