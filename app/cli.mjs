#!/usr/bin/env node
import { copyFile, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { ProjectStore } from './src/core/project-store.mjs';
import { Director } from './src/core/director.mjs';
import { atomicWriteJson, exists, ROOT_DIR, sha256Object } from './src/core/fs.mjs';
import { HistoryAIError } from './src/core/errors.mjs';
import { DEMO_SCRIPT, DEMO_TITLE } from './src/demo.mjs';
import { ffmpegPath } from './src/media/ffmpeg.mjs';
import { WindowsSapiTtsProvider } from './src/providers/tts/windows-sapi.mjs';
import { loadEnvironment } from './src/core/config.mjs';
import {
  computeFlowBatchId,
  FLOW_BATCH_SCHEMA_VERSION,
} from './src/providers/visual/flow-manifest.mjs';
import { gflowExecutable, flowProjectId } from './src/providers/visual/gflow-cli.mjs';

function parse(argv) {
  const positionals = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      index += 1;
    } else flags[key] = true;
  }
  return { positionals, flags };
}

function printHelp() {
  console.log(`HistoryAI 0.1.0

Commands:
  historyai doctor
  historyai project new --title <title> (--script-file <path> | --script <text>)
  historyai projects
  historyai run <project-id> [--until <stage>] [--from <stage>]
      [--tts-provider vieneu-turbo|windows-sapi|imported-audio|synthetic]
      [--visual-provider gflow-cli|flow-browser|flow-cli|flow-manifest|local-card]
      [--force-visuals]
  historyai resume <project-id>
  historyai retry <project-id> --from <stage>
  historyai status <project-id> [--json]
  historyai flow ingest <project-id> --from <download-folder>
  historyai character create <project-id> --name <name> --face-prompt <text>
      [--body-prompt <description>] [--personality <notes>] [--voice <name>]
      [--model nano2|nanopro] [--aliases <a,b>]
  historyai character plan <project-id> [--plan] [--json]
  historyai character auto <project-id> [--model nano2|nanopro]
  historyai demo [--synthetic-tts]
  historyai serve [--port 4311]

Stages: research, fact_check, script, tts, timing, beats, storyboard, prompting,
        visuals, qa, subtitles, render, validation`);
}

function stageSummary(state) {
  return Object.values(state.stages).map((stage) => ({
    stage: stage.id,
    status: stage.status,
    attempts: stage.attempts,
    provider: stage.provider || '',
    error: stage.error?.code || '',
  }));
}

async function doctor() {
  await loadEnvironment(ROOT_DIR);
  const checks = [];
  checks.push({ check: 'Node.js >= 22', ok: Number(process.versions.node.split('.')[0]) >= 22, detail: process.version });
  checks.push({ check: 'FFmpeg local binary', ok: await exists(ffmpegPath), detail: ffmpegPath });
  checks.push({ check: 'Media probe (same FFmpeg)', ok: await exists(ffmpegPath), detail: 'Avoids a second, stale binary provenance chain' });
  const alignmentPython = path.join(ROOT_DIR, 'tools', 'alignment', '.venv', 'Scripts', 'python.exe');
  checks.push({ check: 'Faster-whisper alignment', ok: await exists(alignmentPython), detail: alignmentPython });
  try {
    const voices = await new WindowsSapiTtsProvider({}, ROOT_DIR).listVoices();
    checks.push({ check: 'Windows SAPI voices', ok: voices.length > 0, detail: voices.map((voice) => `${voice.name} (${voice.culture})`).join(', ') });
  } catch (error) {
    checks.push({ check: 'Windows SAPI voices', ok: false, detail: error.message });
  }
  const flowCommand = process.env.HISTORYAI_GFLOW_COMMAND || gflowExecutable(ROOT_DIR);
  checks.push({
    check: 'gflow CLI 0.73.2',
    ok: await exists(flowCommand),
    detail: await exists(flowCommand) ? flowCommand : 'Chưa cài (chỉ cần cho tạo hình Flow thật)',
  });
  console.table(checks);
  const requiredPassed = checks.slice(0, 4).every((check) => check.ok);
  if (!requiredPassed) process.exitCode = 1;
}

