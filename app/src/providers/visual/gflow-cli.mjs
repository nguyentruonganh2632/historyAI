import { spawn } from 'node:child_process';
import { readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { BlockedError, RetryableError } from '../../core/errors.mjs';
import { atomicWriteFile, ensureDir, exists } from '../../core/fs.mjs';
import { loadFlowSettings } from './flow-browser-settings.mjs';

const PROFILE = 'historyai';

// The migrated flow.google.com composer renders reference-to-video at this duration only.
// gflow refuses any other value pre-submit (exit 11 ConfigurationError) because below it the
// host drops the references and bills a full text-to-video clip. Measured 2026-09-14 against
// the live host; see gflow-cli src/gflow_cli/api/transports/migrated_composer.py (R2V_DURATION_S).
const R2V_PINNED_DURATION_SECONDS = 8;

export function gflowExecutable(rootDir) {
  return path.join(rootDir, 'vendor', 'gflow-cli', 'bin', process.platform === 'win32' ? 'gflow.exe' : 'gflow');
}

export function flowProjectId(projectUrl) {
  try {
    const parsed = new URL(projectUrl);
    return parsed.pathname.match(/^\/project\/([a-z0-9-]+)\/?$/i)?.[1] || '';
  } catch {
    return '';
  }
}

export function gflowEnv(rootDir) {
  return {
    ...process.env,
    GFLOW_CLI_HOME: path.join(rootDir, 'tools', 'flow', 'profiles', 'gflow-cli'),
    GFLOW_CLI_PROFILE: PROFILE,
    GFLOW_CLI_FLOW_HOST: 'flow.google.com',
    GFLOW_CLI_HEADLESS: 'false',
    GFLOW_CLI_UI_MODE: 'classic',
    GFLOW_CLI_LOG_FORMAT: 'json',
    GFLOW_CLI_AUTH_LOGIN_TIMEOUT: '900',
  };
}

function gflowProfileDir(rootDir) {
  return path.join(rootDir, 'tools', 'flow', 'profiles', 'gflow-cli', `profile_${PROFILE}`);
}

async function chromeExecutable() {
  const candidates = process.platform === 'win32' ? [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ] : ['google-chrome', 'google-chrome-stable'];
  for (const candidate of candidates) if (candidate && (process.platform !== 'win32' || await exists(candidate))) return candidate;
  return '';
}

export function execute(command, args, { cwd, env, timeoutMs = 1_200_000, windowsHide = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new RetryableError('gflow chờ Google Flow quá lâu.', { code: 'GFLOW_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') {
        reject(new BlockedError('Chưa cài được gflow CLI trong HistoryAI.', {
          code: 'GFLOW_CLI_MISSING', action: 'Cài lại gflow CLI rồi khởi động lại HistoryAI.',
        }));
      } else reject(error);
    });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export function parseJsonOutput(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  try { return JSON.parse(value); } catch {}
  for (const line of value.split(/\r?\n/).reverse()) {
    try {
      const parsed = JSON.parse(line.trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

export function classifyGflowFailure(result, sceneId) {
  const payload = parseJsonOutput(result.stdout) || parseJsonOutput(result.stderr);
  // gflow's JSON envelope nests the human-readable cause under `problem.detail`; some paths
  // emit a flat `detail`. Read both so the operator sees the real cause, not a bare code.
  const reason = String(payload?.problem?.detail || payload?.detail || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const combined = `${reason}\n${payload?.title || payload?.problem?.title || ''}\n${payload?.error || ''}\n${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const details = { sceneId, exitCode: result.code, retryable: payload?.retryable === true };
  // gflow has stable typed exit codes. Do not match generic words such as
  // "session" or "auth": they also occur in browser-close diagnostics and
  // used to turn exit 15 into a false "not logged in" message.
  if ([3, 8, 14, 38].includes(result.code) || /authentication (?:expired|required|failed)|no session for profile|sign[ -]?in (?:required|to continue)|accounts\.google\.com|authmissingerror|authexpirederror/i.test(combined)) {
    return new BlockedError('gflow chưa có phiên đăng nhập Google Flow hợp lệ.', {
      code: 'GFLOW_AUTH_REQUIRED', action: 'Mở Kết nối Google Flow, bấm “Đăng nhập gflow”, hoàn tất đăng nhập rồi chạy tiếp.', details,
    });
  }
  if ([4, 37].includes(result.code) || /quota|insufficient credit|rate.?limit|too many requests|resource exhausted/i.test(combined)) {
    return new BlockedError('Google Flow đang giới hạn lượt tạo hoặc không đủ credit.', {
      code: 'FLOW_QUOTA_LIMIT', action: 'Kiểm tra hạn mức trong Flow rồi chạy tiếp. HistoryAI không vượt giới hạn.', details,
    });
  }
  if (result.code === 5) {
    return new BlockedError('Google Flow đã từ chối câu lệnh vì chính sách nội dung.', {
      code: 'GFLOW_CONTENT_POLICY', action: 'Viết lại câu lệnh cho cảnh này rồi tạo lại riêng cảnh.', details,
    });
  }
  if (result.code === 15) {
    return new RetryableError('Cửa sổ gflow đã bị đóng trước khi tạo xong; HistoryAI sẽ thử lại cảnh này.', {
      code: 'GFLOW_BROWSER_CLOSED', details,
    });
  }
  if ([6, 9, 10, 25, 31].includes(result.code) || payload?.retryable === true) {
    return new RetryableError(`gflow tạm thời chưa hoàn tất ${sceneId}; HistoryAI sẽ thử lại.`, {
      code: 'GFLOW_TRANSIENT_FAILURE', details,
    });
  }
  // Exit 11 is ConfigurationError: the request is invalid for this Flow host — not a wrong
  // project or mode. On the migrated composer a reference-to-video run raises it when
  // --duration is not 8s, and problem.detail names the offending value. Surface that text so
  // the operator sees the real cause instead of a project/mode red herring.
  if (result.code === 11) {
    return new BlockedError(reason
      ? `gflow từ chối cấu hình cho ${sceneId}: ${reason}`
      : `gflow từ chối cấu hình cho ${sceneId}.`, {
      code: 'GFLOW_CONFIGURATION_REJECTED',
      action: 'Chạy lại cảnh này; HistoryAI sẽ chọn lại chế độ tạo khớp yêu cầu của Flow.',
      details,
    });
  }
  // Exit 36 is FlowHostMigratedError: Google moved this account's Flow to flow.google.com and
  // the request type is not ported there yet. Per-account and permanent, so it is terminal —
  // retrying the same request cannot land the old frontend.
  if (result.code === 36) {
    return new BlockedError(reason
      ? `Flow đã chuyển tài khoản này sang flow.google.com và chưa hỗ trợ yêu cầu của ${sceneId}: ${reason}`
      : `Flow đã chuyển tài khoản này sang flow.google.com và chưa hỗ trợ yêu cầu của ${sceneId}.`, {
      code: 'GFLOW_HOST_MIGRATED',
      action: 'Đổi cách tạo cảnh này (ảnh khởi đầu thay cho tham chiếu) rồi chạy lại.',
      details,
    });
  }
  const message = combined.replace(/\s+/g, ' ').slice(-900) || `mã lỗi ${result.code}`;
  return new RetryableError(`gflow tạo ${sceneId} không thành công: ${message}`, {
    code: 'GFLOW_GENERATION_FAILED', details,
  });
}

export async function checkGflow(rootDir) {
  const command = gflowExecutable(rootDir);
  if (!await exists(command)) return { installed: false, authenticated: false, message: 'Chưa cài gflow CLI.' };
  const settings = loadFlowSettings(rootDir);
  if (!settings) return { installed: true, authenticated: false, message: 'Hãy lưu đường dẫn dự án Flow trước.' };
  const chrome = await chromeExecutable();
  if (!chrome) return { installed: true, authenticated: false, message: 'Không tìm thấy Google Chrome để chạy gflow.' };
  const profileDir = gflowProfileDir(rootDir);
  if (!await exists(profileDir)) return { installed: true, authenticated: false, message: 'Chưa có hồ sơ gflow. Bấm “Đăng nhập gflow” trước.' };
  const result = await execute(process.execPath, [
    path.join(rootDir, 'tools', 'flow', 'browser-worker.mjs'),
    '--project-url', settings.projectUrl,
    '--browser', chrome,
    '--profile', profileDir,
    '--check', '--login-timeout', '120000',
  ], {
    cwd: rootDir, env: process.env, timeoutMs: 150_000, windowsHide: false,
  });
  const combined = `${result.stdout}\n${result.stderr}`;
  return {
    installed: true,
    authenticated: result.code === 0,
    message: result.code === 0
      ? 'gflow đã truy cập được đúng dự án flow.google.com và sẵn sàng.'
      : /FLOW_PROFILE_IN_USE|exitCode=21|Target page, context or browser has been closed/i.test(combined)
        ? 'Hồ sơ gflow đang mở trong Chrome. Hãy đóng cửa sổ Chrome gflow rồi kiểm tra lại.'
        : /FLOW_AUTH_REQUIRED/i.test(combined)
          ? 'Chrome đã đăng nhập Google nhưng chưa vào được dự án Flow. Bấm “Đăng nhập gflow” và mở tới trang dự án.'
          : 'Chưa xác nhận được dự án Flow trong hồ sơ gflow. Hãy đăng nhập lại rồi kiểm tra.',
  };
}

export async function openGflowLogin(rootDir) {
  const command = gflowExecutable(rootDir);
  if (!await exists(command)) throw new BlockedError('Chưa cài gflow CLI.', { code: 'GFLOW_CLI_MISSING' });
  await ensureDir(path.join(rootDir, 'tools', 'flow', 'profiles', 'gflow-cli'));
  const preflight = await execute(command, ['--version'], {
    cwd: rootDir, env: gflowEnv(rootDir), timeoutMs: 30_000,
  });
  if (preflight.code !== 0) {
    throw new BlockedError(`gflow không khởi động được: ${preflight.stderr.trim().slice(-500) || `mã lỗi ${preflight.code}`}`, {
      code: 'GFLOW_START_FAILED', action: 'Cài lại bộ gflow dành cho Windows rồi thử lại.',
    });
  }
  const settings = loadFlowSettings(rootDir);
  if (!settings) throw new BlockedError('Chưa lưu đường dẫn dự án Google Flow.', { code: 'GFLOW_PROJECT_REQUIRED' });
  const chrome = await chromeExecutable();
  if (!chrome) throw new BlockedError('Không tìm thấy Google Chrome.', { code: 'GFLOW_CHROME_MISSING' });
  const profileDir = gflowProfileDir(rootDir);
  await ensureDir(profileDir);
  await atomicWriteFile(path.join(profileDir, '.gflow_browser_strategy'), 'chrome\n');
  const child = spawn(chrome, [`--user-data-dir=${profileDir}`, '--new-window', settings.projectUrl], {
    cwd: rootDir, shell: false, detached: true, stdio: 'ignore', windowsHide: false,
  });
  child.unref();
  return { opened: true, message: 'Đã mở đúng dự án Flow trong hồ sơ Chrome của gflow.' };
}

export class GflowCliVisualProvider {
  constructor(config = {}, rootDir) {
    this.id = 'gflow-cli';
    this.kind = 'immediate';
    this.atomicBatch = false;
    this.config = config;
    this.rootDir = rootDir;
  }

  async generate({ scene, prompt, outputPath, projectDir, referenceImages = [] }) {
    const settings = loadFlowSettings(this.rootDir);
    const projectId = flowProjectId(settings?.projectUrl);
    if (!projectId) {
      throw new BlockedError('Chưa cấu hình đúng dự án Google Flow cho gflow.', {
        code: 'GFLOW_PROJECT_REQUIRED', action: 'Mở Kết nối Google Flow và lưu đường dẫn https://flow.google.com/project/<id>.',
      });
    }
    const command = this.config.gflowCli?.command || gflowExecutable(this.rootDir);
    if (!await exists(command)) {
      throw new BlockedError('Chưa cài gflow CLI trong HistoryAI.', {
        code: 'GFLOW_CLI_MISSING', action: 'Cài gflow CLI rồi khởi động lại HistoryAI.',
      });
    }
    await ensureDir(path.dirname(outputPath));
    const extension = path.extname(outputPath);
    const partialPath = `${outputPath.slice(0, -extension.length)}.partial${extension}`;
    await rm(partialPath, { force: true }).catch(() => {});
    const text = String(prompt.text || await readFile(prompt.promptFile, 'utf8')).trim();
    const refs = referenceImages.map(image => image.absolutePath).filter(Boolean);
    let args;
    if (scene.media_type === 'VIDEO') {
      const duration = [4, 6, 8, 10].includes(Number(scene.flow_video_duration_seconds))
        ? Number(scene.flow_video_duration_seconds) : 8;
      // The migrated flow.google.com composer offers reference-to-video at exactly 8s: below
      // that it silently drops the references and bills a full text-to-video clip, so gflow
      // refuses pre-submit (exit 11). When the scene needs a different native duration we use
      // image-to-video from the first reference as the initial frame, which the migrated host
      // does support at 4/6/8/10s, and keep r2v where it is the only mode that carries both.
      const useReferences = refs.length > 0 && duration === R2V_PINNED_DURATION_SECONDS;
      if (refs.length > 0 && !useReferences) {
        args = ['video', 'i2v', text, '--initial-frame', refs[0]];
      } else if (useReferences) {
        args = ['video', 'r2v', text, ...refs.flatMap(file => ['--ref', file])];
      } else {
        args = ['video', 't2v', text];
      }
      args.push('--model', 'omni-flash', '--duration', String(duration), '--count', '1', '--aspect', '16:9');
    } else {
      args = refs.length
        ? ['image', 'i2i', text, ...refs.flatMap(file => ['--ref', file])]
        : ['image', 't2i', text];
      args.push('--model', 'nano2', '--count', '1', '--aspect', '16:9');
    }
    args.push('--project', projectId, '--output', partialPath, '--profile', PROFILE, '--json');
    const prefix = Array.isArray(this.config.gflowCli?.prefixArgs) ? this.config.gflowCli.prefixArgs : [];
    const result = await execute(command, [...prefix, ...args], {
      cwd: projectDir, env: gflowEnv(this.rootDir), timeoutMs: Number(this.config.gflowCli?.timeoutMs || 1_200_000),
    });
    if (result.code !== 0) {
      await rm(partialPath, { force: true }).catch(() => {});
      throw classifyGflowFailure(result, scene.id);
    }
    const payload = parseJsonOutput(result.stdout);
    const actualPath = payload?.local_path ? path.resolve(payload.local_path) : partialPath;
    if (!await exists(actualPath)) {
      throw new RetryableError(`gflow không trả tệp cho ${scene.id}.`, {
        code: 'GFLOW_OUTPUT_MISSING', details: { sceneId: scene.id },
      });
    }
    if (path.resolve(actualPath) !== path.resolve(partialPath)) await rename(actualPath, partialPath);
    await rename(partialPath, outputPath);
    return { outputPath, provider: this.id, remoteJobId: payload?.media_id || payload?.workflow_id || null };
  }
}
