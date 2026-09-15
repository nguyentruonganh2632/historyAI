import path from 'node:path';
import sharp from 'sharp';
import { atomicWriteFile, atomicWriteJson, copyFileAtomic, ensureDir, nowIso, readJson, sha256File } from '../core/fs.mjs';
import { BlockedError, HistoryAIError } from '../core/errors.mjs';
import { readSceneManifest, sceneManifestPath, updateSceneManifest } from '../core/scene-manifest.mjs';
import { assetAbsolutePath, assetRelativePath } from '../core/scene-assets.mjs';
import { probeMedia, runFfmpeg } from '../media/ffmpeg.mjs';
import { isInvalidAiOutput } from '../providers/intelligence.mjs';

async function inspectImage(target, config, seenHashes) {
  const defects = [];
  let metadata;
  let stats;
  try {
    const image = sharp(target);
    metadata = await image.metadata();
    stats = await image.stats();
  } catch (error) {
    return { passed: false, defects: [{ code: 'decode', message: error.message }] };
  }
  if ((metadata.width || 0) < config.minimumWidth || (metadata.height || 0) < config.minimumHeight) {
    defects.push({ code: 'dimensions', message: `${metadata.width}x${metadata.height} is below the minimum.` });
  }
  const aspect = metadata.width / metadata.height;
  if (Math.abs(aspect - 16 / 9) > config.aspectTolerance) {
    defects.push({ code: 'aspect', message: `Aspect ratio ${aspect.toFixed(4)} is not close to 16:9.` });
  }
  const deviation = stats.channels.slice(0, 3).reduce((sum, channel) => sum + channel.stdev, 0) / 3;
  if (deviation < config.minimumChannelDeviation) {
    defects.push({ code: 'near-blank', message: `Mean channel deviation ${deviation.toFixed(2)} is too low.` });
  }
  const hash = await sha256File(target);
  if (seenHashes.has(hash)) defects.push({ code: 'duplicate', message: 'The exact same image was used for another scene.' });
  seenHashes.add(hash);
  return {
    passed: defects.length === 0,
    width: metadata.width,
    height: metadata.height,
    format: metadata.format,
    meanChannelDeviation: Number(deviation.toFixed(3)),
    sha256: hash,
    defects,
  };
}