async function createProject(store, flags) {
  const title = flags.title;
  const script = flags.scriptFile
    ? await readFile(path.resolve(flags.scriptFile), 'utf8')
    : flags.script;
  const created = await store.create({ title, script });
  console.log(`Created project: ${created.project.id}`);
  console.log(created.paths.projectDir);
}

async function runProject(store, projectId, flags, resume = false) {
  if (!projectId) throw new Error('A project id is required.');
  const director = new Director(store, {
    onEvent: (event) => {
      if (event.type === 'stage.started') console.log(`→ ${event.stageId}`);
      if (event.type === 'stage.succeeded') console.log(`✓ ${event.stageId}`);
      if (event.type === 'stage.skipped') console.log(`↷ ${event.stageId} (unchanged)`);
    },
  });
  const result = await director.run(projectId, {
    until: flags.until,
    from: resume ? undefined : flags.from,
    ttsProvider: flags.ttsProvider,
    visualProvider: flags.visualProvider,
    forceVisuals: Boolean(flags.forceVisuals),
  });
  if (result.status === 'blocked') {
    console.log(`Paused at ${result.stageId}: ${result.blocked.message}`);
    console.log(result.blocked.action);
    process.exitCode = 2;
  } else {
    console.log(`Project ${result.status} through ${result.through}.`);
    if (result.output) console.log(result.output);
  }
}

async function showStatus(store, projectId, asJson) {
  const loaded = await store.load(projectId);
  if (asJson) {
    console.log(JSON.stringify({ project: loaded.project, state: loaded.state }, null, 2));
    return;
  }
  console.log(`${loaded.project.title} (${projectId})`);
  console.log(`Status: ${loaded.state.status}${loaded.state.currentStage ? ` · ${loaded.state.currentStage}` : ''}`);
  if (loaded.state.blocked) console.log(`Action required: ${loaded.state.blocked.action}`);
  console.table(stageSummary(loaded.state));
}

function flowIngestError(message, code, details = {}, cause) {
  return new HistoryAIError(message, { code, details, cause });
}

async function readFlowBatchManifest(manifestPath, label) {
  try {
    return JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw flowIngestError(`${label} Flow manifest is missing: ${manifestPath}`, 'FLOW_INGEST_MANIFEST_MISSING', {
        manifestPath,
      }, error);
    }
    throw flowIngestError(`${label} Flow manifest is not valid JSON: ${manifestPath}`, 'FLOW_INGEST_MANIFEST_INVALID', {
      manifestPath,
    }, error);
  }
}

