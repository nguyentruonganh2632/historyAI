import path from 'node:path';
import { atomicWriteJson, exists, readJson, sha256Object } from '../core/fs.mjs';
import { RetryableError, ValidationError } from '../core/errors.mjs';
import { readSceneManifest, sceneManifestPath, updateSceneManifest } from '../core/scene-manifest.mjs';
import { archiveSceneAsset, assetAbsolutePath, assetRelativePath, generatedAssetType, listSceneAssetHistory } from '../core/scene-assets.mjs';

export class GenerationAgent {
  constructor() {
    this.id = 'visuals';
    this.version = '5.0.1';
  }

  async run(context) {
    const storyboard = await readSceneManifest(context.paths.artifacts);
    const onlySceneIds = new Set(context.directorOptions?.onlySceneIds || []);
    const inScope = scene => !onlySceneIds.size || onlySceneIds.has(scene.id);
    const invalidVideoWindows = storyboard.scenes.filter(scene => inScope(scene) && scene.media_type === 'VIDEO' && scene.generation_mode !== 'PERSONAL_VIDEO' && scene.video_window_invalid);
    if (invalidVideoWindows.length) throw new ValidationError(`Không tạo video Flow vì ${invalidVideoWindows.map(scene => scene.id).join(', ')} chưa có cửa sổ lời thoại đủ gần 4/6/8/10 giây. Hãy cho AI lập lại cảnh hoặc đổi sang ảnh chuyển động.`, { code: 'FLOW_VIDEO_WINDOW_INVALID', details: { sceneIds: invalidVideoWindows.map(scene => scene.id) } });
    const promptManifest = await readJson(path.join(context.paths.artifacts, 'prompts', 'prompts.json'));
    const referenceImages = (promptManifest.referenceImages || []).map(image => ({
      ...image,
      absolutePath: path.join(context.paths.projectDir, image.path),
    }));
    const jobsPath = path.join(context.paths.artifacts, 'visuals', 'jobs.json');
    const previous = await readJson(jobsPath, { schemaVersion: 2, provider: context.providers.visual.id, jobs: {} });
    const jobs = previous.provider === context.providers.visual.id
      ? previous
      : { schemaVersion: 2, provider: context.providers.visual.id, jobs: {} };
    jobs.schemaVersion = 2;
    const maxAttempts = context.config.visual.maxAttempts || 3;
    // Older browser batches counted one interrupted batch as a retry for every
    // remaining scene, allowing counters to grow far beyond maxAttempts. Migrate
    // that state once and leave one safe retry for unfinished scenes.
    if (jobs.retryPolicyVersion !== 3) {
      for (const job of Object.values(jobs.jobs || {})) {
        // v5.0.0 could mislabel an interrupted browser (gflow exit 15) as
        // missing authentication. Give every unfinished gflow auth-labelled
        // job one clean retry after upgrading; a genuinely signed-out profile
        // will be blocked again by the corrected typed exit-code mapping.
        const wasFalseGflowAuth = jobs.provider === 'gflow-cli'
          && job.error?.code === 'GFLOW_AUTH_REQUIRED';
        if (job.status !== 'succeeded' && (Number(job.attempts || 0) >= maxAttempts || wasFalseGflowAuth)) {
          job.attempts = Math.max(0, maxAttempts - 1);
          job.retryCount = job.attempts;
          job.status = 'pending';
          job.flowGenerationStatus = 'pending';
          if (wasFalseGflowAuth) job.error = null;
        }
      }
      jobs.retryPolicyVersion = 3;
    }

    const work = storyboard.scenes.map((scene) => {
      const prompt = promptManifest.prompts.find((item) => item.sceneId === scene.id);
      const assetType = scene.generation_mode === 'PERSONAL_VIDEO' ? 'VIDEO' : scene.generation_mode === 'PERSONAL_IMAGE' ? 'IMAGE' : generatedAssetType(scene, context.providers.visual.id);
      const selectedReferenceIds = Array.isArray(prompt.referenceImageIds) ? prompt.referenceImageIds : (scene.manual_reference_override ? scene.reference_selection : referenceImages.map(image => image.id));
      const sceneReferences = referenceImages.filter(image => selectedReferenceIds.includes(image.id));
      const generationFingerprint = sha256Object({
        promptHash: prompt.promptHash,
        assetType,
        durationMs: scene.durationMs,
        flowVideoDurationSeconds: scene.flow_video_duration_seconds || null,
        model: prompt.model,
        references: sceneReferences.map(image => ({ id: image.id, sha256: image.sha256 })),
      });
      return {
        scene,
        prompt: { ...prompt, promptFile: path.join(context.paths.projectDir, prompt.promptFile) },
        assetType,
        generationFingerprint,
        outputPath: assetAbsolutePath(context.paths.artifacts, scene.id, assetType),
        referenceImages: sceneReferences,
        recoveryPath: path.join(context.paths.artifacts, 'visuals', 'receipts', `${scene.id}-${generationFingerprint}.json`),
      };
    });

    const forceVisuals = Boolean(context.directorOptions?.forceVisuals);
    const forceSceneIds = new Set(context.directorOptions?.forceSceneIds || []);
    const scopedWork = work.filter(item => inScope(item.scene));
    for (const item of scopedWork) {
      const prior = jobs.jobs[item.scene.id];
      const forceScene = forceVisuals || forceSceneIds.has(item.scene.id);
      const receiptPath = item.recoveryPath;
      if (!forceScene && prior?.error?.code === 'FLOW_RESULT_PENDING_DOWNLOAD' && prior.attempts >= maxAttempts && await exists(receiptPath)) {
        // Download recovery does not consume Flow credit. Permit one recovery
        // check on each explicit resume even after the generation retry budget.
        prior.attempts = maxAttempts - 1;
        prior.retryCount = prior.attempts;
        prior.status = 'pending';
        prior.flowGenerationStatus = 'pending';
      }
      if (item.scene.flow_generation_disabled && !['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(item.scene.generation_mode)) {
        jobs.jobs[item.scene.id] = {
          ...(prior || {}), sceneId: item.scene.id, status: 'awaiting_manual', flowGenerationStatus: 'awaiting_manual',
          attempts: prior?.attempts || 0, retryCount: prior?.retryCount || 0,
          mediaType: item.scene.media_type, assetType: item.assetType, provider: 'manual-upload',
          generatedAssetPath: '', outputPath: '', prompt: item.prompt.text, promptHash: item.prompt.promptHash,
          generationFingerprint: item.generationFingerprint, qaStatus: 'PENDING', error: null,
        };
      } else if (['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(item.scene.generation_mode) && await exists(item.outputPath)) {
        const personalVideo = item.scene.generation_mode === 'PERSONAL_VIDEO';
        jobs.jobs[item.scene.id] = {
          ...(prior || {}), sceneId: item.scene.id, status: 'succeeded', flowGenerationStatus: 'succeeded',
          attempts: prior?.attempts || 0, retryCount: prior?.retryCount || 0,
          mediaType: item.scene.media_type, assetType: personalVideo ? 'VIDEO' : 'IMAGE', provider: 'personal-upload',
          generatedAssetPath: assetRelativePath(item.scene.id, personalVideo ? 'VIDEO' : 'IMAGE'), outputPath: assetRelativePath(item.scene.id, personalVideo ? 'VIDEO' : 'IMAGE'),
          prompt: item.prompt.text, promptHash: item.prompt.promptHash,
          generationFingerprint: sha256Object(personalVideo ? { personalVideoSha256: item.scene.personal_video_sha256, mediaType: 'VIDEO' } : { personalImageSha256: item.scene.personal_image_sha256, mediaType: item.scene.media_type }),
          qaStatus: prior?.qaStatus || 'PENDING', error: null,
        };
      } else if (!forceScene
        && await exists(item.outputPath)
        && prior?.status === 'succeeded'
        && prior.generationFingerprint === item.generationFingerprint) {
        jobs.jobs[item.scene.id] = {
          ...(prior || {}), sceneId: item.scene.id, status: 'succeeded',
          flowGenerationStatus: 'succeeded',
          mediaType: item.scene.media_type,
          assetType: item.assetType,
          generatedAssetPath: assetRelativePath(item.scene.id, item.assetType),
          outputPath: assetRelativePath(item.scene.id, item.assetType),
          prompt: item.prompt.text,
          promptHash: item.prompt.promptHash,
          generationFingerprint: item.generationFingerprint,
          retryCount: prior.attempts || 0,
          qaStatus: prior.qaStatus || 'PENDING',
        };
      } else if (forceScene || !prior || prior.generationFingerprint !== item.generationFingerprint || prior.status === 'succeeded') {
        jobs.jobs[item.scene.id] = {
          sceneId: item.scene.id,
          status: 'pending',
          flowGenerationStatus: 'pending',
          attempts: 0,
          retryCount: 0,
          mediaType: item.scene.media_type,
          assetType: item.assetType,
          prompt: item.prompt.text,
          promptHash: item.prompt.promptHash,
          generationFingerprint: item.generationFingerprint,
          remoteJobId: null,
          remoteJobHistory: [...new Set([...(prior?.remoteJobHistory || []), prior?.remoteJobId].filter(Boolean))],
          generatedAssetPath: assetRelativePath(item.scene.id, item.assetType),
          outputPath: assetRelativePath(item.scene.id, item.assetType),
          qaStatus: 'PENDING',
          error: null,
          forced: forceScene,
        };
      }
    }
    await atomicWriteJson(jobsPath, jobs);

    const missing = scopedWork.filter((item) => !item.scene.flow_generation_disabled && jobs.jobs[item.scene.id].status !== 'succeeded');
    if (missing.length && context.providers.visual.kind === 'batch-manifest') {
      await updateSceneManifest(context.paths.artifacts, manifest => {
        for (const item of missing) {
          const scene = manifest.scenes.find(value => value.id === item.scene.id);
          Object.assign(scene, { generation_status: 'queued', scene_status: 'QUEUED' });
        }
        return manifest;
      });
      await context.providers.visual.prepareBatch({
        items: missing,
        projectDir: context.paths.projectDir,
        artifactDir: path.join(context.paths.artifacts, 'prompts'),
        referenceImages,
      });
    }

    const referenceSignature = item => JSON.stringify(item.referenceImages.map(image => image.id));
    const canBatch = missing.length > 1
      && typeof context.providers.visual.generateBatch === 'function'
      && context.providers.visual.atomicBatch !== false
      && missing.every(item => referenceSignature(item) === referenceSignature(missing[0]));
    if (canBatch) {
      for (const item of missing) {
        await archiveSceneAsset(context.paths.artifacts, item.scene.id, item.outputPath);
        const job = jobs.jobs[item.scene.id];
        job.attempts += 1;
        job.retryCount = job.attempts;
        job.status = 'running';
        job.flowGenerationStatus = 'running';
        job.error = null;
      }
      await atomicWriteJson(jobsPath, jobs);
      await updateSceneManifest(context.paths.artifacts, manifest => {
        for (const item of missing) {
          const scene = manifest.scenes.find(value => value.id === item.scene.id);
          Object.assign(scene, { generation_status: 'generating', scene_status: 'GENERATING' });
        }
        return manifest;
      });
      try {
        const results = await context.providers.visual.generateBatch({
          items: missing,
          projectDir: context.paths.projectDir,
          referenceImages: missing[0].referenceImages,
        });
        for (const result of results) {
          const job = jobs.jobs[result.sceneId];
          job.status = 'succeeded';
          job.flowGenerationStatus = 'succeeded';
          job.remoteJobId = result.remoteJobId || null;
          job.generatedAssetPath = assetRelativePath(result.sceneId, job.assetType);
          job.error = null;
        }
        await atomicWriteJson(jobsPath, jobs);
        await updateSceneManifest(context.paths.artifacts, async manifest => {
          for (const result of results) {
            const scene = manifest.scenes.find(value => value.id === result.sceneId);
            Object.assign(scene, {
              asset_original: assetRelativePath(result.sceneId, jobs.jobs[result.sceneId].assetType),
              asset_path: assetRelativePath(result.sceneId, jobs.jobs[result.sceneId].assetType),
              generation_status: 'generated', scene_status: 'GENERATED', qa_status: 'PENDING',
              manual_qa_approved: false, manual_qa_reviewed_at: null,
              generation_history: await listSceneAssetHistory(context.paths.artifacts, result.sceneId),
            });
          }
          return manifest;
        });
      } catch (error) {
        for (const item of missing) {
          const job = jobs.jobs[item.scene.id];
          job.status = error.action ? 'blocked' : 'failed';
          job.flowGenerationStatus = job.status;
          job.error = { code: error.code || 'GENERATION_ERROR', message: error.message };
        }
        await atomicWriteJson(jobsPath, jobs);
        await updateSceneManifest(context.paths.artifacts, manifest => {
          for (const item of missing) {
            const scene = manifest.scenes.find(value => value.id === item.scene.id);
            Object.assign(scene, { generation_status: 'error', scene_status: 'ERROR' });
          }
          return manifest;
        });
        throw error;
      }
    }

    for (const item of missing.filter(item => jobs.jobs[item.scene.id].status !== 'succeeded')) {
      const job = jobs.jobs[item.scene.id];
      await archiveSceneAsset(context.paths.artifacts, item.scene.id, item.outputPath);
      while (job.attempts < maxAttempts && job.status !== 'succeeded') {
        const recoveringExisting = await exists(item.recoveryPath);
        job.attempts += 1;
        job.retryCount = job.attempts;
        job.status = 'running';
        job.flowGenerationStatus = recoveringExisting ? 'recovering' : 'running';
        job.error = null;
        await atomicWriteJson(jobsPath, jobs);
        await updateSceneManifest(context.paths.artifacts, manifest => {
          const scene = manifest.scenes.find(value => value.id === item.scene.id);
          Object.assign(scene, { generation_status: recoveringExisting ? 'recovering' : 'generating', scene_status: 'GENERATING' });
          return manifest;
        });
        try {
          const generated = await context.providers.visual.generate({
            scene: item.scene,
            prompt: item.prompt,
            outputPath: item.outputPath,
            projectDir: context.paths.projectDir,
            attempt: job.attempts,
            generationFingerprint: item.generationFingerprint,
            // A user-requested regeneration discards an old submission receipt
            // once. Retries in this same loop must reuse the new receipt instead
            // of spending another Flow generation.
            forceGeneration: (forceVisuals || forceSceneIds.has(item.scene.id)) && job.attempts === 1,
            referenceImages: item.referenceImages,
          });
          job.status = 'succeeded';
          job.flowGenerationStatus = 'succeeded';
          job.remoteJobId = generated.remoteJobId || null;
          job.generatedAssetPath = assetRelativePath(item.scene.id, item.assetType);
          job.error = null;
          await updateSceneManifest(context.paths.artifacts, async manifest => {
            const scene = manifest.scenes.find(value => value.id === item.scene.id);
            Object.assign(scene, {
              asset_original: assetRelativePath(item.scene.id, item.assetType),
              asset_path: assetRelativePath(item.scene.id, item.assetType),
              generation_status: 'generated', scene_status: 'GENERATED', qa_status: 'PENDING',
              manual_qa_approved: false, manual_qa_reviewed_at: null,
              generation_history: await listSceneAssetHistory(context.paths.artifacts, item.scene.id),
            });
            return manifest;
          });
        } catch (error) {
          job.status = error.action ? 'blocked' : 'failed';
          job.flowGenerationStatus = job.status;
          job.error = { code: error.code || 'GENERATION_ERROR', message: error.message };
          await atomicWriteJson(jobsPath, jobs);
          await updateSceneManifest(context.paths.artifacts, manifest => {
            const scene = manifest.scenes.find(value => value.id === item.scene.id);
            Object.assign(scene, { generation_status: job.status, scene_status: 'ERROR' });
            return manifest;
          });
          if (error.action) throw error;
          if (!error.retryable || job.attempts >= maxAttempts) throw error;
        }
        await atomicWriteJson(jobsPath, jobs);
      }
      if (job.status !== 'succeeded') {
        throw new RetryableError(`Visual generation exhausted retries for ${item.scene.id}.`, {
          code: 'VISUAL_RETRIES_EXHAUSTED', details: { sceneId: item.scene.id, attempts: job.attempts },
        });
      }
    }

    const completedWork = [];
    for (const item of work) if (jobs.jobs[item.scene.id]?.status === 'succeeded' && await exists(item.outputPath)) completedWork.push(item);
    return {
      provider: context.providers.visual.id,
      artifacts: [
        { id: 'scene.manifest', kind: 'scene-manifest', path: sceneManifestPath(context.paths.artifacts) },
        { id: 'visuals.jobs', kind: 'visual-job-state', path: jobsPath },
        ...completedWork.map((item) => ({
          id: `visual.raw.${item.scene.id}`,
          kind: 'visual-raw',
          path: item.outputPath,
          dependencies: [`prompt.${item.scene.id}`],
          mime: item.assetType === 'VIDEO' ? 'video/mp4' : 'image/png',
          metadata: { sceneId: item.scene.id, provider: context.providers.visual.id, mediaType: item.scene.media_type, assetType: item.assetType },
        })),
        ...(await Promise.all(completedWork.map(item => listSceneAssetHistory(context.paths.artifacts, item.scene.id)))).flat().map(entry => ({
          id: `visual.history.${entry.path.replace(/[^a-z0-9]+/gi, '.')}`,
          kind: 'visual-history', path: path.join(context.paths.projectDir, entry.path),
          mime: entry.asset_type === 'VIDEO' ? 'video/mp4' : 'image/png',
        })),
      ],
    };
  }
}
