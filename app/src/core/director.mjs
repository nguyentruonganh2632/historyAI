import path from 'node:path';
import { PIPELINE_STAGES } from './contracts.mjs';
import { BlockedError } from './errors.mjs';
import { nowIso, sha256File, sha256Object, readJson, exists, resolveInside } from './fs.mjs';
import { intelligenceContext } from '../providers/intelligence.mjs';
import { createProviders } from '../providers/index.mjs';
import { ResearchAgent } from '../agents/research.mjs';
import { FactCheckAgent } from '../agents/fact-check.mjs';
import { ScriptAgent } from '../agents/script.mjs';
import { TtsAgent } from '../agents/tts.mjs';
import { TimingAgent } from '../agents/timing.mjs';
import { SemanticBeatSplitterAgent } from '../agents/semantic-beat-splitter.mjs';
import { VisualDirectorAgent } from '../agents/visual-director.mjs';
import { PromptingAgent } from '../agents/prompting.mjs';
import { GenerationAgent } from '../agents/generation.mjs';
import { QaAgent } from '../agents/qa.mjs';
import { SubtitleAgent } from '../agents/subtitles.mjs';
import { RenderAgent } from '../agents/render.mjs';
import { ValidationAgent } from '../agents/validation.mjs';
import { readSceneManifest, sceneManifestDependencyHash } from './scene-manifest.mjs';
import { loadStyleBible } from './style-bible.mjs';

const AGENT_FACTORIES = {
  research: () => new ResearchAgent(),
  fact_check: () => new FactCheckAgent(),
  script: () => new ScriptAgent(),
  tts: () => new TtsAgent(),
  timing: () => new TimingAgent(),
  beats: () => new SemanticBeatSplitterAgent(),
  storyboard: () => new VisualDirectorAgent(),
  prompting: () => new PromptingAgent(),
  visuals: () => new GenerationAgent(),
  qa: () => new QaAgent(),
  subtitles: () => new SubtitleAgent(),
  render: () => new RenderAgent(),
  validation: () => new ValidationAgent(),
};

function stageConfiguration(stageId, loaded, providers) {
  const config = loaded.config;
  const map = {
    research: { provider: config.providers.research, sources: loaded.project.metadata?.sources || [] },
    fact_check: { provider: config.providers.factCheck },
    script: { language: config.language },
    tts: { provider: providers.ids.tts, settings: config.tts },
    timing: { provider: config.providers.timing },
    beats: { semanticSegmentation: true },
    storyboard: {
      timing: config.timing,
      era: loaded.project.metadata?.era,
      location: loaded.project.metadata?.location,
      visualStyle: loaded.project.metadata?.visualStyle,
      budget: config.budget,
      visualProvider: providers.ids.visual,
    },
    prompting: { model: config.visual.model, visualStyle: loaded.project.metadata?.visualStyle, budget: config.budget },
    visuals: { provider: providers.ids.visual, settings: config.visual },
    qa: { provider: providers.ids.visual, settings: config.qa, maxAttempts: config.visual.maxAttempts },
    subtitles: { language: config.language, settings: config.subtitles },
    render: { renderer: config.providers.renderer, settings: config.render, audio: config.audio, transitions: config.transitions, qa: config.qa },
    validation: { settings: config.render, subtitles: config.subtitles, qa: config.qa },
  };
  return map[stageId] || {};
}

function errorRecord(error) {
  return {
    kind: error instanceof BlockedError ? 'required_action' : error.retryable ? 'transient' : 'failure',
    code: error.code || 'UNEXPECTED_ERROR',
    message: error.message,
    retryable: Boolean(error.retryable),
    action: error.action || null,
    details: error.details || {},
  };
}

function invalidateFrom(state, index) {
  for (let position = index; position < PIPELINE_STAGES.length; position += 1) {
    const stage = state.stages[PIPELINE_STAGES[position]];
    stage.status = stage.status === 'pending' ? 'pending' : 'stale';
    stage.inputFingerprint = null;
    stage.finishedAt = null;
    stage.error = null;
  }
}

export class Director {
  constructor(store, { onEvent } = {}) {
    this.store = store;
    this.onEvent = onEvent || (() => {});
  }

