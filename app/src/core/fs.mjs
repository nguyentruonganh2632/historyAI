import { createHash, randomUUID } from 'node:crypto';
import { access, appendFile, copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(
  process.env.HISTORYAI_ROOT || fileURLToPath(new URL('../../../', import.meta.url)),
);

export async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(target) {
  await mkdir(target, { recursive: true });
  return target;
}

export async function readJson(target, fallback) {
  try {
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) return fallback;
    throw error;
  }
}

const WINDOWS_REPLACE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function replaceFile(temp, target) {
  const delays = process.platform === 'win32'
    ? [20, 40, 80, 160, 320, 640, 1000, 1500, 2200]
    : [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temp, target);
      return;
    } catch (error) {
      if (!WINDOWS_REPLACE_RETRY_CODES.has(error.code) || attempt >= delays.length) throw error;
      await wait(delays[attempt]);
    }
  }
}

export async function atomicWriteFile(target, content) {
  await ensureDir(path.dirname(target));
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, content);
  try {
    await replaceFile(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function atomicWriteJson(target, value) {
  await atomicWriteFile(target, `${JSON.stringify(value, null, 2)}\n`);
}

export async function appendJsonLine(target, value) {
  await ensureDir(path.dirname(target));
  await appendFile(target, `${JSON.stringify(value)}\n`, 'utf8');
}

export async function sha256File(target) {
  const hash = createHash('sha256');
  hash.update(await readFile(target));
  return hash.digest('hex');
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

export function sha256Object(value) {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

export function toPosix(target) {
  return target.split(path.sep).join('/');
}

export function resolveInside(base, relativePath) {
  const resolvedBase = path.resolve(base);
  const resolved = path.resolve(resolvedBase, relativePath);
  const baseKey = `${resolvedBase.toLowerCase()}${path.sep}`;
  const resolvedKey = resolved.toLowerCase();
  if (resolvedKey !== resolvedBase.toLowerCase() && !resolvedKey.startsWith(baseKey)) {
    throw new Error(`Path escapes project boundary: ${relativePath}`);
  }
  return resolved;
}

export function relativeInside(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target));
  resolveInside(base, relative);
  return toPosix(relative);
}

export async function copyFileAtomic(source, target) {
  await ensureDir(path.dirname(target));
  const partial = `${target}.${process.pid}.${randomUUID()}.partial`;
  try {
    await copyFile(source, partial);
    await replaceFile(partial, target);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

export function slugify(value) {
  const normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return normalized || 'history-project';
}

export function nowIso() {
  return new Date().toISOString();
}

export function mimeFor(target) {
  const extension = path.extname(target).toLowerCase();
  return ({
    '.json': 'application/json',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.srt': 'application/x-subrip',
    '.vtt': 'text/vtt',
    '.mp4': 'video/mp4',
  })[extension] || 'application/octet-stream';
}

export async function fileSize(target) {
  return (await stat(target)).size;
}

export async function createExclusiveFile(target, value) {
  await ensureDir(path.dirname(target));
  const handle = await open(target, 'wx');
  try {
    await handle.writeFile(value, 'utf8');
  } finally {
    await handle.close();
  }
}