function validateFlowBatchManifest(manifest, projectId, label) {
  if (manifest?.schemaVersion !== FLOW_BATCH_SCHEMA_VERSION
    || manifest.provider !== 'google-flow'
    || manifest.projectId !== projectId
    || typeof manifest.batchId !== 'string'
    || !manifest.batchId.startsWith('flow-')
    || !Array.isArray(manifest.jobs)
    || manifest.jobs.length === 0) {
    throw flowIngestError(`${label} Flow manifest has an unsupported or incomplete contract.`, 'FLOW_INGEST_MANIFEST_INVALID', {
      expectedSchemaVersion: FLOW_BATCH_SCHEMA_VERSION,
      projectId,
    });
  }

  const sceneIds = new Set();
  for (const job of manifest.jobs) {
    const assetType = job?.assetType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    const expectedFilename = `${job?.sceneId}.${assetType === 'VIDEO' ? 'mp4' : 'png'}`;
    if (!job
      || typeof job.sceneId !== 'string'
      || !/^scene-[0-9]{3,}$/.test(job.sceneId)
      || sceneIds.has(job.sceneId)
      || typeof job.model !== 'string'
      || typeof job.prompt !== 'string'
      || !['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'MAP', 'GRAPHIC'].includes(job.mediaType)
      || !['IMAGE', 'VIDEO'].includes(job.assetType)
      || (job.mediaType === 'VIDEO') !== (job.assetType === 'VIDEO')
      || !Number.isFinite(job.durationMs) || job.durationMs <= 0
      || !/^[a-f0-9]{64}$/.test(job.promptHash || '')
      || job.expectedFilename !== expectedFilename
      || job.status !== 'awaiting-generation') {
      throw flowIngestError(`${label} Flow manifest contains an invalid or duplicate job.`, 'FLOW_INGEST_MANIFEST_INVALID', {
        sceneId: job?.sceneId || null,
      });
    }
    sceneIds.add(job.sceneId);
  }

  const computedBatchId = computeFlowBatchId({ projectId, jobs: manifest.jobs, referenceImages: manifest.referenceImages || [] });
  if (manifest.batchId !== computedBatchId) {
    throw flowIngestError(`${label} Flow manifest content does not match its immutable batchId.`, 'FLOW_INGEST_MANIFEST_INVALID', {
      batchId: manifest.batchId,
      computedBatchId,
    });
  }
  return manifest;
}

export async function ingestFlow(store, projectId, sourceFolder, { quiet = false } = {}) {
  if (!sourceFolder) throw new Error('--from <download-folder> is required.');
  const initial = await store.load(projectId);
  const lockToken = await store.acquireLock(projectId, initial.config.director?.lockStaleAfterMs);
  try {
    const loaded = await store.load(projectId);
    const sourceDir = path.resolve(sourceFolder);
    let entries;
    try {
      entries = await readdir(sourceDir, { withFileTypes: true });
    } catch (error) {
      throw flowIngestError(`Unable to read the Flow download folder: ${sourceDir}`, 'FLOW_INGEST_SOURCE_UNAVAILABLE', {
        sourceDir,
      }, error);
    }
    const byBase = new Map(entries
      .filter((entry) => entry.isFile())
      .map((entry) => [entry.name.toLowerCase(), path.join(sourceDir, entry.name)]));

    const promptManifestPath = path.join(loaded.paths.artifacts, 'prompts', 'prompts.json');
    const projectBatchPath = path.join(loaded.paths.artifacts, 'prompts', 'flow-batch.json');
    const suppliedBatchPath = byBase.get('flow-batch.json');
    if (!suppliedBatchPath) {
      throw flowIngestError(
        'The download folder must contain the exact flow-batch.json issued for these images.',
        'FLOW_INGEST_MANIFEST_MISSING',
        { sourceDir, expectedFilename: 'flow-batch.json' },
      );
    }

    const [promptManifest, projectBatchRaw, suppliedBatchRaw] = await Promise.all([
      readFlowBatchManifest(promptManifestPath, 'Current prompt'),
      readFlowBatchManifest(projectBatchPath, 'Project'),
      readFlowBatchManifest(suppliedBatchPath, 'Downloaded'),
    ]);
    const projectBatch = validateFlowBatchManifest(projectBatchRaw, projectId, 'Project');
    const suppliedBatch = validateFlowBatchManifest(suppliedBatchRaw, projectId, 'Downloaded');
    if (suppliedBatch.batchId !== projectBatch.batchId) {
      throw flowIngestError(
        'The downloaded Flow manifest does not match the project\'s current batch.',
        'FLOW_INGEST_BATCH_MISMATCH',
        { expectedBatchId: projectBatch.batchId, suppliedBatchId: suppliedBatch.batchId },
      );
    }

    const currentPrompts = new Map((promptManifest.prompts || []).map((prompt) => [prompt.sceneId, prompt]));
    const staleScenes = projectBatch.jobs.flatMap((job) => {
      const prompt = currentPrompts.get(job.sceneId);
      if (!prompt) return [job.sceneId];
      const currentHash = sha256Object({ text: prompt.text, model: prompt.model });
      return prompt.promptHash === currentHash
        && job.promptHash === currentHash
        && job.prompt === prompt.text
        && job.model === prompt.model
        ? [] : [job.sceneId];
    });
    if (staleScenes.length) {
      throw flowIngestError(
        'The Flow batch is stale because one or more current prompts no longer match it.',
        'FLOW_INGEST_STALE_BATCH',
        { batchId: projectBatch.batchId, sceneIds: staleScenes },
      );
    }

    const jobsPath = path.join(loaded.paths.artifacts, 'visuals', 'jobs.json');
    const jobs = JSON.parse(await readFile(jobsPath, 'utf8'));
    const staleJobs = projectBatch.jobs.filter((job) => (
      jobs.provider !== 'flow-manifest'
      || !jobs.jobs?.[job.sceneId]
      || jobs.jobs[job.sceneId].promptHash !== job.promptHash
    )).map((job) => job.sceneId);
    if (staleJobs.length) {
      throw flowIngestError(
        'The Flow batch no longer matches the project visual-job state.',
        'FLOW_INGEST_STALE_BATCH',
        { batchId: projectBatch.batchId, sceneIds: staleJobs },
      );
    }

    const missing = [];
    let imported = 0;
    jobs.batchId = projectBatch.batchId;
    for (const batchJob of projectBatch.jobs) {
      const names = (batchJob.assetType === 'VIDEO' ? ['.mp4'] : ['.png', '.jpg', '.jpeg', '.webp'])
        .map((extension) => `${batchJob.sceneId}${extension}`.toLowerCase());
      const source = names.map((name) => byBase.get(name)).find(Boolean);
      if (!source) {
        missing.push(batchJob.sceneId);
        continue;
      }
      const extension = batchJob.assetType === 'VIDEO' ? '.mp4' : '.png';
      const destination = path.join(loaded.paths.artifacts, 'visuals', 'raw', `${batchJob.sceneId}${extension}`);
      const partial = `${destination}.ingest.partial${extension}`;
      await rm(partial, { force: true });
      try {
        if (batchJob.assetType === 'VIDEO') await copyFile(source, partial);
        else await sharp(source).png().toFile(partial);
        await rename(partial, destination);
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {});
        throw error;
      }
      jobs.jobs[batchJob.sceneId] = {
        ...(jobs.jobs[batchJob.sceneId] || {}),
        sceneId: batchJob.sceneId,
        status: 'succeeded',
        flowGenerationStatus: 'succeeded',
        mediaType: batchJob.mediaType,
        assetType: batchJob.assetType,
        promptHash: batchJob.promptHash,
        flowBatchId: projectBatch.batchId,
        generatedAssetPath: `artifacts/visuals/raw/${batchJob.sceneId}${extension}`,
        outputPath: `artifacts/visuals/raw/${batchJob.sceneId}${extension}`,
        retryCount: jobs.jobs[batchJob.sceneId]?.attempts || 0,
        qaStatus: 'PENDING',
        importedFrom: source,
        error: null,
      };
      imported += 1;
    }
    await atomicWriteJson(jobsPath, jobs);
    if (loaded.state.stages.visuals.status === 'blocked') {
      loaded.state.stages.visuals.status = 'stale';
      loaded.state.status = 'ready';
      loaded.state.blocked = null;
      await store.saveState(projectId, loaded.state);
    }
    await store.event(projectId, 'flow.media_ingested', {
      batchId: projectBatch.batchId, imported, missing,
    });
    if (!quiet) console.log(`Imported ${imported} media asset(s) from Flow batch ${projectBatch.batchId}.`);
    if (missing.length && !quiet) {
      console.log(`Still missing: ${missing.join(', ')}`);
      process.exitCode = 2;
    }
    return { imported, missing, batchId: projectBatch.batchId };
  } finally {
    await store.releaseLock(projectId, lockToken);
  }
}