async function inspectVideo(target, framePath, config, seenHashes, scene) {
  const defects = [];
  let media;
  try {
    media = await probeMedia(target);
    await runFfmpeg(['-v', 'error', '-i', target, '-map', '0:v:0', '-f', 'null', '-']);
  } catch (error) {
    return { passed: false, defects: [{ code: 'decode', message: error.message }] };
  }
  const stream = media.streams.find(item => item.codec_type === 'video');
  const durationSeconds = Number(media.format.duration || 0);
  if (!stream || durationSeconds <= 0) defects.push({ code: 'video-stream', message: 'No decodable video stream or positive duration.' });
  if ((stream?.width || 0) < config.minimumWidth || (stream?.height || 0) < config.minimumHeight) {
    defects.push({ code: 'dimensions', message: `${stream?.width || 0}x${stream?.height || 0} is below the minimum.` });
  }
  if (stream?.width && stream?.height && Math.abs(stream.width / stream.height - 16 / 9) > config.aspectTolerance) {
    defects.push({ code: 'aspect', message: `Aspect ratio ${(stream.width / stream.height).toFixed(4)} is not close to 16:9.` });
  }
  const isPersonalVideo = scene.generation_mode === 'PERSONAL_VIDEO';
  const expectedNativeMs = isPersonalVideo ? 0 : Number(scene.flow_video_duration_seconds || 0) * 1000;
  const actualDurationMs = Math.round(durationSeconds * 1000);
  if (expectedNativeMs > 0 && Math.abs(actualDurationMs - expectedNativeMs) > Math.max(500, expectedNativeMs * 0.08)) {
    defects.push({ code: 'flow-duration-mismatch', message: `Flow trả video ${(actualDurationMs / 1000).toFixed(2)} giây, khác thời lượng ${scene.flow_video_duration_seconds} giây mà Director đã chọn.` });
  }
  const narrationDurationMs = Number(scene.endMs - scene.startMs || scene.durationMs);
  const fitRatio = actualDurationMs > 0 ? narrationDurationMs / actualDurationMs : 0;
  if (!isPersonalVideo && actualDurationMs > 0 && (fitRatio < 0.82 || fitRatio > 1.18)) {
    defects.push({ code: 'narration-window-mismatch', message: `Không thể dùng trọn video ${(actualDurationMs / 1000).toFixed(2)} giây trong cửa sổ lời thoại ${(narrationDurationMs / 1000).toFixed(2)} giây mà chỉ co/giãn nhẹ.` });
  }
  const hash = await sha256File(target);
  if (seenHashes.has(hash)) defects.push({ code: 'duplicate', message: 'The exact same video was used for another scene.' });
  seenHashes.add(hash);
  if (stream && durationSeconds > 0) {
    await ensureDir(path.dirname(framePath));
    const samples = [0.15, 0.5, 0.85].map((ratio, index) => ({ time: Math.max(0, Math.min(durationSeconds - 0.05, durationSeconds * ratio)), path: framePath.replace(/\.png$/i, `-sample-${index + 1}.png`) }));
    for (const sample of samples) await runFfmpeg(['-y', '-ss', String(sample.time), '-i', target, '-frames:v', '1', sample.path]);
    const buffers = await Promise.all(samples.map(sample => sharp(sample.path).resize(512, 288, { fit: 'cover' }).png().toBuffer()));
    await sharp({ create: { width: 1536, height: 288, channels: 3, background: '#000000' } }).composite(buffers.map((input, index) => ({ input, left: index * 512, top: 0 }))).png().toFile(framePath);
  }
  return {
    passed: defects.length === 0,
    width: stream?.width || 0,
    height: stream?.height || 0,
    format: 'video',
    durationMs: Math.round(durationSeconds * 1000),
    sha256: hash,
    reviewFramePath: framePath,
    defects,
  };
}

export class QaAgent {
  constructor() {
    this.id = 'qa';
    this.version = '9.0.0';
  }

