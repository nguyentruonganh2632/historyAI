import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectStore } from './src/core/project-store.mjs';
import { Director } from './src/core/director.mjs';
import { ensureDir, resolveInside, ROOT_DIR } from './src/core/fs.mjs';
import { PIPELINE_STAGES } from './src/core/contracts.mjs';
import { HistoryAIError, ValidationError } from './src/core/errors.mjs';
import { DEMO_SCRIPT, DEMO_TITLE } from './src/demo.mjs';
import { loadEnvironment } from './src/core/config.mjs';
import { serviceSettings, validateServiceSettings, IntelligenceProvider } from './src/providers/intelligence.mjs';
import { studioInput, editProject, savePrompt, importPersonalImage, importPersonalVideo, invalidate, resetSceneToAi, restoreSceneAsset, rewriteScenePrompt, saveBudgetSettings, saveProductionSettings, saveSceneEdits, setManualQaMode, setSceneApproval } from './src/core/studio.mjs';
import { atomicWriteJson, atomicWriteFile, readJson, exists } from './src/core/fs.mjs';
import { WindowsSapiTtsProvider } from './src/providers/tts/windows-sapi.mjs';
import { VieneuTurboTtsProvider } from './src/providers/tts/vieneu-turbo.mjs';
import { ingestFlow } from './cli.mjs';
import { computeFlowBatchId } from './src/providers/visual/flow-manifest.mjs';
import { loadFlowSettings, saveFlowSettings } from './src/providers/visual/flow-browser-settings.mjs';
import { checkFlowBrowser, openFlowLogin } from './src/providers/visual/flow-browser.mjs';
import { checkGflow, openGflowLogin } from './src/providers/visual/gflow-cli.mjs';
import { addReferenceImages, removeReferenceImage } from './src/core/references.mjs';
import { readSceneManifest } from './src/core/scene-manifest.mjs';
import { budgetReport } from './src/core/budget-manager.mjs';
import { loadStyleBible } from './src/core/style-bible.mjs';
import { referenceCatalog, updateReferenceEntity } from './src/core/reference-manager.mjs';
import { runFfmpeg } from './src/media/ffmpeg.mjs';
import { copyFileAtomic } from './src/core/fs.mjs';

const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));

async function reconcileSuccessfulVisualArtifacts(store, loaded) {
  const jobs = await readJson(path.join(loaded.paths.artifacts, 'visuals', 'jobs.json'), null);
  if (!jobs?.jobs) return;
  const descriptors = [];
  for (const job of Object.values(jobs.jobs)) {
    if (job.status !== 'succeeded' || !/^scene-\d{3}$/.test(job.sceneId || '')) continue;
    const assetType = job.assetType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    const relative = `artifacts/visuals/raw/${job.sceneId}.${assetType === 'VIDEO' ? 'mp4' : 'png'}`;
    const id = `visual.raw.${job.sceneId}`;
    if (loaded.state.artifacts[id] || !await exists(resolveInside(loaded.paths.projectDir, relative))) continue;
    descriptors.push({ id, kind: 'visual-raw', path: relative, mime: assetType === 'VIDEO' ? 'video/mp4' : 'image/png', metadata: { sceneId: job.sceneId, provider: jobs.provider, assetType } });
  }
  if (!descriptors.length) return;
  await store.registerArtifacts(loaded.project.id, 'visuals', descriptors, loaded.state);
  await store.saveState(loaded.project.id, loaded.state);
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
  return true;
}

