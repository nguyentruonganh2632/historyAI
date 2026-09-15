import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, sha256Object } from '../../core/fs.mjs';
import { BlockedError } from '../../core/errors.mjs';

export const FLOW_BATCH_SCHEMA_VERSION = 4;

function identityJob(job) {
  return {
    sceneId: job.sceneId,
    model: job.model,
    promptHash: job.promptHash,
    prompt: job.prompt,
    mediaType: job.mediaType,
    assetType: job.assetType,
    durationMs: job.durationMs,
    expectedFilename: job.expectedFilename,
    referenceImageIds: job.referenceImageIds || [],
    status: job.status,
  };
}

export function computeFlowBatchId({ projectId, jobs, referenceImages = [] }) {
  return `flow-${sha256Object({
    schemaVersion: FLOW_BATCH_SCHEMA_VERSION,
    provider: 'google-flow',
    projectId,
    referenceImages: referenceImages.map(image => ({ id: image.id, sha256: image.sha256, role: image.role })),
    jobs: jobs.map(identityJob),
  })}`;
}

function csv(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

export class FlowManifestVisualProvider {
  constructor(config = {}) {
    this.id = 'flow-manifest';
    this.kind = 'batch-manifest';
    this.config = config;
  }

  async prepareBatch({ items, projectDir, artifactDir, referenceImages = [] }) {
    const jsonPath = path.join(artifactDir, 'flow-batch.json');
    const csvPath = path.join(artifactDir, 'flow-batch.csv');
    const projectId = path.basename(path.resolve(projectDir));
    const jobs = items.map(({ scene, prompt, assetType }) => ({
      sceneId: scene.id,
      mediaType: scene.media_type,
      assetType,
      durationMs: scene.durationMs,
      model: prompt.model || (assetType === 'VIDEO' ? (this.config.videoModel || 'flow-video') : (this.config.model || 'nano-banana')),
      promptHash: prompt.promptHash,
      prompt: prompt.text,
      expectedFilename: `${scene.id}.${assetType === 'VIDEO' ? 'mp4' : 'png'}`,
      referenceImageIds: Array.isArray(prompt.referenceImageIds) ? prompt.referenceImageIds : (Array.isArray(scene.reference_selection) ? scene.reference_selection : []),
      status: 'awaiting-generation',
    }));
    const batchId = computeFlowBatchId({ projectId, jobs, referenceImages });
    await atomicWriteJson(jsonPath, {
      schemaVersion: FLOW_BATCH_SCHEMA_VERSION,
      batchId,
      provider: 'google-flow',
      policy: 'Use only the user\'s legitimate Flow account/session. Do not bypass quotas or protections.',
      projectId,
      projectDir,
      referenceImages: referenceImages.map(image => ({ id: image.id, filename: image.filename, originalName: image.originalName, role: image.role, sha256: image.sha256, path: image.path })),
      jobs,
    });
    const lines = [
      ['batch_id', 'scene_id', 'media_type', 'duration_ms', 'model', 'prompt_hash', 'expected_filename', 'reference_image_ids', 'prompt'].map(csv).join(','),
      ...jobs.map((job) => [
        batchId, job.sceneId, job.mediaType, job.durationMs, job.model, job.promptHash, job.expectedFilename, job.referenceImageIds.join('|'), job.prompt,
      ].map(csv).join(',')),
    ];
    await atomicWriteFile(csvPath, `${lines.join('\n')}\n`);
    throw new BlockedError('The Google Flow batch manifest is ready and awaits generated image/video files.', {
      code: 'FLOW_BATCH_AWAITING_MEDIA',
      action: `Generate the listed images and videos with the legitimate Flow session, download them, then run "historyai flow ingest <project-id> --from <folder>" and resume.`,
      details: { batchId, jsonPath, csvPath, jobCount: jobs.length },
    });
  }
}
