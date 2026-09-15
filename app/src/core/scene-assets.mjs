import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { copyFileAtomic, ensureDir, exists, sha256File, toPosix } from './fs.mjs';

export function isFlowProvider(providerId) {
  return ['flow-browser', 'gflow-cli', 'flow-cli', 'flow-manifest'].includes(providerId);
}

export function generatedAssetType(scene, providerId) {
  return scene.media_type === 'VIDEO' && isFlowProvider(providerId) ? 'VIDEO' : 'IMAGE';
}

export function assetExtension(assetType) {
  return assetType === 'VIDEO' ? '.mp4' : '.png';
}

export function assetRelativePath(sceneId, assetType, folder = 'raw') {
  return `artifacts/visuals/${folder}/${sceneId}${assetExtension(assetType)}`;
}

export function assetAbsolutePath(artifactsDir, sceneId, assetType, folder = 'raw') {
  return path.join(artifactsDir, 'visuals', folder, `${sceneId}${assetExtension(assetType)}`);
}

export async function resolveGeneratedAsset(artifactsDir, scene, job = {}) {
  const declaredType = job.assetType === 'VIDEO' ? 'VIDEO' : job.assetType === 'IMAGE' ? 'IMAGE' : null;
  if (declaredType) return {
    assetType: declaredType,
    path: assetAbsolutePath(artifactsDir, scene.id, declaredType, 'approved'),
  };
  const videoPath = assetAbsolutePath(artifactsDir, scene.id, 'VIDEO', 'approved');
  if (await exists(videoPath)) return { assetType: 'VIDEO', path: videoPath };
  return { assetType: 'IMAGE', path: assetAbsolutePath(artifactsDir, scene.id, 'IMAGE', 'approved') };
}

export async function listSceneAssetHistory(artifactsDir, sceneId) {
  const directory = path.join(artifactsDir, 'visuals', 'history', sceneId);
  const names = (await readdir(directory).catch(() => [])).filter(name => /^generation_\d+\.(?:png|mp4)$/i.test(name)).sort();
  const entries = [];
  for (const name of names) {
    const target = path.join(directory, name);
    const info = await stat(target);
    entries.push({
      id: path.parse(name).name,
      path: toPosix(path.relative(path.dirname(artifactsDir), target)),
      asset_type: path.extname(name).toLowerCase() === '.mp4' ? 'VIDEO' : 'IMAGE',
      sha256: await sha256File(target),
      created_at: info.mtime.toISOString(),
    });
  }
  return entries;
}

export async function archiveSceneAsset(artifactsDir, sceneId, sourcePath) {
  if (!await exists(sourcePath)) return listSceneAssetHistory(artifactsDir, sceneId);
  const directory = path.join(artifactsDir, 'visuals', 'history', sceneId);
  await ensureDir(directory);
  const sourceHash = await sha256File(sourcePath);
  const existing = await listSceneAssetHistory(artifactsDir, sceneId);
  if (!existing.some(entry => entry.sha256 === sourceHash)) {
    const extension = path.extname(sourcePath).toLowerCase();
    const next = String(existing.length + 1).padStart(3, '0');
    await copyFileAtomic(sourcePath, path.join(directory, `generation_${next}${extension}`));
  }
  return listSceneAssetHistory(artifactsDir, sceneId);
}