async function body(request, limit = 1_000_000) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new HistoryAIError('Tệp vượt quá kích thước cho phép.', { code: 'BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function runError(error) {
  return {
    code: error.code || 'UNEXPECTED_ERROR',
    message: error.message,
    retryable: Boolean(error.retryable),
    action: error.action || null,
  };
}

function validateRunOptions(payload) {
  const options = {
    until: payload.until ?? 'validation',
    from: payload.from,
    ttsProvider: payload.ttsProvider,
    visualProvider: payload.visualProvider,
    forceVisuals: Boolean(payload.forceVisuals),
    disableAi: payload.disableAi === true,
    forceSceneIds: Array.isArray(payload.forceSceneIds) ? payload.forceSceneIds : [],
    onlySceneIds: Array.isArray(payload.onlySceneIds) ? payload.onlySceneIds : [],
  };
  if (options.forceSceneIds.length > 240 || options.forceSceneIds.some(id => !/^scene-\d{3}$/.test(id)) || options.onlySceneIds.length > 240 || options.onlySceneIds.some(id => !/^scene-\d{3}$/.test(id))) {
    throw new HistoryAIError('Danh sách cảnh cần tạo lại không hợp lệ.', { code: 'INVALID_FORCE_SCENES' });
  }
  for (const key of ['until', 'from']) {
    if (key === 'from' && options[key] === undefined) continue;
    if (typeof options[key] !== 'string' || !PIPELINE_STAGES.includes(options[key])) {
      throw new HistoryAIError(`Unknown ${key} stage: ${String(options[key])}`, {
        code: 'INVALID_RUN_STAGE',
        details: { field: key, value: options[key], allowed: PIPELINE_STAGES },
      });
    }
  }
  return options;
}

function runResult(result) {
  return {
    status: result?.status || 'completed',
    through: result?.through || null,
    stageId: result?.stageId || null,
    blocked: result?.blocked || null,
  };
}

async function persistRunRecord(store, projectId, record) {
  try {
    const loaded = await store.load(projectId);
    loaded.state.lastRun = record;
    if (record.status === 'failed') {
      loaded.state.status = 'failed';
    }
    await store.saveState(projectId, loaded.state);
  } catch {
    // The in-memory record still reports the outcome if persistence itself fails.
  }
}

function startRun(store, runtime, projectId, options = {}) {
  if (runtime.running.has(projectId)) return false;
  const record = {
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
  };
  runtime.lastRuns.set(projectId, record);
  runtime.pauses.delete(projectId);
  const director = new Director(store);
  const promise = director.run(projectId, { ...options, shouldPause: () => runtime.pauses.has(projectId) })
    .then(async (result) => {
      record.status = result?.status || 'completed';
      record.result = runResult(result);
      record.finishedAt = new Date().toISOString();
      await persistRunRecord(store, projectId, record);
      return result;
    })
    .catch(async (error) => {
      record.status = 'failed';
      record.error = runError(error);
      record.finishedAt = new Date().toISOString();
      await persistRunRecord(store, projectId, record);
      return { projectId, status: 'failed', error: record.error };
    })
    .finally(() => runtime.running.delete(projectId));
  runtime.running.set(projectId, promise);
  return true;
}

async function createFastPreview(store, projectId) {
  const token = await store.acquireLock(projectId);
  try {
    const loaded = await store.load(projectId);
    const candidates = ['final.mp4', 'test.mp4', 'test.candidate.mp4'].map(name => path.join(loaded.paths.output, name));
    let source;
    for (const candidate of candidates) if (await exists(candidate)) { source = candidate; break; }
    if (!source) throw new ValidationError('Chưa có bản dựng để tạo preview. Hãy xuất video trước.');
    const partial = path.join(loaded.paths.output, 'preview.partial.mp4');
    const output = path.join(loaded.paths.output, 'preview.mp4');
    try {
      await runFfmpeg(['-y', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-map', '0:s:0?', '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2', '-r', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-c:a', 'aac', '-b:a', '128k', '-c:s', 'mov_text', '-movflags', '+faststart', partial]);
      await copyFileAtomic(partial, output);
    } finally { await rm(partial, { force: true }).catch(() => {}); }
    await store.registerArtifacts(projectId, 'preview', [{ id: 'render.preview', kind: 'preview-video', path: output, mime: 'video/mp4' }], loaded.state);
    await store.saveState(projectId, loaded.state);
    await store.event(projectId, 'preview.created');
    return { path: 'output/preview.mp4' };
  } finally { await store.releaseLock(projectId, token); }
}

function samePath(left, right) {
  const normalize = (value) => process.platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
  return normalize(left) === normalize(right);
}

function isInside(base, target) {
  const relative = path.relative(base, target);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function artifactNotFound() {
  return new HistoryAIError('Artifact not found.', { code: 'ARTIFACT_NOT_FOUND' });
}

async function registeredArtifact(loaded, encodedPath) {
  let requested;
  try {
    requested = decodeURIComponent(encodedPath);
  } catch {
    throw artifactNotFound();
  }

  let lexicalTarget;
  try {
    lexicalTarget = resolveInside(loaded.paths.projectDir, requested);
  } catch {
    throw artifactNotFound();
  }

  const artifact = Object.values(loaded.state.artifacts || {}).find((candidate) => {
    try {
      return candidate?.path
        && samePath(resolveInside(loaded.paths.projectDir, candidate.path), lexicalTarget);
    } catch {
      return false;
    }
  });
  if (!artifact) throw artifactNotFound();

  let realBase;
  let realTarget;
  try {
    [realBase, realTarget] = await Promise.all([
      realpath(loaded.paths.projectDir),
      realpath(lexicalTarget),
    ]);
  } catch {
    throw artifactNotFound();
  }
  if (!isInside(realBase, realTarget)) throw artifactNotFound();
  return { artifact, target: realTarget };
}

async function api(request, response, url, store, runtime) {
  if (request.method === 'POST' && url.pathname === '/api/tts-preview') {
    const payload = await body(request);
    const providerId = String(payload.provider || '');
    if (!['vieneu-turbo', 'windows-sapi'].includes(providerId)) {
      throw new ValidationError('Nguồn giọng này không hỗ trợ nghe thử.');
    }
    const voice = String(payload.voice || '').trim();
    const language = ['vi-VN', 'en-US'].includes(payload.language) ? payload.language : 'vi-VN';
    const rate = Number(payload.rate ?? 0);
    if (voice.length > 200 || !Number.isInteger(rate) || rate < -10 || rate > 10) {
      throw new ValidationError('Cấu hình nghe thử giọng không hợp lệ.');
    }
    const Provider = providerId === 'vieneu-turbo' ? VieneuTurboTtsProvider : WindowsSapiTtsProvider;
    const provider = new Provider({ voice, rate, language }, store.rootDir);
    if (voice) {
      const voices = await provider.listVoices();
      if (!voices.some(candidate => candidate.enabled && candidate.name === voice)) {
        throw new ValidationError('Giọng đọc đã chọn không có trên máy.');
      }
    }
    const tempRoot = await ensureDir(path.join(store.rootDir, 'temp'));
    const previewDir = await mkdtemp(path.join(tempRoot, 'voice-preview-'));
    try {
      const textPath = path.join(previewDir, 'sample.txt');
      const audioPath = path.join(previewDir, 'sample.wav');
      const marksPath = path.join(previewDir, 'marks.json');
      const sample = language === 'en-US'
        ? 'Hello. This is a sample narration voice from HistoryAI.'
        : 'Xin chào. Đây là giọng đọc thử của HistoryAI. Mời bạn lắng nghe.';
      await atomicWriteFile(textPath, sample);
      await provider.synthesize({ textPath, audioPath, marksPath });
      const audio = await readFile(audioPath);
      return json(response, 200, { mime: 'audio/wav', data: audio.toString('base64'), provider: providerId, voice: voice || null });
    } finally {
      await rm(previewDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (url.pathname === '/api/flow-settings') {
    if (request.method === 'GET') {
      const settings = loadFlowSettings(store.rootDir);
      return json(response, 200, { configured: Boolean(settings), projectUrl: settings?.projectUrl || '', browserPath: settings?.browserPath || '' });
    }
    if (request.method === 'POST') {
      const payload = await body(request);
      const saved = await saveFlowSettings(store.rootDir, payload);
      return json(response, 200, { saved: true, projectUrl: saved.projectUrl, browserPath: saved.browserPath });
    }
  }
  if (request.method === 'POST' && url.pathname === '/api/flow-check') {
    return json(response, 200, await checkFlowBrowser(store.rootDir));
  }
  if (request.method === 'POST' && url.pathname === '/api/flow-login') {
    return json(response, 200, openFlowLogin(store.rootDir));
  }
  if (request.method === 'POST' && url.pathname === '/api/gflow-check') {
    return json(response, 200, await checkGflow(store.rootDir));
  }
  if (request.method === 'POST' && url.pathname === '/api/gflow-login') {
    return json(response, 200, await openGflowLogin(store.rootDir));
  }
  if (request.method === 'GET' && url.pathname === '/api/models') {
    return json(response, 200, { models: await new IntelligenceProvider(await serviceSettings(store.rootDir)).models() });
  }
  if (url.pathname === '/api/services') {
    const settings = await serviceSettings(store.rootDir);
    if (request.method === 'GET') {
      let windowsVoices = [];
      let vieneuVoices = [];
      try { windowsVoices = await new WindowsSapiTtsProvider({}, store.rootDir).listVoices(); } catch { /* unavailable platforms report no voices */ }
      try { vieneuVoices = await new VieneuTurboTtsProvider({}, store.rootDir).listVoices(); } catch { /* an incomplete local install reports no voices */ }
      const voices = [
        ...(Array.isArray(vieneuVoices) ? vieneuVoices : [vieneuVoices]),
        ...(Array.isArray(windowsVoices) ? windowsVoices : [windowsVoices]).map(voice => ({ ...voice, provider: 'windows-sapi' })),
      ].filter(Boolean);
      return json(response, 200, { ...settings, apiKey: undefined, hasKey: Boolean(settings.apiKey), voices: Array.isArray(voices) ? voices : [voices], flowConfigured: Boolean(loadFlowSettings(store.rootDir) || process.env.HISTORYAI_GFLOW_COMMAND) });
    }
    if (request.method === 'POST') {
      const payload = await body(request);
      if (payload.test) {
        const result = await new IntelligenceProvider(settings).json('Return {ok:true}. This is a connection check.', {}, { validate: v => v.ok === true });
        return json(response, 200, result);
      }
      const updated = validateServiceSettings({ ...payload, apiKey: payload.apiKey || (payload.endpoint === settings.endpoint ? settings.apiKey : '') });
      await atomicWriteJson(path.join(store.rootDir, 'config', 'services.local'), updated);
      return json(response, 200, { saved: true });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/health') {
    return json(response, 200, { ok: true, root: store.rootDir, running: [...runtime.running.keys()] });
  }
  if (request.method === 'GET' && url.pathname === '/api/projects') {
    return json(response, 200, { projects: await store.list(), running: [...runtime.running.keys()] });
  }
  if (request.method === 'POST' && url.pathname === '/api/projects') {
    const payload = await body(request);
    const created = await store.create(studioInput(payload));
    return json(response, 201, { project: created.project, state: created.state });
  }
  if (request.method === 'POST' && url.pathname === '/api/demo') {
    const created = await store.create({
      title: DEMO_TITLE,
      script: DEMO_SCRIPT,
      metadata: { era: '1969', location: 'Earth–Moon system', demo: true },
      config: { providers: { tts: 'vieneu-turbo', visual: 'local-card' } },
    });
    startRun(store, runtime, created.project.id);
    return json(response, 202, { projectId: created.project.id });
  }
  const match = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)(?:\/(run|artifact|review|prompt|audio|pause|flow-import|reference|scene|budget|production|preview|manual-qa))?(?:\/(.*))?$/);
  if (!match) return false;
  const [, projectId, action, remainder] = match;
  if (request.method === 'DELETE' && !action) {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng và chờ bước hiện tại kết thúc trước khi xóa dự án.' });
    const loaded = await store.load(projectId);
    const payload = await body(request);
    if (String(payload.confirmTitle || '') !== loaded.project.title) throw new ValidationError('Tên xác nhận không khớp với tên dự án.');
    const archived = await store.archive(projectId);
    runtime.lastRuns.delete(projectId);
    runtime.pauses.delete(projectId);
    return json(response, 200, archived);
  }
  if (request.method === 'PUT' && !action) {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi sửa.' });
    await editProject(store, projectId, await body(request));
    runtime.lastRuns.delete(projectId);
    return json(response, 200, { saved: true });
  }
  if (request.method === 'POST' && action === 'pause') {
    runtime.pauses.add(projectId);
    return json(response, 200, { message: 'Sẽ tạm dừng sau bước đang chạy.' });
  }
  if (request.method === 'GET' && action === 'review') {
    const loaded = await store.load(projectId);
    const result = { script: await readFile(path.join(loaded.paths.input, 'script.txt'), 'utf8') };
    for (const [key, file] of Object.entries({ scriptPackage: 'scripts/script-package.json', storyboard: 'scenes/scene-manifest.json', beats: 'beats/semantic-beats.json', prompts: 'prompts/prompts.json', research: 'research/research.json', facts: 'research/fact-check.json', qa: 'qa/visual-qa.json', videoQa: 'qa/video-qa.json', timelineQa: 'qa/timeline-qa.json', finalReport: 'render/final-report.json', audioMastering: 'audio/mastering-report.json', subtitleManifest: 'subtitles/subtitle-manifest.json', batch: 'prompts/flow-batch.json', audio: 'audio/audio-manifest.json', jobs: 'visuals/jobs.json', renderPlan: 'render/render-plan.json' })) {
      result[key] = await readJson(path.join(loaded.paths.artifacts, file), null);
    }
    if (!result.storyboard) result.storyboard = await readSceneManifest(loaded.paths.artifacts).catch(() => null);
    result.styleBible = await loadStyleBible(loaded.paths, loaded.project);
    result.budget = result.storyboard ? budgetReport(result.storyboard, loaded.config.budget) : null;
    result.events = (await readFile(loaded.paths.events, 'utf8')).trim().split('\n').slice(-80).map(line => JSON.parse(line));
    result.references = await referenceCatalog(loaded.paths);
    return json(response, 200, result);
  }
  if (request.method === 'POST' && action === 'reference') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi thêm ảnh tham chiếu.' });
    const payload = await body(request, 80_000_000);
    return json(response, 200, await addReferenceImages(store, projectId, payload.files));
  }
  if (request.method === 'DELETE' && action === 'reference' && remainder) {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi xóa ảnh tham chiếu.' });
    return json(response, 200, await removeReferenceImage(store, projectId, remainder));
  }
  if (request.method === 'PATCH' && action === 'reference' && remainder) {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi sửa tham chiếu.' });
    const token = await store.acquireLock(projectId);
    try {
      const loaded = await store.load(projectId);
      const manifest = await updateReferenceEntity(loaded.paths, remainder, await body(request));
      invalidate(loaded.state, 'storyboard');
      await store.saveState(projectId, loaded.state);
      await store.event(projectId, 'reference.updated', { referenceId: remainder });
      return json(response, 200, manifest);
    } finally { await store.releaseLock(projectId, token); }
  }
  if (request.method === 'POST' && action === 'budget') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi đổi ngân sách.' });
    return json(response, 200, await saveBudgetSettings(store, projectId, await body(request)));
  }
  if (request.method === 'POST' && action === 'manual-qa') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy chờ bước hiện tại kết thúc trước khi đổi chế độ kiểm tra.' });
    const payload = await body(request);
    return json(response, 200, await setManualQaMode(store, projectId, payload.enabled !== false));
  }
  if (request.method === 'POST' && action === 'production') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy tạm dừng dự án trước khi đổi thiết lập hoàn thiện.' });
    return json(response, 200, await saveProductionSettings(store, projectId, await body(request, 140_000_000)));
  }
  if (request.method === 'POST' && action === 'preview') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy chờ tác vụ hiện tại hoàn tất.' });
    return json(response, 200, await createFastPreview(store, projectId));
  }
  if (request.method === 'POST' && action === 'prompt') {
    const payload = await body(request);
    await savePrompt(store, projectId, payload.sceneId, payload.text);
    runtime.lastRuns.delete(projectId);
    return json(response, 200, { saved: true });
  }
  if (action === 'scene' && remainder) {
    const [sceneId, sceneAction] = remainder.split('/');
    if (!/^scene-\d{3}$/.test(sceneId) || (sceneAction && !['generate', 'regenerate', 'rewrite', 'approve', 'reject', 'restore', 'reset-ai', 'personal-image', 'personal-video'].includes(sceneAction))) return json(response, 404, { error: 'Không tìm thấy thao tác cho cảnh này.' });
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Hãy chờ tác vụ hiện tại hoàn tất hoặc tạm dừng trước khi sửa cảnh.' });
    if (request.method === 'PATCH' && !sceneAction) {
      const scene = await saveSceneEdits(store, projectId, sceneId, await body(request));
      runtime.lastRuns.delete(projectId);
      return json(response, 200, { saved: true, scene });
    }
    if (request.method === 'POST' && ['generate', 'regenerate'].includes(sceneAction)) {
      await store.load(projectId);
      const forceSceneIds = sceneAction === 'regenerate' ? [sceneId] : [];
      if (!startRun(store, runtime, projectId, { until: 'visuals', forceSceneIds, onlySceneIds: [sceneId] })) return json(response, 409, { error: 'Dự án đang chạy.' });
      return json(response, 202, { projectId, sceneId, status: 'running', action: sceneAction });
    }
    if (request.method === 'POST' && sceneAction === 'rewrite') return json(response, 200, await rewriteScenePrompt(store, projectId, sceneId));
    if (request.method === 'POST' && sceneAction === 'personal-image') return json(response, 200, { scene: await importPersonalImage(store, projectId, sceneId, await body(request, 58_000_000)) });
    if (request.method === 'POST' && sceneAction === 'personal-video') return json(response, 200, { scene: await importPersonalVideo(store, projectId, sceneId, await body(request, 165_000_000)) });
    if (request.method === 'POST' && sceneAction === 'approve') return json(response, 200, { scene: await setSceneApproval(store, projectId, sceneId, true) });
    if (request.method === 'POST' && sceneAction === 'reject') return json(response, 200, { scene: await setSceneApproval(store, projectId, sceneId, false) });
    if (request.method === 'POST' && sceneAction === 'restore') {
      const payload = await body(request);
      return json(response, 200, { scene: await restoreSceneAsset(store, projectId, sceneId, payload.historyId) });
    }
    if (request.method === 'POST' && sceneAction === 'reset-ai') return json(response, 200, { scene: await resetSceneToAi(store, projectId, sceneId) });
  }
  if (request.method === 'POST' && action === 'audio') {
    const payload = await body(request, 45_000_000);
    if (typeof payload.data !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload.data)) return json(response, 400, { error: 'Tệp âm thanh không hợp lệ.' });
    const token = await store.acquireLock(projectId);
    try {
      const loaded = await store.load(projectId);
      await atomicWriteFile(path.join(loaded.paths.input, 'narration-audio'), Buffer.from(payload.data, 'base64'));
      loaded.config.providers.tts = 'imported-audio';
      if (loaded.state.lastProviders) loaded.state.lastProviders.tts = 'imported-audio';
      await atomicWriteJson(loaded.paths.config, loaded.config);
      invalidate(loaded.state, 'tts');
      await store.saveState(projectId, loaded.state);
      return json(response, 200, { saved: true });
    } finally { await store.releaseLock(projectId, token); }
  }
  if (request.method === 'POST' && action === 'flow-import') {
    if (runtime.running.has(projectId)) return json(response, 409, { error: 'Chờ dự án tạm dừng trước khi nhập ảnh.' });
    const payload = await body(request, 180_000_000);
    const loaded = await store.load(projectId);
    const batch = await readJson(path.join(loaded.paths.artifacts, 'prompts', 'flow-batch.json'));
    if (!payload.manifest || payload.manifest.batchId !== batch.batchId || computeFlowBatchId(payload.manifest) !== batch.batchId) return json(response, 400, { error: 'Manifest không khớp lô ảnh hiện tại.' });
    if (!/^scene-\d{3}\.(png|jpg|jpeg|webp|mp4)$/i.test(payload.name || '') || typeof payload.data !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload.data)) return json(response, 400, { error: 'Tên media phải là scene-001.png hoặc scene-001.mp4.' });
    const folder = path.join(loaded.paths.input, 'flow-import', batch.batchId);
    await atomicWriteJson(path.join(folder, 'flow-batch.json'), payload.manifest);
    await atomicWriteFile(path.join(folder, payload.name), Buffer.from(payload.data, 'base64'));
    const result = await ingestFlow(store, projectId, folder, { quiet: true });
    return json(response, 200, result);
  }
  if (request.method === 'GET' && !action) {
    const loaded = await store.load(projectId);
    await reconcileSuccessfulVisualArtifacts(store, loaded);
    return json(response, 200, {
      project: loaded.project,
      state: loaded.state,
      config: loaded.config,
      running: runtime.running.has(projectId),
      lastRun: runtime.lastRuns.get(projectId) || loaded.state.lastRun || null,
    });
  }
  if (request.method === 'POST' && action === 'run') {
    const payload = await body(request);
    await store.load(projectId);
    const options = validateRunOptions(payload);
    if (!startRun(store, runtime, projectId, options)) {
      return json(response, 409, { error: 'Dự án đang chạy.' });
    }
    return json(response, 202, { projectId, status: 'running' });
  }
  if (request.method === 'GET' && action === 'artifact' && remainder) {
    const loaded = await store.load(projectId);
    const { artifact, target } = await registeredArtifact(loaded, remainder);
    const type = artifact.mime || ({ '.png': 'image/png', '.mp4': 'video/mp4', '.json': 'application/json', '.srt': 'text/plain', '.vtt': 'text/vtt' })[path.extname(target).toLowerCase()] || 'application/octet-stream';
    const { size } = await stat(target);
    let start = 0, end = size - 1, status = 200;
    if (request.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      if (!range || (!range[1] && !range[2])) { response.writeHead(416, { 'content-range': `bytes */${size}` }); response.end(); return true; }
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end || start >= size) { response.writeHead(416, { 'content-range': `bytes */${size}` }); response.end(); return true; }
      status = 206;
    }
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-length': Math.max(0, end - start + 1), ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    if (!size) response.end();
    else { const stream = createReadStream(target, { start, end }); stream.on('error', () => response.destroy()); response.on('close', () => stream.destroy()); stream.pipe(response); }
    return true;
  }
  return false;
}

