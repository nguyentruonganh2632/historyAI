import { spawn } from 'node:child_process';
import path from 'node:path';
import { exists, readJson } from '../../core/fs.mjs';
import { BlockedError, HistoryAIError } from '../../core/errors.mjs';

function run(command, args, { env, timeoutMs = 45 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, env });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new HistoryAIError('Faster-whisper xử lý quá thời gian cho phép.', { code: 'ALIGNMENT_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new HistoryAIError(`Không căn được timestamp bằng faster-whisper: ${stderr.trim() || `exit ${code}`}`, { code: 'ALIGNMENT_FAILED' }));
    });
  });
}

export class FasterWhisperAlignmentProvider {
  constructor(config = {}, rootDir) {
    this.id = 'faster-whisper';
    this.config = config;
    this.python = path.join(rootDir, 'tools', 'alignment', '.venv', 'Scripts', 'python.exe');
    this.helper = path.join(rootDir, 'tools', 'align-narration.py');
    this.cacheDir = path.join(rootDir, 'tools', 'alignment', 'cache');
  }

  async align({ audioPath, outputPath, language = 'vi-VN', transcriptPath }) {
    if (!await exists(this.python) || !await exists(this.helper)) {
      throw new BlockedError('Faster-whisper chưa được cài cho HistoryAI.', {
        code: 'ALIGNMENT_PROVIDER_UNAVAILABLE',
        action: 'Cài faster-whisper trong tools/alignment rồi chạy lại từ bước căn thời gian.',
      });
    }
    const args = [
      this.helper,
      '--audio', audioPath,
      '--output', outputPath,
      '--model', this.config.model || 'small',
      '--language', String(language).split('-')[0].toLowerCase(),
      '--cache', this.cacheDir,
      '--transcript-file', transcriptPath,
    ];
    await run(this.python, args, {
      env: { ...process.env, HF_HOME: this.cacheDir, HF_HUB_DISABLE_SYMLINKS_WARNING: '1', PYTHONUTF8: '1' },
    });
    return readJson(outputPath);
  }
}