async function createCharacter(store, projectId, flags) {
  if (!projectId) throw new Error('A project id is required.');
  const { createCharacterSheet, installCharacterSheet } = await import('./src/core/character-sheet.mjs');
  const { loadFlowSettings } = await import('./src/providers/visual/flow-browser-settings.mjs');
  const { invalidate } = await import('./src/core/studio.mjs');
  const flowProject = flowProjectId(loadFlowSettings(ROOT_DIR)?.projectUrl);
  if (!flowProject) {
    throw new HistoryAIError('Chưa cấu hình dự án Google Flow.', {
      code: 'GFLOW_PROJECT_REQUIRED',
      details: { action: 'Mở Kết nối Google Flow, lưu đường dẫn https://flow.google.com/project/<id> rồi thử lại.' },
    });
  }
  const aliases = String(flags.aliases || '').split(',').map((value) => value.trim()).filter(Boolean);

  // Generate before taking the lock: a character sheet spends Flow credits and can take minutes,
  // and holding the project lock that whole time would block the Studio and any concurrent run.
  const sheet = await createCharacterSheet(ROOT_DIR, {
    projectId: flowProject,
    name: flags.name,
    facePrompt: flags.facePrompt,
    bodyPrompt: flags.bodyPrompt,
    personality: flags.personality,
    voice: flags.voice,
    model: flags.model,
  });

  const lockToken = await store.acquireLock(projectId);
  try {
    const loaded = await store.load(projectId);
    const installed = await installCharacterSheet(loaded.paths, sheet, { aliases });
    // A new reference changes what every scene may attach, so downstream stages must re-run.
    invalidate(loaded.state, 'storyboard');
    await store.saveState(projectId, loaded.state);
    await store.event(projectId, 'character.sheet_installed', {
      entityId: sheet.entityId, name: sheet.name, referenceIds: installed.map((image) => image.id),
    });
    console.log(`Character ${sheet.name} (${sheet.entityId}) — ${installed.length} reference image(s):`);
    for (const image of installed) console.log(`  ${image.id}  ${image.originalName}`);
    console.log('Storyboard and later stages are stale; run `historyai run ' + projectId + '` to rebuild them.');
  } finally {
    await store.releaseLock(projectId, lockToken);
  }
}

