import path from 'node:path';
import { readWavInfo } from '../media/wav.mjs';
import { atomicWriteJson, readJson } from '../core/fs.mjs';

export class TtsAgent {
  constructor() {
    this.id = 'tts';
    this.version = '1.0.0';
  }

  async run(context) {
    const textPath = path.join(context.paths.artifacts, 'scripts', 'narration.txt');
    const audioPath = path.join(context.paths.artifacts, 'audio', 'narration.wav');
    const marksPath = path.join(context.paths.artifacts, 'audio', 'native-marks.json');
    await context.providers.tts.synthesize({ textPath, audioPath, marksPath, projectDir: context.paths.projectDir });
    const wav = await readWavInfo(audioPath);
    const nativeMarks = await readJson(marksPath);
    const manifestPath = path.join(context.paths.artifacts, 'audio', 'audio-manifest.json');
    await atomicWriteJson(manifestPath, {
      schemaVersion: 1,
      provider: context.providers.tts.id,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample,
      voice: nativeMarks.voice || null,
      culture: nativeMarks.culture || null,
      timingMarks: nativeMarks.marks?.length || 0,
      masterTimeline: true,
    });
    return {
      provider: context.providers.tts.id,
      artifacts: [
        { id: 'tts.audio', kind: 'narration-audio', path: audioPath },
        { id: 'tts.native_marks', kind: 'speech-marks', path: marksPath },
        { id: 'tts.manifest', kind: 'audio-manifest', path: manifestPath },
      ],
    };
  }
}
