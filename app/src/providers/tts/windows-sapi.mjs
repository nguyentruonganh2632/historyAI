import { spawn } from 'node:child_process';
import path from 'node:path';
import { exists, ROOT_DIR } from '../../core/fs.mjs';
import { BlockedError, HistoryAIError } from '../../core/errors.mjs';

const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function runProcess(command, args, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new HistoryAIError('Windows SAPI timed out.', { code: 'TTS_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new HistoryAIError(`Windows SAPI failed: ${stderr.trim() || `exit ${code}`}`, { code: 'TTS_FAILED' }));
    });
  });
}

export class WindowsSapiTtsProvider {
  constructor(config = {}, rootDir = ROOT_DIR) {
    this.id = 'windows-sapi';
    this.config = config;
    this.helper = path.join(rootDir, 'tools', 'windows-sapi.ps1');
  }

  async synthesize({ textPath, audioPath, marksPath }) {
    if (process.platform !== 'win32' || !(await exists(WINDOWS_POWERSHELL))) {
      throw new BlockedError('Windows SAPI is not available on this machine.', {
        code: 'TTS_PROVIDER_UNAVAILABLE',
        action: 'Configure another TTS provider, or run on Windows with System.Speech installed.',
      });
    }
    const args = [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', this.helper,
      '-InputTextPath', textPath,
      '-OutputWavPath', audioPath,
      '-OutputMarksPath', marksPath,
      '-Rate', String(this.config.rate ?? 0),
      '-Volume', String(this.config.volume ?? 100),
    ];
    if (!this.config.voice && this.config.language) {
      const response = await this.listVoices();
      const voices = Array.isArray(response) ? response : [response];
      const voice = voices.find(v => v.enabled && v.culture?.toLowerCase() === this.config.language.toLowerCase());
      if (!voice) throw new BlockedError(`Windows chưa có giọng đọc cho ${this.config.language}.`, { code: 'TTS_LANGUAGE_UNAVAILABLE', action: 'Chọn giọng đúng ngôn ngữ hoặc tải tệp giọng đọc trong Sửa kịch bản.' });
      args.push('-Voice', voice.name);
    }
    if (this.config.voice) args.push('-Voice', this.config.voice);
    await runProcess(WINDOWS_POWERSHELL, args);
    return { audioPath, marksPath };
  }

  async listVoices() {
    const result = await runProcess(WINDOWS_POWERSHELL, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', this.helper, '-ListVoices',
    ]);
    return JSON.parse(result.stdout || '[]');
  }
}
