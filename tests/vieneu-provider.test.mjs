import test from 'node:test';
import assert from 'node:assert/strict';
import { VieneuTurboTtsProvider } from '../app/src/providers/tts/vieneu-turbo.mjs';

test('VieNeu provider exposes installed Vietnamese preset voices without loading the model', async () => {
  const provider = new VieneuTurboTtsProvider({}, 'D:\\HistoryAI');
  const voices = await provider.listVoices();
  assert.ok(voices.length >= 20);
  assert.ok(voices.some(voice => voice.name === 'Minh Quân' && voice.provider === 'vieneu-turbo'));
});
