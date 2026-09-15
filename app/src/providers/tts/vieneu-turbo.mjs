import { spawn } from 'node:child_process';
import path from 'node:path';
import { exists } from '../../core/fs.mjs';
import { BlockedError, HistoryAIError } from '../../core/errors.mjs';

function run(command, args, { env, timeoutMs = 45 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new HistoryAIError('VieNeu xử lý quá thời gian cho phép.', { code: 'TTS_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new HistoryAIError(`VieNeu không tạo được giọng đọc: ${stderr.trim() || `exit ${code}`}`, { code: 'TTS_FAILED' }));
    });
  });
}

export class VieneuTurboTtsProvider {
  constructor(config = {}, rootDir) {
    this.id = 'vieneu-turbo';
    this.config = config;
    this.python = path.join(rootDir, 'tools', 'vieneu', '.venv', 'Scripts', 'python.exe');
    this.helper = path.join(rootDir, 'tools', 'vieneu-tts.py');
    this.cacheDir = path.join(rootDir, 'tools', 'vieneu', 'cache');
  }

  environment() {
    return { ...process.env, HF_HOME: this.cacheDir, HF_HUB_DISABLE_SYMLINKS_WARNING: '1', PYTHONUTF8: '1' };
  }

  async ensureInstalled() {
    if (!(await exists(this.python)) || !(await exists(this.helper))) {
      throw new BlockedError('VieNeu Turbo chưa được cài trên máy.', {
        code: 'TTS_PROVIDER_UNAVAILABLE',
        action: 'Cài môi trường VieNeu trong tools/vieneu rồi chạy lại dự án.',
      });
    }
  }

  async listVoices() {
    await this.ensureInstalled();
    const result = await run(this.python, [this.helper, '--list-voices'], { env: this.environment(), timeoutMs: 30_000 });
    return JSON.parse(result.stdout).voices;
  }

  async synthesize({ textPath, audioPath, marksPath }) {
    await this.ensureInstalled();
    const args = [this.helper, '--input', textPath, '--output', audioPath, '--marks', marksPath, '--rate', String(this.config.rate ?? 0)];
    if (this.config.voice) args.push('--voice', this.config.voice);
    await run(this.python, args, { env: this.environment() });
    return { audioPath, marksPath };
  }
}