async function staticFile(response, pathname) {
  const relative = pathname === '/' || pathname === '/index.html' ? 'studio.html' : pathname.slice(1);
  const target = resolveInside(PUBLIC_DIR, relative);
  try {
    const data = await readFile(target);
    const type = ({ '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' })[path.extname(target)] || 'application/octet-stream';
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    response.end(data);
  } catch (error) {
    if (error.code === 'ENOENT') {
      response.writeHead(404);
      response.end('Not found');
    } else throw error;
  }
}

export async function startServer({ port = 4311, host = '127.0.0.1', rootDir = ROOT_DIR } = {}) {
  await loadEnvironment(rootDir);
  const store = new ProjectStore(rootDir);
  const runtime = { running: new Map(), lastRuns: new Map(), pauses: new Set() };
  const server = createServer(async (request, response) => {
    try {
      const address = server.address();
      const localPort = typeof address === 'object' ? address?.port : port;
      const allowedHosts = [`127.0.0.1:${localPort}`, `localhost:${localPort}`, `[::1]:${localPort}`];
      if (!allowedHosts.includes(request.headers.host)) return json(response, 403, { error: 'Local access only.' });
      if (!['GET', 'HEAD'].includes(request.method)) {
        if ((request.headers.origin && !allowedHosts.some(h => request.headers.origin === `http://${h}`)) || !request.headers['content-type']?.startsWith('application/json')) return json(response, 403, { error: 'Same-origin JSON requests only.' });
      }
      const url = new URL(request.url, `http://${request.headers.host || `${host}:${port}`}`);
      if (url.pathname.startsWith('/api/')) {
        const handled = await api(request, response, url, store, runtime);
        if (!handled) json(response, 404, { error: 'API route not found.' });
      } else await staticFile(response, url.pathname);
    } catch (error) {
      const status = error.code === 'BODY_TOO_LARGE' ? 413 : error.code === 'PROJECT_LOCKED' ? 409 : error.code === 'INVALID_RUN_STAGE' || error.code === 'VALIDATION_ERROR' || error instanceof SyntaxError ? 400
        : ['PROJECT_NOT_FOUND', 'ARTIFACT_NOT_FOUND'].includes(error.code) ? 404
          : 500;
      json(response, status, { error: error.message, code: error.code || 'SERVER_ERROR' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  console.log(`HistoryAI dashboard: http://${host}:${typeof address === 'object' ? address.port : port}`);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
