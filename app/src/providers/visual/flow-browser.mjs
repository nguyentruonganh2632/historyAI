import { spawn } from 'node:child_process';
import { readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { BlockedError, RetryableError } from '../../core/errors.mjs';
import { atomicWriteJson, ensureDir, exists, readJson, sha256File, sha256Object } from '../../core/fs.mjs';
import { loadFlowSettings } from './flow-browser-settings.mjs';

function execute(args, { cwd, timeoutMs = 720_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, shell: false, windowsHide: false, env: process.env });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new RetryableError('Bộ điều khiển trình duyệt Flow đã hết thời gian chờ.', { code: 'FLOW_TIMEOUT' })); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function partialMediaPath(outputPath) {
  const extension = path.extname(outputPath);
  return `${outputPath.slice(0, -extension.length)}.partial${extension}`;
}

export async function checkFlowBrowser(rootDir) {
  const settings = loadFlowSettings(rootDir);
  if (!settings) throw new BlockedError('Chưa cấu hình dự án Google Flow.', { code: 'FLOW_BROWSER_NOT_CONFIGURED' });
  const result = await execute([
    path.join(rootDir, 'tools', 'flow', 'browser-worker.mjs'), '--project-url', settings.projectUrl,
    '--browser', settings.browserPath, '--profile', settings.profileDir, '--check', '--login-timeout', '600000',
  ], { cwd: rootDir, timeoutMs: 660_000 });
  if (result.code !== 0) {
    const message = `${result.stderr || result.stdout}`;
    if (/FLOW_AUTH_BROWSER_REJECTED/.test(message)) throw new BlockedError('Google không cho đăng nhập trong cửa sổ automation. Hãy dùng nút đăng nhập Brave bình thường trước.', { code: 'FLOW_AUTH_BROWSER_REJECTED' });
    if (/FLOW_AUTH_REQUIRED/.test(message)) throw new BlockedError('Flow cần đăng nhập hoặc xác minh.', { code: 'FLOW_AUTH_REQUIRED' });
    if (/exitCode=21|Target page, context or browser has been closed/.test(message)) throw new BlockedError('Hồ sơ Flow đang được một cửa sổ Brave khác sử dụng. Hãy đóng cửa sổ Brave của HistoryAI rồi thử lại.', { code: 'FLOW_PROFILE_IN_USE' });
    throw new BlockedError('Không thể khởi động bộ điều khiển Flow. Xem nhật ký cục bộ để chẩn đoán.', { code: 'FLOW_BROWSER_FAILED' });
  }
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

export function openFlowLogin(rootDir) {
  const settings = loadFlowSettings(rootDir);
  if (!settings) throw new BlockedError('Chưa cấu hình dự án Google Flow.', { code: 'FLOW_BROWSER_NOT_CONFIGURED' });
  const child = spawn(settings.browserPath, [`--user-data-dir=${settings.profileDir}`, '--new-window', settings.projectUrl], {
    detached: true, stdio: 'ignore', windowsHide: false,
  });
  child.unref();
  return { opened: true, projectUrl: settings.projectUrl };
}

async function knownFlowMediaIds(rootDir) {
  const ids = new Set();
  const projectsDir = path.join(rootDir, 'projects');
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const jobs = await readJson(path.join(projectsDir, entry.name, 'artifacts', 'visuals', 'jobs.json'), null).catch(() => null);
    for (const job of Object.values(jobs?.jobs || {})) {
      if (job.remoteJobId) ids.add(job.remoteJobId);
      for (const mediaId of job.remoteJobHistory || []) if (mediaId) ids.add(mediaId);
    }
  }
  return [...ids];
}

async function crossProjectDuplicate(rootDir, currentProjectDir, candidatePath) {
  const candidateHash = await sha256File(candidatePath);
  const projectsDir = path.join(rootDir, 'projects');
  const currentId = path.basename(currentProjectDir);
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === currentId) continue;
    const state = await readJson(path.join(projectsDir, entry.name, 'state.json'), null).catch(() => null);
    const duplicate = Object.values(state?.artifacts || {}).find(artifact => (
      /^visual\.(raw|approved)\./.test(artifact.id || '') && artifact.sha256 === candidateHash
    ));
    if (duplicate) return { projectId: entry.name, artifactId: duplicate.id, sha256: candidateHash };
  }
  return null;
}

