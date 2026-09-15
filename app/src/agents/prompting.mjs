import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, ensureDir, exists, sha256Object } from '../core/fs.mjs';
import { readJson } from '../core/fs.mjs';
import { readSceneManifest } from '../core/scene-manifest.mjs';
import { loadStyleBible, stylePromptPrefix } from '../core/style-bible.mjs';
import { referenceCatalog, referencesForScene, matchSceneReferences, MAX_SCENE_REFERENCES } from '../core/reference-manager.mjs';
import { guardVisualPrompt } from '../core/prompt-guard.mjs';
import { isInvalidAiOutput } from '../providers/intelligence.mjs';

// How many finished scenes to persist between checkpoints. `prompting` is the most expensive
// stage per scene (one text-model call each) and a full project can run hundreds of scenes, so a
// crash at the last scene must not discard the calls already paid for. Ten bounds the loss to a
// few calls without rewriting the manifest on every iteration.
const CHECKPOINT_EVERY = 10;

// Everything that determines a scene's prompt: the scene itself plus the reference set it matched.
// The fields this agent writes back into the scene are excluded on purpose — a resumed run reads
// those fields from the manifest the previous run wrote, so hashing them would make the key differ
// from the one recorded and the checkpoint would never be reused.
function checkpointKey(scene, referenceIds) {
  const { prompt, original_prompt, scene_status, reference_ids, ...source } = scene;
  return sha256Object({ scene: source, referenceIds });
}

export class PromptingAgent {
  constructor() {
    this.id = 'prompting';
    this.version = '9.0.1';
  }