  async inputFingerprint(loaded, stageId, agent, providers, directorOptions = {}) {
    const stageIndex = PIPELINE_STAGES.indexOf(stageId);
    const dependencyArtifacts = [];
    let canonicalSceneHash;
    for (let index = 0; index < stageIndex; index += 1) {
      const dependencyStage = loaded.state.stages[PIPELINE_STAGES[index]];
      for (const artifactId of dependencyStage.outputs || []) {
        const artifact = loaded.state.artifacts[artifactId];
        if (artifact) {
          if (artifactId === 'scene.manifest') {
            canonicalSceneHash ||= sceneManifestDependencyHash(await readSceneManifest(loaded.paths.artifacts), stageId);
            dependencyArtifacts.push({ id: artifactId, sha256: canonicalSceneHash });
          } else dependencyArtifacts.push({ id: artifactId, sha256: artifact.sha256 });
        }
      }
    }
    const productionAssets = [];
    if (stageIndex >= PIPELINE_STAGES.indexOf('render')) {
      const configured = [loaded.config.audio?.musicPath, ...(loaded.config.audio?.sfxEvents || []).map(event => event.asset)].filter(Boolean);
      for (const relative of configured) {
        try {
          const target = resolveInside(loaded.paths.projectDir, relative);
          productionAssets.push({ path: relative, sha256: await exists(target) ? await sha256File(target) : null });
        } catch { productionAssets.push({ path: relative, sha256: null }); }
      }
    }
    return sha256Object({
      stageId,
      workerVersion: agent.version,
      inputScript: await sha256File(path.join(loaded.paths.input, 'script.txt')),
      dependencyArtifacts,
      config: stageConfiguration(stageId, loaded, providers),
      ai: loaded.config.ai,
      aiIdentity: providers.ai ? { kind: providers.ai.settings.kind, endpoint: providers.ai.settings.endpoint, model: providers.ai.settings.model, visionModel: providers.ai.settings.visionModel } : null,
      overrides: stageIndex >= PIPELINE_STAGES.indexOf('prompting') ? await readJson(path.join(loaded.paths.input, 'prompt-overrides.json'), {}) : undefined,
      referenceImages: stageIndex >= PIPELINE_STAGES.indexOf('storyboard') ? await readJson(path.join(loaded.paths.input, 'reference-images.json'), { schemaVersion: 1, images: [] }) : undefined,
      styleBible: stageIndex >= PIPELINE_STAGES.indexOf('storyboard') ? await readJson(path.join(loaded.paths.input, 'style-bible.json'), null) : undefined,
      productionAssets,
      importedAudio: stageIndex >= PIPELINE_STAGES.indexOf('tts') && providers.ids.tts === 'imported-audio' && await exists(path.join(loaded.paths.input, 'narration-audio')) ? await sha256File(path.join(loaded.paths.input, 'narration-audio')) : undefined,
      executionScope: stageId === 'visuals' && directorOptions.onlySceneIds?.length ? [...directorOptions.onlySceneIds].sort() : null,
    });
  }

  async emit(projectId, type, data = {}) {
    await this.store.event(projectId, type, data);
    this.onEvent({ at: nowIso(), type, projectId, ...data });
  }