// The cast a project would need sheets for. Deterministic and free: the text model only rewrites
// the prompts, and `--plan` skips even that, so the operator can see the arithmetic before any
// Flow credit is spent.
async function planCharacters(store, projectId, flags) {
  if (!projectId) throw new Error('A project id is required.');
  const { MAX_AUTO_CHARACTERS, MAX_REFERENCE_IMAGES, narrationForCast, planCharacterCast, suggestCharacterCast } = await import('./src/core/character-cast.mjs');
  const { loadStyleBible } = await import('./src/core/style-bible.mjs');
  const { intelligenceContext } = await import('./src/providers/intelligence.mjs');
  const loaded = await store.load(projectId);
  const narration = await narrationForCast(loaded.paths);
  if (!narration.trim()) throw new HistoryAIError('Dự án chưa có lời đọc để dò nhân vật.', { code: 'CAST_NO_NARRATION' });

  const provider = flags.plan ? null : await intelligenceContext(ROOT_DIR, loaded.config);
  const styleBible = await loadStyleBible(loaded.paths, loaded.project);
  const suggestion = await suggestCharacterCast(narration, { ai: provider, styleBible, project: loaded.project, limit: MAX_AUTO_CHARACTERS });
  const planned = await planCharacterCast(loaded.paths, suggestion.characters);
  const { referenceManifest } = await import('./src/core/references.mjs');
  const manifest = await referenceManifest(loaded.paths);
  const summary = {
    projectId, source: suggestion.source, warning: suggestion.warning || null,
    maxReferenceImages: MAX_REFERENCE_IMAGES,
    referenceImagesUsed: manifest.images.length,
    characters: planned,
  };
  if (flags.json) { console.log(JSON.stringify(summary, null, 2)); return; }
  if (suggestion.source === 'candidates-only' && suggestion.reason === 'AI_OFF') {
    console.log(`Tìm thấy ${suggestion.candidates.length} ứng viên nhưng chưa bật AI, nên không phân biệt được người với địa danh/triều đại:`);
    console.log(`  ${suggestion.candidates.map(entry => `${entry.name} (${entry.mentions})`).join(', ')}`);
    console.log('Bật AI trong Kết nối AI rồi chạy lại, hoặc dùng `character create` để chỉ định nhân vật bằng tay.');
    return;
  }
  if (suggestion.warning) console.log(`Cảnh báo: ${suggestion.warning.message}`);
  if (!planned.length) {
    console.log('AI không xác nhận nhân vật nào trong danh sách ứng viên.');
    if (suggestion.candidates.length) console.log(`Ứng viên đã xét: ${suggestion.candidates.map(entry => entry.name).join(', ')}`);
    console.log(`Dùng \`historyai character create ${projectId} --name <tên> --face-prompt <mô tả>\` để chỉ định bằng tay.`);
    return;
  }
  console.log(`Nguồn: AI chọn từ ${suggestion.candidates.length} ứng viên · trần Flow: ${MAX_REFERENCE_IMAGES} ảnh tham chiếu (đang dùng ${manifest.images.length})`);
  console.table(planned.map(entry => ({
    name: entry.name, mentions: entry.mentions, images: entry.slots,
    'đã có': entry.alreadyInstalled ? 'có' : '', 'vừa trần': entry.fits ? '' : 'KHÔNG',
  })));
  console.log(`Chạy \`historyai character auto ${projectId}\` để tạo ${planned.filter(entry => entry.fits && !entry.alreadyInstalled).length} character sheet.`);
}