  async run(context) {
    const storyboard = await readSceneManifest(context.paths.artifacts);
    const promptDirectory = path.join(context.paths.artifacts, 'prompts', 'scenes');
    await ensureDir(promptDirectory);
    const prompts = [];
    const artifacts = [];
    const referenceOverflow = [];
    const overrides = await readJson(path.join(context.paths.input, 'prompt-overrides.json'), {});
    const references = await referenceCatalog(context.paths);
    const styleBible = await loadStyleBible(context.paths, context.project);
    const stylePrefix = stylePromptPrefix(styleBible);
    const visualStyle = context.project.metadata?.visualStyle || 'cinematic-documentary';
    const outputPath = path.join(context.paths.artifacts, 'prompts', 'prompts.json');
    const scenePath = path.join(context.paths.artifacts, 'scenes', 'scene-manifest.json');
    const writeManifest = async () => {
      await atomicWriteJson(outputPath, { schemaVersion: 4, sceneManifest: 'artifacts/scenes/scene-manifest.json', visualStyle, styleBible, stylePrefix, referenceImages: references.images, maxSceneReferences: Number(context.config.visual?.maxSceneReferences) || MAX_SCENE_REFERENCES, referenceOverflow, checkpoints: checkpoint, prompts });
      await atomicWriteJson(scenePath, storyboard);
    };

    // Resume finished scenes instead of paying the text model for them again. The scene manifest
    // carries the prompt the previous run wrote, so a run that died at the last scene restarts
    // near where it stopped rather than at scene one.
    const previousManifest = await readJson(outputPath, null);
    const checkpoint = previousManifest?.checkpoints || {};
    // Entries already written to a checkpoint and not yet folded into this run's `prompts`.
    const fresh = [];
    let sinceCheckpoint = 0;
    for (const [sceneIndex, scene] of storyboard.scenes.entries()) {
      const isVideo = scene.media_type === 'VIDEO';
      const isStrictIllustration = styleBible.style_qa_required === true;
      const selectedReferences = referencesForScene(scene, references.images, { maxReferences: context.config.visual?.maxSceneReferences });
      // Attaching more than the host accepts makes Flow drop references silently, which surfaces
      // later as unexplained identity drift. Record the overflow so the operator can reorder the
      // project manifest (first entries win) instead of debugging a mystery.
      const matchedReferenceCount = matchSceneReferences(scene, references.images).length;
      if (matchedReferenceCount > selectedReferences.length) {
        referenceOverflow.push({ sceneId: scene.id, matched: matchedReferenceCount, attached: selectedReferences.length });
      }
      const referenceIds = selectedReferences.map(reference => reference.id);
      const promptFile = path.join(promptDirectory, `${scene.id}.txt`);
      const key = checkpointKey(scene, referenceIds);
      const recorded = checkpoint[scene.id];
      // A checkpoint is reusable only when it was produced by this same worker version from the
      // same scene and references, and the prompt file it claims to have written still exists.
      if (recorded && recorded.key === key && recorded.workerVersion === this.version && await exists(promptFile)) {
        scene.prompt = recorded.prompt.text;
        scene.original_prompt ||= recorded.prompt.text;
        scene.scene_status = scene.scene_status === 'PLANNED' ? 'PROMPT_READY' : scene.scene_status;
        prompts.push(recorded.prompt);
        artifacts.push({ id: `prompt.${scene.id}`, kind: 'visual-prompt', path: promptFile });
        continue;
      }
      const referenceBlock = selectedReferences.length ? `[CANONICAL REFERENCES] ${selectedReferences.map(reference => `${reference.entity_type}:${reference.entity_id || reference.originalName}${reference.description ? ` — ${reference.description}` : ''}${reference.visual_constraints ? `; constraints: ${reference.visual_constraints}` : ''}${reference.prompt_fragment ? `; ${reference.prompt_fragment}` : ''}`).join(' | ')}.` : '';
      const previousScene = storyboard.scenes[sceneIndex - 1] || null;
      const nextScene = storyboard.scenes[sceneIndex + 1] || null;
      const mediaModel = isVideo ? (context.config.visual.videoModel || 'flow-video') : context.config.visual.model;
      let text = [
        isVideo
          ? `Create one continuous 16:9 ${isStrictIllustration ? 'animated' : 'documentary'} video shot in Google Flow at the selected native duration of ${Number(scene.flow_video_duration_seconds || scene.durationMs / 1000).toFixed(0)} seconds, covering the complete ${Number(scene.durationMs / 1000).toFixed(2)} second spoken window. ${isStrictIllustration ? `Render every frame only as ${styleBible.render_style}; it is animation, never filmed footage.` : ''} Use restrained motion and do not add titles or dialogue.`
          : `Create one 16:9 ${isStrictIllustration ? `illustrated image rendered only as ${styleBible.render_style}` : 'cinematic documentary image'} in Google Flow for this ${scene.media_type || 'IMAGE'} beat.`,
        ...(selectedReferences.length ? ['REFERENCE IMAGES ARE ATTACHED: use them as the binding source for the named recurring entities and shared art style. Preserve identity, proportions, clothing, palette, and rendering technique; adapt pose, expression, camera, and setting only.'] : []),
        `MAIN SUBJECT: ${scene.primarySubject || scene.visualIntent}.`,
        `VISIBLE ACTION: ${scene.primaryAction || scene.visualIntent}.`,
        `SETTING: ${scene.setting || scene.location}. PERIOD: ${scene.era}.`,
        `MUST SHOW: ${scene.requiredElements.join('; ')}.`,
        `Composition: ${scene.shot.framing}, ${scene.shot.lens} lens feel, ${scene.shot.movement}.`,
        `STYLE CONTINUITY: ${scene.continuity.palette}.`,
        `MUST NOT SHOW: ${scene.forbiddenElements.join('; ')}.`,
        `The frame must directly illustrate this narration beat: "${scene.narrationExcerpt}". Context only: "${scene.surroundingNarration || scene.narrationExcerpt}". Do not turn it into a generic landscape, unrelated crowd, map, montage, or symbolic substitute.`,
        isVideo
          ? (isStrictIllustration
            ? 'Use clearly drawn materials, illustrated clothing and architecture, painted lighting, stable animation, and no written text. Never show actors, live action, photographic skin, or filmed footage. Generated audio will be muted; communicate the beat visually.'
            : 'Use natural materials, credible clothing and architecture, physically plausible light, stable camera motion, and no written text. Generated audio will be muted; communicate the beat visually.')
          : (isStrictIllustration
            ? 'Use clearly drawn materials, illustrated clothing and architecture, painted lighting, and no written text. Never show actors, live action, photographic skin, or filmed footage.'
            : 'Use natural materials, credible clothing and architecture, physically plausible light, and no written text.'),
      ].join(' ');
      let acceptanceCriteria = [
        ...(styleBible.style_qa_required ? [`Every visible subject matches this required visual medium: ${styleBible.render_style}`, `No frame contains any forbidden visual medium: ${styleBible.forbidden_visual_media}`] : []),
        `The ${isVideo ? 'video' : 'image'} visibly shows ${scene.primarySubject || scene.visualIntent}`,
        `The ${isVideo ? 'video' : 'image'} visibly shows ${scene.primaryAction || scene.visualIntent}`,
        ...scene.requiredElements.map(item => `The ${isVideo ? 'video' : 'image'} contains ${item}`),
      ].slice(0, 8);
      if (context.providers.ai && !overrides[scene.id]) {
        let result;
        try { result = await context.providers.ai.json(
          `Write one production-ready English Google Flow ${isVideo ? (isStrictIllustration ? 'animated video' : 'documentary video') : (isStrictIllustration ? 'illustration' : 'image')} prompt. Return {text:string,acceptanceCriteria:string[]}. The required visual medium in the Style Bible is immutable: repeat it explicitly in the first and last sentence, and reject all forbidden visual media. Never translate "2D animation" into cinematic realism, live action, real actors or photographic humans. Do not use photographic or live-action production vocabulary anywhere in a strict illustrated prompt. The first sentence must also state the primary subject, its visible action, and the exact setting. Illustrate only the timed beat. Preserve every MUST SHOW item. Never weaken a named event into a generic landscape, crowd, montage, map, mood, or metaphor. Historical uncertainty may obscure an unsupported face but must not remove the narrated person or action. Keep text between 250 and 2200 characters. acceptanceCriteria must contain 3-8 concrete visible facts including the visual medium when style QA is required. No captions, logos, modern artifacts, or written text.${isVideo ? ` Motion and camera movement must remain stable, restrained, and ${isStrictIllustration ? 'animation-appropriate' : 'documentary-like'}; do not request speech or generated audio.` : ''}`,
          { scene, draft: text, styleBible, previous_scene_summary: previousScene && { narration: previousScene.narration, location: previousScene.location, setting: previousScene.setting, visual_subject: previousScene.visual_subject }, next_scene_summary: nextScene && { narration: nextScene.narration, location: nextScene.location, setting: nextScene.setting, visual_subject: nextScene.visual_subject }, referenceImages: selectedReferences.map(image => ({ id: image.id, entity_type: image.entity_type, entity_id: image.entity_id, description: image.description, historical_notes: image.historical_notes, visual_constraints: image.visual_constraints })) },
          { validate: v => typeof v.text === 'string' && v.text.length >= 250 && v.text.length <= 2200 && Array.isArray(v.acceptanceCriteria) && v.acceptanceCriteria.length >= 3 && v.acceptanceCriteria.length <= 8 && v.acceptanceCriteria.every(x => typeof x === 'string' && x.length >= 5) },
        ); } catch (error) {
          if (!isInvalidAiOutput(error)) throw error;
          result = { text, acceptanceCriteria, fallback: true, errorCode: error.code };
        }
        if (isStrictIllustration) {
          // Keep the deterministic medium-safe scene prompt. A text model may
          // reintroduce photographic production language even when asked not to.
          acceptanceCriteria = [
            `Every visible subject matches this required visual medium: ${styleBible.render_style}`,
            `No frame contains any forbidden visual medium: ${styleBible.forbidden_visual_media}`,
            ...result.acceptanceCriteria,
          ].slice(0, 8);
        } else {
          text = result.text;
          acceptanceCriteria = result.acceptanceCriteria;
        }
      }
      const guarded = guardVisualPrompt({
        scene,
        draft: [`[HISTORICAL PERIOD] ${styleBible.historical_period}.`, `[SCENE] ${overrides[scene.id] || text}`, `[CAMERA] ${scene.shot_type}; ${scene.camera_direction}.`, `[CONTINUITY] Preserve time of day, weather, location, uniforms, recurring character appearance, and major visual state from adjacent scenes unless narration explicitly changes them.`].filter(Boolean).join(' '),
        styleBible,
        referenceBlock,
        isVideo,
        sanitizeConflicts: Boolean(overrides[scene.id]),
      });
      text = guarded.text;
      if (!guarded.report.passed) throw new Error(`Prompt Guard rejected ${scene.id}: incomplete visual contract.`);
      await atomicWriteFile(promptFile, `${text}\n`);
      const promptHash = sha256Object({ text, model: mediaModel });
      const promptRecord = {
        sceneId: scene.id,
        mediaType: scene.media_type || 'IMAGE',
        suggestedMotion: scene.suggested_motion || 'hold',
        text,
        promptHash,
        negative: scene.forbiddenElements,
        acceptanceCriteria,
        model: mediaModel,
        durationMs: scene.durationMs,
        promptFile: `artifacts/prompts/scenes/${scene.id}.txt`,
        referenceImageIds: referenceIds,
        promptGuard: guarded.report,
      };
      scene.original_prompt ||= text;
      scene.prompt = text;
      scene.scene_status = scene.scene_status === 'PLANNED' ? 'PROMPT_READY' : scene.scene_status;
      prompts.push(promptRecord);
      fresh.push({ sceneId: scene.id, key, workerVersion: this.version, prompt: promptRecord });
      artifacts.push({ id: `prompt.${scene.id}`, kind: 'visual-prompt', path: promptFile });
      sinceCheckpoint += 1;
      // Persist partway through, so a crash late in a long project keeps the calls already paid
      // for. The writes are ordered like the final ones: prompts.json first, then the scene
      // manifest, so a crash between them leaves a manifest the next run can still resume from.
      if (sinceCheckpoint >= CHECKPOINT_EVERY && sceneIndex < storyboard.scenes.length - 1) {
        for (const entry of fresh) checkpoint[entry.sceneId] = { key: entry.key, workerVersion: entry.workerVersion, prompt: entry.prompt };
        await writeManifest();
        fresh.length = 0;
        sinceCheckpoint = 0;
      }
    }
    for (const entry of fresh) checkpoint[entry.sceneId] = { key: entry.key, workerVersion: entry.workerVersion, prompt: entry.prompt };
    // Scenes that no longer exist (a re-planned storyboard) must not linger and be counted next run.
    const sceneIds = new Set(storyboard.scenes.map(scene => scene.id));
    for (const sceneId of Object.keys(checkpoint)) if (!sceneIds.has(sceneId)) delete checkpoint[sceneId];

    await writeManifest();
    artifacts.unshift({ id: 'prompt.manifest', kind: 'prompt-manifest', path: outputPath });
    artifacts.unshift({ id: 'scene.manifest', kind: 'scene-manifest', path: scenePath });
    return { artifacts };
  }
}
