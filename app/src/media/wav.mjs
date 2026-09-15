import { readFile } from 'node:fs/promises';
import { atomicWriteFile } from '../core/fs.mjs';
import { ValidationError } from '../core/errors.mjs';

export async function readWavInfo(target) {
  const buffer = await readFile(target);
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new ValidationError(`Not a readable WAV file: ${target}`, { code: 'INVALID_WAV' });
  }

  let offset = 12;
  let format;
  let dataBytes;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32LE(offset + 4);
    const content = offset + 8;
    if (id === 'fmt ' && length >= 16) {
      format = {
        audioFormat: buffer.readUInt16LE(content),
        channels: buffer.readUInt16LE(content + 2),
        sampleRate: buffer.readUInt32LE(content + 4),
        byteRate: buffer.readUInt32LE(content + 8),
        blockAlign: buffer.readUInt16LE(content + 12),
        bitsPerSample: buffer.readUInt16LE(content + 14),
      };
    }
    if (id === 'data') dataBytes = Math.min(length, buffer.length - content);
    offset = content + length + (length % 2);
  }
  if (!format?.byteRate || dataBytes === undefined) {
    throw new ValidationError(`WAV chunks are incomplete: ${target}`, { code: 'INVALID_WAV_CHUNKS' });
  }
  return { ...format, dataBytes, durationMs: Math.round((dataBytes / format.byteRate) * 1000) };
}

export async function writeSyntheticNarration(target, durationMs, { sampleRate = 24_000 } = {}) {
  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const sampleCount = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dataSize = sampleCount * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  // A quiet tone makes the test track detectable without pretending to be speech.
  for (let index = 0; index < sampleCount; index += 1) {
    const seconds = index / sampleRate;
    const envelope = Math.sin(Math.PI * Math.min(1, seconds / 0.08))
      * Math.sin(Math.PI * Math.min(1, (durationMs / 1000 - seconds) / 0.08));
    const sample = Math.round(700 * envelope * Math.sin(2 * Math.PI * 220 * seconds));
    buffer.writeInt16LE(sample, 44 + index * 2);
  }
  await atomicWriteFile(target, buffer);
}
