export const PIPELINE_STAGES = Object.freeze([
  'research',
  'fact_check',
  'script',
  'tts',
  'timing',
  'beats',
  'storyboard',
  'prompting',
  'visuals',
  'qa',
  'subtitles',
  'render',
  'validation',
]);

export const STAGE_STATUS = Object.freeze([
  'pending',
  'running',
  'succeeded',
  'failed',
  'blocked',
  'stale',
  'skipped',
]);

export function createStageRecord(id) {
  return {
    id,
    status: 'pending',
    attempts: 0,
    inputFingerprint: null,
    workerVersion: null,
    provider: null,
    startedAt: null,
    finishedAt: null,
    outputs: [],
    error: null,
  };
}