async function autoCharacters(store, projectId, flags) {
  if (!projectId) throw new Error('A project id is required.');
  const { generateCharacterCast, narrationForCast, planCharacterCast, suggestCharacterCast, MAX_AUTO_CHARACTERS } = await import('./src/core/character-cast.mjs');
  const { loadStyleBible } = await import('./src/core/style-bible.mjs');
  const { intelligenceContext } = await import('./src/providers/intelligence.mjs');
  const { loadFlowSettings } = await import('./src/providers/visual/flow-browser-settings.mjs');
  const { invalidate } = await import('./src/core/studio.mjs');
  const flowProject = flowProjectId(loadFlowSettings(ROOT_DIR)?.projectUrl);
  if (!flowProject) {
    throw new HistoryAIError('Chưa cấu hình dự án Google Flow.', {
      code: 'GFLOW_PROJECT_REQUIRED',
      details: { action: 'Mở Kết nối Google Flow, lưu đường dẫn https://flow.google.com/project/<id> rồi thử lại.' },
    });
  }
  const loaded = await store.load(projectId);
  const narration = await narrationForCast(loaded.paths);
  if (!narration.trim()) throw new HistoryAIError('Dự án chưa có lời đọc để dò nhân vật.', { code: 'CAST_NO_NARRATION' });

  // Plan outside the lock: this calls the text model and reads the manifest, and none of it may
  // block the Studio. Only the install is a project mutation.
  const provider = await intelligenceContext(ROOT_DIR, loaded.config);
  const styleBible = await loadStyleBible(loaded.paths, loaded.project);
  const suggestion = await suggestCharacterCast(narration, { ai: provider, styleBible, project: loaded.project, limit: MAX_AUTO_CHARACTERS });
  const planned = (await planCharacterCast(loaded.paths, suggestion.characters)).filter(entry => entry.fits && !entry.alreadyInstalled);
  if (!planned.length) { console.log('Không có character sheet nào cần tạo.'); return; }
  if (suggestion.warning) console.log(`Cảnh báo: ${suggestion.warning.message}`);
  console.log(`Tạo ${planned.length} character sheet qua gflow (tốn credit Flow).`);

  // Each sheet generates before the lock is taken, for the same reason `character create` does: a
  // credit-spending call can take minutes. The install itself is serialised per sheet.
  const aliasesByName = Object.fromEntries(suggestion.characters.map(entry => [entry.name, entry.aliases]));
  const lockToken = await store.acquireLock(projectId);
  try {
    const result = await generateCharacterCast(ROOT_DIR, loaded.paths, planned, {
      projectId: flowProject, aliasesByName, model: flags.model,
      onProgress: (event) => {
        if (event.type === 'started') console.log(`→ ${event.name}`);
        if (event.type === 'installed') console.log(`✓ ${event.name} (${event.referenceIds.join(', ')})`);
        if (event.type === 'skipped') console.log(`↷ ${event.name} (${event.reason})`);
      },
    });
    if (result.generated.length) {
      invalidate(loaded.state, 'storyboard');
      await store.saveState(projectId, loaded.state);
      await store.event(projectId, 'character.cast_installed', {
        generated: result.generated, skipped: result.skipped, source: suggestion.source,
      });
      console.log(`Đã tạo ${result.generated.length} character sheet. Storyboard và các bước sau đã cũ; chạy \`historyai run ${projectId}\`.`);
    }
  } finally {
    await store.releaseLock(projectId, lockToken);
  }
}