  async run(context) {
    const storyboard = await readSceneManifest(context.paths.artifacts);
    const awaitingManual = storyboard.scenes.filter(scene => scene.flow_generation_disabled && !['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(scene.generation_mode));
    if (awaitingManual.length) {
      throw new BlockedError(`Còn ${awaitingManual.length} cảnh đang chờ bạn thêm ảnh hoặc video cá nhân.`, {
        code: 'MANUAL_SCENE_MEDIA_REQUIRED',
        action: 'Mở “Cảnh & câu lệnh”, chọn từng cảnh có nhãn “Chờ tệp cá nhân”, rồi bấm “Dùng ảnh cá nhân” hoặc “Dùng video cá nhân”. Flow sẽ không tạo các cảnh này.',
        details: { sceneIds: awaitingManual.map(scene => scene.id) },
      });
    }
    const promptManifest = await readJson(path.join(context.paths.artifacts, 'prompts', 'prompts.json'));
    const strictStyleQa = promptManifest.styleBible?.style_qa_required === true;
    const visionQaAvailable = Boolean(context.providers.ai?.settings?.visionModel);
    const manualStyleQa = strictStyleQa && !visionQaAvailable && context.config.qa?.manualReviewMode === true;
    const promptGuardOnly = strictStyleQa && !visionQaAvailable && !manualStyleQa;
    const manuallyUnapproved = manualStyleQa ? storyboard.scenes.filter(scene => scene.manual_qa_approved !== true) : [];
    if (manualStyleQa && manuallyUnapproved.length) {
      throw new BlockedError(`Còn ${manuallyUnapproved.length} cảnh chưa được bạn duyệt thủ công.`, {
        code: 'MANUAL_VISUAL_REVIEW_REQUIRED',
        action: 'Mở “Cảnh & câu lệnh”, xem từng ảnh/video rồi bấm “Duyệt”. Sau khi duyệt hết, chạy lại bước “Kiểm tra hình ảnh/video”.',
        details: { sceneIds: manuallyUnapproved.map(scene => scene.id) },
      });
    }
    if (promptGuardOnly) {
      const unguarded = (promptManifest.prompts || []).filter(prompt => prompt.promptGuard?.passed !== true);
      if (unguarded.length) throw new BlockedError(`Còn ${unguarded.length} cảnh chưa được Prompt Guard khóa câu lệnh.`, {
        code: 'PROMPT_GUARD_REQUIRED',
        action: 'Chạy lại bước “Viết câu lệnh tạo hình”, sau đó tiếp tục kiểm tra hình ảnh/video.',
        details: { sceneIds: unguarded.map(prompt => prompt.sceneId) },
      });
    }
    const referenceImages = (promptManifest.referenceImages || []).map(image => ({ ...image, absolutePath: path.join(context.paths.projectDir, image.path) }));
    const jobsPath = path.join(context.paths.artifacts, 'visuals', 'jobs.json');
    const jobs = await readJson(jobsPath);
    const retryStatePath = path.join(context.paths.artifacts, 'qa', 'retry-state.json');
    const previousRetryState = await readJson(retryStatePath, {
      schemaVersion: 1,
      provider: context.providers.visual.id,
      scenes: {},
    });
    const retryState = previousRetryState.provider === context.providers.visual.id
      ? previousRetryState
      : { schemaVersion: 1, provider: context.providers.visual.id, scenes: {} };
    const seenHashes = new Set();
    const results = [];
    const maxAttempts = context.config.visual.maxAttempts || 3;

    for (const scene of storyboard.scenes) {
      const job = jobs.jobs[scene.id] || {};
      const assetType = job.assetType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
      const rawPath = assetAbsolutePath(context.paths.artifacts, scene.id, assetType, 'raw');
      const approvedPath = assetAbsolutePath(context.paths.artifacts, scene.id, assetType, 'approved');
      const reviewFramePath = path.join(context.paths.artifacts, 'qa', 'video-frames', `${scene.id}.png`);
      const prompt = promptManifest.prompts.find((item) => item.sceneId === scene.id);
      const generationAttempts = jobs.jobs[scene.id]?.attempts || 1;
      let retry = retryState.scenes[scene.id];
      if (!retry || retry.promptHash !== prompt.promptHash) {
        retry = {
          sceneId: scene.id,
          promptHash: prompt.promptHash,
          qaAttempts: 0,
          status: 'pending',
          error: null,
        };
        retryState.scenes[scene.id] = retry;
      }
      const inspect = async () => {
        const structural = assetType === 'VIDEO'
          ? await inspectVideo(rawPath, reviewFramePath, context.config.qa, seenHashes, scene)
          : await inspectImage(rawPath, context.config.qa, seenHashes);
        if (structural.passed && visionQaAvailable && (context.config.ai?.semanticQa || strictStyleQa)) {
          try {
          const semantic = await context.providers.ai.json(
            `Act as a strict visual acceptance tester. Return {relevanceScore:number,historicalPlausibilityScore:number,continuityScore:number,styleConsistencyScore:number,styleMatch:boolean,detectedVisualMedium:string,referenceConsistencyScore?:number,missingCriteria:string[],defects:string[],uncertainties:string[],unwantedTextOrWatermark:boolean,correctionPrompt:string}. Compare only visible evidence with the narration, Style Bible, adjacent continuity and canonical references. The Style Bible visual medium is a hard pass/fail requirement. If it requires 2D animation, any live-action person, photographic face, realistic skin texture, documentary footage or photorealistic rendering makes styleMatch false even when the subject is correct. Flag malformed anatomy, identity/uniform/flag drift, inconsistent architecture/weapons/ships, anachronisms, wrong action/location/period, unwanted text/logos/watermarks and style drift. A beautiful but generic image must score below 80 for relevance. ${assetType === 'VIDEO' ? 'The supplied image is a left-to-right early/middle/late contact sheet: all three panels must match the required medium; also flag face/object morphing, camera jumps, temporal instability and style changes.' : ''} correctionPrompt must give observable corrections and restate the mandatory visual medium.`,
            { narrationBeat: scene.narrationExcerpt, scene, prompt: prompt.text, acceptanceCriteria: prompt.acceptanceCriteria || [], styleBible: promptManifest.styleBible || null, canonicalReferences: referenceImages.map(reference => ({ id: reference.id, entity_type: reference.entity_type, entity_id: reference.entity_id, description: reference.description, constraints: reference.visual_constraints })) },
            { imagePath: structural.reviewFramePath || rawPath, validate: v => ['relevanceScore','historicalPlausibilityScore','continuityScore'].every(k => Number.isFinite(v[k]) && v[k] >= 0 && v[k] <= 100) && (!strictStyleQa || Number.isFinite(v.styleConsistencyScore) && v.styleConsistencyScore >= 0 && v.styleConsistencyScore <= 100 && typeof v.styleMatch === 'boolean' && typeof v.detectedVisualMedium === 'string') && ['missingCriteria','defects','uncertainties'].every(k => Array.isArray(v[k]) && v[k].every(x => typeof x === 'string')) && typeof v.unwantedTextOrWatermark === 'boolean' && typeof v.correctionPrompt === 'string' },
          );
          structural.semantic = semantic;
          const semanticDefects = [
            ...(semantic.relevanceScore < (context.config.qa.minimumRelevanceScore || 80) ? [`Nội dung chỉ đạt ${semantic.relevanceScore}/100.`] : []),
            ...(semantic.historicalPlausibilityScore < (context.config.qa.minimumHistoricalScore || 70) ? [`Độ phù hợp lịch sử chỉ đạt ${semantic.historicalPlausibilityScore}/100.`] : []),
            ...(semantic.continuityScore < (context.config.qa.minimumContinuityScore || 70) ? [`Độ liền mạch với cảnh trước chỉ đạt ${semantic.continuityScore}/100.`] : []),
            ...(strictStyleQa && !semantic.styleMatch ? [`Sai phong cách: hệ thống nhận diện “${semantic.detectedVisualMedium}”, không đúng visual medium bắt buộc.`] : []),
            ...(Number.isFinite(semantic.styleConsistencyScore) && semantic.styleConsistencyScore < (strictStyleQa ? 90 : 65) ? [`Độ nhất quán Style Bible chỉ đạt ${semantic.styleConsistencyScore}/100.`] : []),
            ...(Number.isFinite(semantic.referenceConsistencyScore) && semantic.referenceConsistencyScore < 65 ? [`Độ nhất quán thực thể tham chiếu chỉ đạt ${semantic.referenceConsistencyScore}/100.`] : []),
            ...semantic.missingCriteria.map(item => `Thiếu: ${item}`),
            ...semantic.defects,
            ...(semantic.unwantedTextOrWatermark ? ['Có chữ hoặc watermark ngoài ý muốn.'] : []),
          ];
          if (semanticDefects.length) {
            structural.passed = false;
            structural.defects.push(...semanticDefects.map(message => ({ code: 'semantic', message })));
          }
          } catch (error) {
            if (!isInvalidAiOutput(error)) throw error;
            structural.semanticUnavailable = { code: error.code, message: 'AI kiểm tra ảnh trả sai cấu trúc; giữ kiểm tra kỹ thuật và chuyển cảnh sang Cần xem lại.' };
          }
        }
        return structural;
      };
      let check = await inspect();
      let qaRegenerationsThisRun = 0;
      let totalAttempts = generationAttempts + retry.qaAttempts;
      while (!check.passed && context.providers.visual.kind === 'immediate' && totalAttempts < maxAttempts) {
        qaRegenerationsThisRun += 1;
        retry.qaAttempts += 1;
        totalAttempts = generationAttempts + retry.qaAttempts;
        const attempt = totalAttempts;
        retry.status = 'running';
        retry.error = null;
        retry.lastDefects = check.defects;
        retry.updatedAt = nowIso();
        await atomicWriteJson(retryStatePath, retryState);
        try {
          let retryPrompt = prompt;
          if (check.semantic?.correctionPrompt) {
            const retryPromptPath = path.join(context.paths.artifacts, 'qa', 'retry-prompts', `${scene.id}-attempt-${attempt}.txt`);
            const retryText = `${prompt.text}\n\nMANDATORY CORRECTION: ${check.semantic.correctionPrompt}\nFix every failed acceptance item; do not change the narrated event.`;
            await atomicWriteFile(retryPromptPath, `${retryText}\n`);
            retryPrompt = { ...prompt, text: retryText, promptFile: retryPromptPath };
          }
          await context.providers.visual.generate({
            scene,
            prompt: { ...retryPrompt, promptFile: retryPrompt.promptFile.startsWith(context.paths.projectDir) ? retryPrompt.promptFile : path.join(context.paths.projectDir, retryPrompt.promptFile) },
            outputPath: rawPath,
            projectDir: context.paths.projectDir,
            attempt,
            referenceImages,
          });
          retry.status = 'generated';
          retry.updatedAt = nowIso();
          await atomicWriteJson(retryStatePath, retryState);
        } catch (error) {
          retry.status = 'failed';
          retry.error = { code: error.code || 'GENERATION_ERROR', message: error.message };
          retry.updatedAt = nowIso();
          await atomicWriteJson(retryStatePath, retryState);
          throw error;
        }
        seenHashes.clear();
        for (const result of results) seenHashes.add(result.sha256);
        check = await inspect();
      }
      retry.status = check.passed ? 'passed' : 'failed';
      retry.error = check.passed ? null : { code: 'VISUAL_QA_FAILED', defects: check.defects };
      retry.lastDefects = check.defects;
      retry.updatedAt = nowIso();
      await atomicWriteJson(retryStatePath, retryState);
      const warningReasons = check.passed ? [
        ...(check.semantic?.uncertainties || []).map(message => `Uncertainty: ${message}`),
        ...(promptGuardOnly ? ['Prompt Guard đã khóa chặt phong cách và nội dung đầu vào; đầu ra chưa được mô hình thị giác quan sát trực tiếp.'] : []),
        ...(check.semanticUnavailable ? [check.semanticUnavailable.message] : []),
      ] : [];
      const qaStatus = check.passed ? (warningReasons.length ? 'WARN' : 'PASS') : 'FAIL';
      const scores = check.semantic ? [check.semantic.relevanceScore, check.semantic.historicalPlausibilityScore, check.semantic.continuityScore].filter(Number.isFinite) : [];
      const qaConfidence = Number((scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length / 100 : promptGuardOnly ? 0.72 : manualStyleQa ? 0.9 : 0.98).toFixed(3));
      results.push({
        sceneId: scene.id,
        mediaType: scene.media_type,
        assetType,
        generatedAssetPath: assetRelativePath(scene.id, assetType, 'raw'),
        approvedAssetPath: assetRelativePath(scene.id, assetType, 'approved'),
        qaRegenerations: retry.qaAttempts,
        qaRegenerationsThisRun,
        totalGenerationAttempts: totalAttempts,
        qa_status: qaStatus,
        qa_reasons: [...check.defects.map(defect => defect.message), ...warningReasons],
        qa_confidence: qaConfidence,
        ...(assetType === 'VIDEO' ? { video_qa_status: qaStatus, video_qa_reasons: [...check.defects.map(defect => defect.message), ...warningReasons], video_qa_confidence: qaConfidence } : {}),
        ...check,
      });
      if (check.passed) await copyFileAtomic(rawPath, approvedPath);
      await updateSceneManifest(context.paths.artifacts, manifest => {
        const canonical = manifest.scenes.find(value => value.id === scene.id);
        Object.assign(canonical, {
          generation_status: job.flowGenerationStatus || job.status || canonical.generation_status,
          retry_count: job.retryCount ?? job.attempts ?? canonical.retry_count ?? 0,
          qa_status: check.passed ? (warningReasons.length ? 'WARN' : 'PASSED') : 'FAILED',
          qa_reasons: [...check.defects.map(defect => defect.message), ...warningReasons],
          qa_confidence: qaConfidence,
          scene_status: check.passed ? 'APPROVED' : 'QA_FAILED',
          asset_original: assetRelativePath(scene.id, assetType, check.passed ? 'approved' : 'raw'),
          ...(assetType === 'VIDEO' ? { video_qa_status: qaStatus, video_qa_reasons: [...check.defects.map(defect => defect.message), ...warningReasons], video_qa_confidence: qaConfidence } : {}),
        });
        return manifest;
      });
    }
    const reportPath = path.join(context.paths.artifacts, 'qa', 'visual-qa.json');
    const failed = results.filter((result) => !result.passed);
    const warned = results.filter(result => result.qa_status === 'WARN');
    const semanticQaActive = Boolean(visionQaAvailable && (context.config.ai?.semanticQa || strictStyleQa));
    const semanticQaComplete = semanticQaActive && results.every(result => !result.semanticUnavailable);
    await atomicWriteJson(reportPath, {
      schemaVersion: 1,
      provider: 'local-structural',
      semanticQaConfigured: semanticQaActive,
      contentVerified: semanticQaComplete,
      strictStyleQa,
      manualStyleVerified: manualStyleQa,
      promptGuardVerified: promptGuardOnly,
      passed: failed.length === 0,
      summary: { total: results.length, passed: results.length - failed.length - warned.length, warned: warned.length, failed: failed.length },
      results,
      note: semanticQaComplete
        ? 'Every generated image/video passed structural and configured representative-frame vision review.'
        : semanticQaActive
          ? 'Vision QA was configured but returned invalid structure for at least one scene; those scenes passed structural QA and require review.'
        : manualStyleQa
          ? 'Every media file passed structural QA; visual style and content were explicitly approved by the user instead of a vision model.'
        : promptGuardOnly
          ? 'Every strict-style prompt passed Prompt Guard and every media file passed structural QA. The generated pixels were not directly inspected by a vision model.'
          : 'Media passed technical checks only. Content relevance, historical accuracy, continuity, and unwanted marks were not verified because no vision model is configured.',
    });
    if (failed.length) {
      if (context.providers.visual.kind === 'batch-manifest') {
        throw new BlockedError(`${failed.length} imported Flow media asset(s) failed structural QA.`, {
          code: 'FLOW_MEDIA_FAILED_QA',
          action: 'Regenerate only the failed scene files listed in artifacts/qa/visual-qa.json, ingest them, then resume.',
          details: { scenes: failed.map((item) => item.sceneId) },
        });
      }
      throw new HistoryAIError(`${failed.length} visual(s) failed QA after bounded retries.`, {
        code: 'VISUAL_QA_FAILED', details: { scenes: failed.map((item) => item.sceneId) },
      });
    }
    if (warned.length && context.config.qa?.strictWarnings) throw new HistoryAIError(`${warned.length} visual(s) require review in strict QA mode.`, { code: 'STRICT_QA_REVIEW_REQUIRED', details: { scenes: warned.map(item => item.sceneId) } });
    return {
      artifacts: [
        { id: 'scene.manifest', kind: 'scene-manifest', path: sceneManifestPath(context.paths.artifacts) },
        { id: 'qa.visual_report', kind: 'visual-qa-report', path: reportPath },
        { id: 'qa.retry_state', kind: 'qa-retry-state', path: retryStatePath },
        ...storyboard.scenes.map((scene) => {
          const assetType = jobs.jobs[scene.id]?.assetType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
          return {
          id: `visual.raw.${scene.id}`,
          kind: 'visual-raw',
          path: assetAbsolutePath(context.paths.artifacts, scene.id, assetType, 'raw'),
          mime: assetType === 'VIDEO' ? 'video/mp4' : 'image/png',
          dependencies: [`prompt.${scene.id}`],
          metadata: { sceneId: scene.id, provider: context.providers.visual.id, assetType, qaRefreshed: true },
        };
        }),
        ...storyboard.scenes.map((scene) => {
          const assetType = jobs.jobs[scene.id]?.assetType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
          return {
          id: `visual.approved.${scene.id}`,
          kind: 'visual-approved',
          path: assetAbsolutePath(context.paths.artifacts, scene.id, assetType, 'approved'),
          mime: assetType === 'VIDEO' ? 'video/mp4' : 'image/png',
          dependencies: [`visual.raw.${scene.id}`],
          metadata: { sceneId: scene.id, assetType },
        };
        }),
      ],
    };
  }
}