  async run(projectId, options = {}) {
    let loaded = await this.store.load(projectId);
    const until = options.until || 'validation';
    const untilIndex = PIPELINE_STAGES.indexOf(until);
    if (untilIndex === -1) throw new Error(`Unknown stage: ${until}`);
    const fromIndex = options.from ? PIPELINE_STAGES.indexOf(options.from) : -1;
    if (options.from && fromIndex === -1) throw new Error(`Unknown stage: ${options.from}`);
    const forceVisualsIndex = options.forceVisuals || options.forceSceneIds?.length || options.onlySceneIds?.length ? PIPELINE_STAGES.indexOf('visuals') : -1;

    const lockToken = await this.store.acquireLock(projectId, loaded.config.director.lockStaleAfterMs);
    try {
      loaded = await this.store.load(projectId);
      const remembered = loaded.state.lastProviders || {};
      const providers = createProviders(loaded.config, this.store.rootDir, {
        tts: options.ttsProvider || remembered.tts,
        visual: options.visualProvider || remembered.visual,
      });
      providers.ai = options.disableAi ? null : await intelligenceContext(this.store.rootDir, loaded.config);
      if (providers.ai) providers.ai.cacheDir = path.join(loaded.paths.artifacts, 'ai-cache');
      const reasoningStages = new Set(loaded.config.ai?.reasoningStages || ['research', 'fact_check', 'script', 'storyboard', 'prompting', 'qa']);
      if (untilIndex >= PIPELINE_STAGES.indexOf('storyboard')) await loadStyleBible(loaded.paths, loaded.project);
      if (fromIndex >= 0) invalidateFrom(loaded.state, fromIndex);
      if (forceVisualsIndex >= 0) invalidateFrom(loaded.state, forceVisualsIndex);
      loaded.state.status = 'running';
      loaded.state.blocked = null;
      loaded.state.runCount += 1;
      loaded.state.lastProviders = providers.ids;
      await this.store.saveState(projectId, loaded.state);
      await this.emit(projectId, 'run.started', { runCount: loaded.state.runCount, until, providers: providers.ids });

      for (let index = 0; index <= untilIndex; index += 1) {
        if (options.shouldPause?.()) {
          loaded.state.status = 'paused';
          await this.store.saveState(projectId, loaded.state);
          await this.emit(projectId, 'run.paused', { reason: 'user-request' });
          return { projectId, status: 'paused', through: loaded.state.currentStage };
        }
        const stageId = PIPELINE_STAGES[index];
        const agent = AGENT_FACTORIES[stageId]();
        let stage = loaded.state.stages[stageId];
        const fingerprint = await this.inputFingerprint(loaded, stageId, agent, providers, options);

        if (stage.status === 'succeeded'
          && stage.inputFingerprint === fingerprint
          && await this.store.verifyStageOutputs(projectId, stage, loaded.state)) {
          await this.emit(projectId, 'stage.skipped', { stageId, reason: 'unchanged-and-verified' });
          continue;
        }
        if (stage.status === 'succeeded' || stage.status === 'blocked' || stage.status === 'failed') {
          invalidateFrom(loaded.state, index);
          stage = loaded.state.stages[stageId];
        }

        const maxStageAttempts = loaded.config.director.stageAttempts || 1;
        let attemptsThisRun = 0;
        let finished = false;
        while (!finished) {
          attemptsThisRun += 1;
          stage.status = 'running';
          stage.attempts += 1;
          stage.inputFingerprint = fingerprint;
          stage.workerVersion = agent.version;
          stage.startedAt = nowIso();
          stage.finishedAt = null;
          stage.error = null;
          loaded.state.currentStage = stageId;
          await this.store.saveState(projectId, loaded.state);
          await this.emit(projectId, 'stage.started', { stageId, attempt: stage.attempts, workerVersion: agent.version });

          try {
            const result = await agent.run({
              ...loaded,
              providers: { ...providers, ai: reasoningStages.has(stageId) ? providers.ai : null },
              directorOptions: options,
            });
            const outputIds = await this.store.registerArtifacts(
              projectId, stageId, result.artifacts || [], loaded.state,
            );
            stage.outputs = outputIds;
            stage.provider = result.provider || null;
            stage.status = 'succeeded';
            stage.finishedAt = nowIso();
            stage.error = null;
            loaded.state.currentStage = stageId;
            await this.store.saveState(projectId, loaded.state);
            await this.emit(projectId, 'stage.succeeded', { stageId, outputs: outputIds });
            finished = true;
          } catch (error) {
            stage.error = errorRecord(error);
            stage.finishedAt = nowIso();
            if (error instanceof BlockedError) {
              stage.status = 'blocked';
              loaded.state.status = 'blocked';
              loaded.state.blocked = { stageId, ...stage.error };
              await this.store.saveState(projectId, loaded.state);
              await this.emit(projectId, 'stage.blocked', { stageId, error: stage.error });
              return { projectId, status: 'blocked', stageId, blocked: loaded.state.blocked };
            }
            if (error.retryable && attemptsThisRun < maxStageAttempts) {
              stage.status = 'pending';
              await this.store.saveState(projectId, loaded.state);
              await this.emit(projectId, 'stage.retrying', { stageId, error: stage.error });
              continue;
            }
            stage.status = 'failed';
            loaded.state.status = 'failed';
            await this.store.saveState(projectId, loaded.state);
            await this.emit(projectId, 'stage.failed', { stageId, error: stage.error });
            throw error;
          }
        }
      }

      loaded.state.status = until === 'validation' ? 'completed' : 'paused';
      loaded.state.currentStage = until;
      loaded.state.blocked = null;
      await this.store.saveState(projectId, loaded.state);
      await this.emit(projectId, 'run.finished', { status: loaded.state.status, through: until });
      return { projectId, status: loaded.state.status, through: until, output: until === 'validation' ? path.join(loaded.paths.output, 'test.mp4') : null };
    } finally {
      await this.store.releaseLock(projectId, lockToken);
    }
  }
}
