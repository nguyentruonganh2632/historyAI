import { WindowsSapiTtsProvider } from './tts/windows-sapi.mjs';
import { SyntheticTtsProvider } from './tts/synthetic.mjs';
import { LocalCardVisualProvider } from './visual/local-card.mjs';
import { FlowCliVisualProvider } from './visual/flow-cli.mjs';
import { FlowManifestVisualProvider } from './visual/flow-manifest.mjs';
import { HistoryAIError } from '../core/errors.mjs';
import { assertProvider } from './contracts.mjs';
import { ImportedTtsProvider } from './tts/imported.mjs';
import { FlowBrowserVisualProvider } from './visual/flow-browser.mjs';
import { VieneuTurboTtsProvider } from './tts/vieneu-turbo.mjs';
import { FasterWhisperAlignmentProvider } from './alignment/faster-whisper.mjs';
import { GflowCliVisualProvider } from './visual/gflow-cli.mjs';

export function createProviders(config, rootDir, overrides = {}) {
  const ttsId = overrides.tts || config.providers.tts;
  const visualId = overrides.visual || config.providers.visual;
  const tts = {
    'vieneu-turbo': () => new VieneuTurboTtsProvider(config.tts, rootDir),
    'windows-sapi': () => new WindowsSapiTtsProvider({ ...config.tts, language: config.language }, rootDir),
    'imported-audio': () => new ImportedTtsProvider(),
    synthetic: () => new SyntheticTtsProvider(config.tts),
    'synthetic-test-tone': () => new SyntheticTtsProvider(config.tts),
  }[ttsId];
  const visual = {
    'local-card': () => new LocalCardVisualProvider(config.visual),
    'flow-cli': () => new FlowCliVisualProvider(config.visual),
    'flow-manifest': () => new FlowManifestVisualProvider(config.visual),
    'flow-browser': () => new FlowBrowserVisualProvider(config.visual, rootDir),
    'gflow-cli': () => new GflowCliVisualProvider(config.visual, rootDir),
  }[visualId];
  if (!tts) throw new HistoryAIError(`Unknown TTS provider: ${ttsId}`, { code: 'UNKNOWN_TTS_PROVIDER' });
  if (!visual) throw new HistoryAIError(`Unknown visual provider: ${visualId}`, { code: 'UNKNOWN_VISUAL_PROVIDER' });
  const ttsProvider = assertProvider(tts(), 'tts');
  const alignmentProvider = assertProvider(new FasterWhisperAlignmentProvider(config.timing, rootDir), 'alignment');
  const visualProvider = visual();
  assertProvider(visualProvider, visualProvider.kind === 'batch-manifest' ? 'visualBatch' : 'visualImmediate');
  return { tts: ttsProvider, alignment: alignmentProvider, visual: visualProvider, ids: { tts: ttsId, alignment: alignmentProvider.id, visual: visualId } };
}
