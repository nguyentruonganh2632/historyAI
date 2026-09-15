import path from 'node:path';
import { exists, atomicWriteJson } from '../../core/fs.mjs';
import { BlockedError } from '../../core/errors.mjs';
import { runFfmpeg } from '../../media/ffmpeg.mjs';

export class ImportedTtsProvider {
  constructor() { this.id = 'imported-audio'; }
  async synthesize({ audioPath, marksPath, projectDir }) {
    const input = path.join(projectDir, 'input', 'narration-audio');
    if (!await exists(input)) throw new BlockedError('Chưa có tệp giọng đọc.', { code: 'AUDIO_REQUIRED', action: 'Mở Sửa kịch bản và tải tệp WAV hoặc MP3 khớp với lời thuyết minh.' });
    await runFfmpeg(['-y', '-protocol_whitelist', 'file,pipe', '-i', input, '-vn', '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', audioPath]);
    await atomicWriteJson(marksPath, { provider: this.id, marks: [], note: 'Imported audio has no native word marks; the timing stage aligns it with faster-whisper.' });
    return { audioPath, marksPath };
  }
}