export class FlowBrowserVisualProvider {
  constructor(config = {}, rootDir) {
    this.id = 'flow-browser'; this.kind = 'immediate'; this.config = config; this.rootDir = rootDir;
    // A browser can be closed or crash during a long Flow queue. Generate one
    // scene per checkpoint so completed assets survive and resume skips them.
    this.atomicBatch = false;
  }
  _throwWorkerError(result, sceneId = null) {
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    const details = sceneId ? { sceneId } : {};
    if (/FLOW_AUTH_REQUIRED/.test(combined)) throw new BlockedError('Flow cần đăng nhập hoặc xác minh trong cửa sổ trình duyệt.', { code: 'FLOW_AUTH_REQUIRED', action: 'Hoàn tất đăng nhập/2FA/CAPTCHA trong cửa sổ Flow rồi chạy tiếp.', details });
    if (/FLOW_QUOTA_LIMIT/.test(combined)) throw new BlockedError('Flow báo tài khoản đã chạm giới hạn tạo nội dung.', { code: 'FLOW_QUOTA_LIMIT', action: 'Kiểm tra hạn mức trong Flow; khi có lượt trở lại, bấm Chạy tiếp. HistoryAI không vượt giới hạn.', details });
    if (/FLOW_GENERATION_UNAVAILABLE: Flow did not expose/.test(combined)) throw new BlockedError('Flow chưa mở được chế độ tạo ảnh/video do một bảng giao diện đang che hoặc chế độ chưa được tải.', { code: 'FLOW_MEDIA_MODE_UNAVAILABLE', action: 'Đóng các bảng nổi trong Flow rồi bấm Chạy tiếp.', details });
    if (/FLOW_GENERATION_UNAVAILABLE/.test(combined)) throw new BlockedError('Nút Tạo của Flow chưa khả dụng sau khi chờ giao diện tải xong.', { code: 'FLOW_GENERATION_UNAVAILABLE', action: 'Mở đúng dự án Flow, kiểm tra chế độ Image/Video và ô prompt; sau đó đóng cửa sổ Flow của HistoryAI và bấm Chạy tiếp.', details });
    if (/FLOW_REFERENCE_UNAVAILABLE/.test(combined)) throw new BlockedError('Flow chưa nhận được ảnh tham chiếu.', { code: 'FLOW_REFERENCE_UNAVAILABLE', action: 'Mở dự án Flow và kiểm tra ảnh tham chiếu trong Ingredients.', details });
    if (/FLOW_OUTPUT_COUNT_UNSAFE/.test(combined)) throw new BlockedError('Flow chưa xác nhận chế độ chỉ tạo 1 kết quả (x1). HistoryAI đã dừng trước khi dùng credit.', { code: 'FLOW_OUTPUT_COUNT_UNSAFE', action: 'Mở cài đặt tạo của Flow, chọn x1 rồi bấm Chạy tiếp.', details });
    if (/FLOW_VIDEO_DURATION_UNAVAILABLE/.test(combined)) throw new BlockedError('Flow chưa xác nhận được thời lượng video 4/6/8/10 giây mà Director đã chọn.', { code: 'FLOW_VIDEO_DURATION_UNAVAILABLE', action: 'Mở cài đặt Video của Flow, kiểm tra các lựa chọn thời lượng rồi bấm Chạy tiếp.', details });
    if (/Target page, context or browser has been closed|FLOW_BROWSER_CLOSED/.test(combined)) throw new BlockedError('Cửa sổ Brave của Flow đã bị đóng khi HistoryAI đang chạy.', { code: 'FLOW_BROWSER_CLOSED', action: 'Không đóng cửa sổ Brave do HistoryAI mở. Bấm Chạy tiếp; các cảnh đã hoàn thành vẫn được giữ lại.', details });
    if (/FLOW_RECOVERY_PENDING|FLOW_DOWNLOAD_FAILED/.test(combined)) throw new RetryableError('Flow đã nhận lệnh tạo. HistoryAI sẽ tiếp tục lấy đúng kết quả đó và không gửi thêm lệnh tạo mới.', { code: 'FLOW_RESULT_PENDING_DOWNLOAD', details });
    throw new RetryableError(`Bộ điều khiển trình duyệt Flow gặp lỗi: ${combined.slice(-1200)}`, { code: 'FLOW_GENERATION_FAILED', details });
  }
  async generateBatch({ items, projectDir, referenceImages = [] }) {
    const settings = loadFlowSettings(this.rootDir);
    if (!settings) throw new BlockedError('Chưa cấu hình dự án Google Flow cho worker.', { code: 'FLOW_BROWSER_NOT_CONFIGURED', action: 'Mở Cài đặt Flow, dán đường dẫn dự án Flow và kiểm tra đăng nhập.' });
    for (const item of items) await ensureDir(path.dirname(item.outputPath));
    const excludedMediaIds = await knownFlowMediaIds(this.rootDir);
    const excludedMediaFile = path.join(projectDir, 'artifacts', 'visuals', 'excluded-media-ids.json');
    await atomicWriteJson(excludedMediaFile, excludedMediaIds);
    const nonce = `${process.pid}-${Date.now()}`;
    const batchFile = path.join(projectDir, 'temp', `flow-batch-${nonce}.json`);
    const jobs = items.map(item => ({
      sceneId: item.scene.id,
      mediaType: item.scene.media_type,
      durationMs: item.scene.durationMs,
      flowVideoDurationMs: Number(item.scene.flow_video_duration_seconds || 0) * 1000,
      promptFile: item.prompt.promptFile,
      output: partialMediaPath(item.outputPath),
    }));
    await atomicWriteJson(batchFile, { jobs });
    const result = await execute([
      path.join(this.rootDir, 'tools', 'flow', 'browser-worker.mjs'),
      '--project-url', settings.projectUrl, '--browser', settings.browserPath, '--profile', settings.profileDir,
      '--batch-file', batchFile,
      '--reference-files-json', JSON.stringify(referenceImages.map(image => image.absolutePath)),
      '--excluded-media-file', excludedMediaFile,
    ], { cwd: projectDir, timeoutMs: Math.max(720_000, items.length * 480_000) });
    await rm(batchFile, { force: true }).catch(() => {});
    if (result.code !== 0) {
      for (const job of jobs) await rm(job.output, { force: true }).catch(() => {});
      this._throwWorkerError(result);
    }
    let receipt;
    try { receipt = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); } catch { receipt = null; }
    if (!receipt?.ok || receipt.results?.length !== items.length) {
      for (const job of jobs) await rm(job.output, { force: true }).catch(() => {});
      throw new RetryableError('Flow batch did not return every requested image/video.', { code: 'FLOW_OUTPUT_MISSING' });
    }
    const generated = [];
    for (const item of items) {
      const partial = partialMediaPath(item.outputPath);
      const itemReceipt = receipt.results.find(entry => entry.sceneId === item.scene.id);
      if (!itemReceipt || !await exists(partial)) throw new RetryableError(`Flow did not return media for ${item.scene.id}.`, { code: 'FLOW_OUTPUT_MISSING' });
      const duplicate = await crossProjectDuplicate(this.rootDir, projectDir, partial);
      if (duplicate) {
        await rm(partial, { force: true }).catch(() => {});
        throw new RetryableError(`Flow returned media already used by another HistoryAI project for ${item.scene.id}.`, { code: 'FLOW_CROSS_PROJECT_MEDIA', details: { sceneId: item.scene.id, mediaId: itemReceipt.mediaId || null, ...duplicate } });
      }
      await rename(partial, item.outputPath);
      generated.push({ sceneId: item.scene.id, outputPath: item.outputPath, provider: this.id, remoteJobId: itemReceipt.mediaId || null });
    }
    return generated;
  }
  async generate({ scene, prompt, outputPath, projectDir, referenceImages = [], generationFingerprint = '', forceGeneration = false }) {
    const settings = loadFlowSettings(this.rootDir);
    if (!settings) throw new BlockedError('Chưa cấu hình dự án Google Flow cho worker.', { code: 'FLOW_BROWSER_NOT_CONFIGURED', action: 'Mở Cài đặt Flow, dán đường dẫn dự án Flow và kiểm tra đăng nhập.' });
    await ensureDir(path.dirname(outputPath));
    const partial = partialMediaPath(outputPath);
    const excludedMediaIds = await knownFlowMediaIds(this.rootDir);
    const excludedMediaFile = path.join(projectDir, 'artifacts', 'visuals', 'excluded-media-ids.json');
    await atomicWriteJson(excludedMediaFile, excludedMediaIds);
    const requestKey = generationFingerprint || sha256Object({ sceneId: scene.id, prompt: prompt.text, mediaType: scene.media_type, durationMs: Number(scene.flow_video_duration_seconds || 0) * 1000 || scene.durationMs, references: referenceImages.map(image => image.sha256 || image.id) });
    const recoveryFile = path.join(projectDir, 'artifacts', 'visuals', 'receipts', `${scene.id}-${requestKey}.json`);
    if (forceGeneration) await rm(recoveryFile, { force: true }).catch(() => {});
    const result = await execute([
      path.join(this.rootDir, 'tools', 'flow', 'browser-worker.mjs'),
      '--project-url', settings.projectUrl, '--browser', settings.browserPath, '--profile', settings.profileDir,
      '--prompt-file', prompt.promptFile, '--output', partial,
      '--media-type', scene.media_type, '--duration-ms', String(Number(scene.flow_video_duration_seconds || 0) * 1000 || scene.durationMs),
      '--recovery-file', recoveryFile, '--request-key', requestKey,
      '--reference-files-json', JSON.stringify(referenceImages.map(image => image.absolutePath)),
      '--excluded-media-file', excludedMediaFile,
    ], { cwd: projectDir });
    if (result.code !== 0) {
      await rm(partial, { force: true }).catch(() => {});
      this._throwWorkerError(result, scene.id);
    }
    if (!await exists(partial)) throw new RetryableError(`Flow did not return media for ${scene.id}.`, { code: 'FLOW_OUTPUT_MISSING' });
    let receipt = {};
    try { receipt = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); } catch {}
    const duplicate = await crossProjectDuplicate(this.rootDir, projectDir, partial);
    if (duplicate) {
      await rm(partial, { force: true }).catch(() => {});
      throw new RetryableError(`Flow returned media already used by another HistoryAI project for ${scene.id}.`, {
        code: 'FLOW_CROSS_PROJECT_MEDIA', details: { sceneId: scene.id, mediaId: receipt.mediaId || null, ...duplicate },
      });
    }
    await rename(partial, outputPath);
    await rm(recoveryFile, { force: true }).catch(() => {});
    return { outputPath, provider: this.id, remoteJobId: receipt.mediaId || null };
  }
}
