import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson, sha256File } from './fs.mjs';
import { ValidationError } from './errors.mjs';
import { invalidate } from './studio.mjs';

// Matches the host's own ceiling: Google Flow's omni-flash composer accepts at most 7 ingredient
// references per generation (verified against the vendored gflow source, api/video.py). Capping the
// project manifest to the same number means a scene can attach every reference it matches without
// the per-scene limit in reference-manager.mjs silently dropping one.
export const MAX_REFERENCE_IMAGES = 7;
export const MAX_REFERENCE_BYTES = 12_000_000;

export async function referenceManifest(paths) {
  return readJson(path.join(paths.input, 'reference-images.json'), { schemaVersion: 1, images: [] });
}

function decodeImage(file) {
  if (!file || typeof file.name !== 'string' || typeof file.data !== 'string') throw new ValidationError('Ảnh tham chiếu không hợp lệ.');
  if (!/\.(png|jpe?g|webp)$/i.test(file.name) || !/^[A-Za-z0-9+/=\r\n]+$/.test(file.data)) throw new ValidationError('Ảnh tham chiếu phải là PNG, JPG hoặc WebP.');
  const buffer = Buffer.from(file.data, 'base64');
  if (!buffer.length || buffer.length > MAX_REFERENCE_BYTES) throw new ValidationError('Mỗi ảnh tham chiếu tối đa 12 MB.');
  return buffer;
}

export async function addReferenceImages(store, projectId, files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_REFERENCE_IMAGES) throw new ValidationError(`Chọn từ 1 đến ${MAX_REFERENCE_IMAGES} ảnh tham chiếu.`);
  const token = await store.acquireLock(projectId);
  try {
    const loaded = await store.load(projectId);
    const manifest = await referenceManifest(loaded.paths);
    if (manifest.images.length + files.length > MAX_REFERENCE_IMAGES) throw new ValidationError(`Mỗi dự án tối đa ${MAX_REFERENCE_IMAGES} ảnh tham chiếu.`);
    const directory = path.join(loaded.paths.input, 'references');
    await ensureDir(directory);
    for (const file of files) {
      const source = decodeImage(file);
      let metadata;
      try { metadata = await sharp(source, { failOn: 'error' }).metadata(); } catch { throw new ValidationError(`Không đọc được ảnh ${file.name}.`); }
      if (!metadata.width || !metadata.height || metadata.width < 128 || metadata.height < 128) throw new ValidationError(`Ảnh ${file.name} quá nhỏ; cần ít nhất 128×128.`);
      const id = `ref-${randomUUID().slice(0, 8)}`;
      const filename = `${id}.webp`;
      const target = path.join(directory, filename);
      const normalized = await sharp(source, { failOn: 'error' }).rotate().resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).webp({ quality: 92 }).toBuffer({ resolveWithObject: true });
      await atomicWriteFile(target, normalized.data);
      const descriptor = {
        id,
        filename,
        originalName: path.basename(file.name).slice(0, 240),
        role: 'style-and-character',
        width: normalized.info.width,
        height: normalized.info.height,
        sha256: await sha256File(target),
        path: `input/references/${filename}`,
      };
      manifest.images.push(descriptor);
      loaded.state.artifacts[`reference.${id}`] = {
        id: `reference.${id}`, kind: 'reference-image', path: descriptor.path, mime: 'image/webp',
        sha256: descriptor.sha256, bytes: normalized.data.length, stage: 'input', dependencies: [],
        metadata: { referenceId: id, originalName: descriptor.originalName, role: descriptor.role }, createdAt: new Date().toISOString(),
      };
    }
    await atomicWriteJson(path.join(loaded.paths.input, 'reference-images.json'), manifest);
    invalidate(loaded.state, 'storyboard');
    await store.saveState(projectId, loaded.state);
    await store.event(projectId, 'references.added', { count: files.length, referenceIds: manifest.images.slice(-files.length).map(image => image.id) });
    return manifest;
  } finally { await store.releaseLock(projectId, token); }
}

export async function removeReferenceImage(store, projectId, referenceId) {
  if (!/^ref-[a-f0-9]{8}$/.test(referenceId || '')) throw new ValidationError('Mã ảnh tham chiếu không hợp lệ.');
  const token = await store.acquireLock(projectId);
  try {
    const loaded = await store.load(projectId);
    const manifest = await referenceManifest(loaded.paths);
    const image = manifest.images.find(item => item.id === referenceId);
    if (!image) throw new ValidationError('Không tìm thấy ảnh tham chiếu.');
    manifest.images = manifest.images.filter(item => item.id !== referenceId);
    await atomicWriteJson(path.join(loaded.paths.input, 'reference-images.json'), manifest);
    await rm(path.join(loaded.paths.projectDir, image.path), { force: true });
    delete loaded.state.artifacts[`reference.${referenceId}`];
    invalidate(loaded.state, 'storyboard');
    await store.saveState(projectId, loaded.state);
    await store.event(projectId, 'reference.removed', { referenceId });
    return manifest;
  } finally { await store.releaseLock(projectId, token); }
}