async function main() {
  await loadEnvironment(ROOT_DIR);
  const { positionals, flags } = parse(process.argv.slice(2));
  const [command, subcommand, maybeId] = positionals;
  const store = new ProjectStore(ROOT_DIR);
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      printHelp();
      break;
    case 'doctor':
      await doctor();
      break;
    case 'project':
      if (subcommand !== 'new') throw new Error('Use: historyai project new ...');
      await createProject(store, flags);
      break;
    case 'projects':
      console.table((await store.list()).map((project) => ({ id: project.id, title: project.title, status: project.status, stage: project.currentStage || '' })));
      break;
    case 'run':
      await runProject(store, subcommand, flags);
      break;
    case 'resume':
      await runProject(store, subcommand, flags, true);
      break;
    case 'retry':
      if (!flags.from) throw new Error('--from <stage> is required for retry.');
      await runProject(store, subcommand, flags);
      break;
    case 'status':
      await showStatus(store, subcommand, flags.json);
      break;
    case 'flow':
      if (subcommand !== 'ingest') throw new Error('Use: historyai flow ingest <project-id> --from <folder>');
      await ingestFlow(store, maybeId, flags.from);
      break;
    case 'character':
      if (subcommand === 'create') { await createCharacter(store, maybeId, flags); break; }
      if (subcommand === 'plan') { await planCharacters(store, maybeId, flags); break; }
      if (subcommand === 'auto') { await autoCharacters(store, maybeId, flags); break; }
      throw new Error('Use: historyai character create|plan|auto <project-id> ...');
    case 'demo': {
      const created = await store.create({
        title: DEMO_TITLE,
        script: DEMO_SCRIPT,
        metadata: { era: '1969', location: 'Earth–Moon system', demo: true },
        config: {
          providers: {
            tts: flags.syntheticTts ? 'synthetic' : 'windows-sapi',
            visual: 'local-card',
          },
        },
      });
      console.log(`Created demo: ${created.project.id}`);
      await runProject(store, created.project.id, {});
      break;
    }
    case 'serve': {
      const { startServer } = await import('./server.mjs');
      await startServer({ port: Number(flags.port || 4311) });
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => {
  console.error(`${error.code ? `[${error.code}] ` : ''}${error.message}`);
  if (process.env.HISTORYAI_DEBUG) console.error(error.stack);
  process.exitCode = 1;
});
