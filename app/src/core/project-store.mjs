import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  appendJsonLine,
  atomicWriteFile,
  atomicWriteJson,
  createExclusiveFile,
  ensureDir,
  exists,
  fileSize,
  mimeFor,
  nowIso,
  readJson,
  relativeInside,
  resolveInside,
  sha256File,
  slugify,
  ROOT_DIR,
} from './fs.mjs';
import { createStageRecord, PIPELINE_STAGES } from './contracts.mjs';
import { loadDefaultConfig, mergeDeep } from './config.mjs';
import { HistoryAIError } from './errors.mjs';

const ARTIFACT_DIRS = [
  'research', 'scripts', 'audio', 'timings', 'beats', 'scenes', 'storyboards', 'prompts',
  'visuals/raw', 'visuals/approved', 'visuals/timeline', 'qa', 'subtitles', 'render',
];

export class ProjectStore {
  constructor(rootDir = ROOT_DIR) {
    this.rootDir = path.resolve(rootDir);
    this.projectsDir = path.join(this.rootDir, 'projects');
  }

  projectDir(projectId) {
    if (!/^[a-z0-9][a-z0-9-]{2,80}$/.test(projectId)) {
      throw new HistoryAIError(`Invalid project id: ${projectId}`, { code: 'INVALID_PROJECT_ID' });
    }
    return resolveInside(this.projectsDir, projectId);
  }

  paths(projectId) {
    const projectDir = this.projectDir(projectId);
    return {
      projectDir,
      project: path.join(projectDir, 'project.json'),
      state: path.join(projectDir, 'state.json'),
      events: path.join(projectDir, 'events.ndjson'),
      config: path.join(projectDir, 'config.json'),
      lock: path.join(projectDir, '.run.lock'),
      input: path.join(projectDir, 'input'),
      artifacts: path.join(projectDir, 'artifacts'),
      output: path.join(projectDir, 'output'),
    };
  }

  async create({ title, script, config: configOverlay = {}, metadata = {} }) {
    if (!title?.trim()) throw new HistoryAIError('A project title is required.', { code: 'TITLE_REQUIRED' });
    if (!script?.trim()) throw new HistoryAIError('Narration script is required.', { code: 'SCRIPT_REQUIRED' });
    const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const projectId = `${slugify(title)}-${date}-${randomUUID().slice(0, 6)}`;
    const paths = this.paths(projectId);
    await ensureDir(paths.input);
    await ensureDir(paths.output);
    for (const directory of ARTIFACT_DIRS) await ensureDir(path.join(paths.artifacts, directory));

    const config = mergeDeep(await loadDefaultConfig(this.rootDir), configOverlay);
    const createdAt = nowIso();
    const project = {
      schemaVersion: 1,
      id: projectId,
      title: title.trim(),
      createdAt,
      updatedAt: createdAt,
      inputScript: 'input/script.txt',
      metadata,
    };
    const state = {
      schemaVersion: 1,
      projectId,
      status: 'ready',
      currentStage: null,
      createdAt,
      updatedAt: createdAt,
      blocked: null,
      stages: Object.fromEntries(PIPELINE_STAGES.map((id) => [id, createStageRecord(id)])),
      artifacts: {},
      runCount: 0,
    };

    await atomicWriteFile(path.join(paths.input, 'script.txt'), `${script.trim()}\n`);
    await atomicWriteJson(paths.project, project);
    await atomicWriteJson(paths.config, config);
    await atomicWriteJson(paths.state, state);
    await appendJsonLine(paths.events, { at: createdAt, type: 'project.created', projectId, title: project.title });
    return { project, state, config, paths };
  }

  async load(projectId) {
    const paths = this.paths(projectId);
    if (!(await exists(paths.project))) {
      throw new HistoryAIError(`Project not found: ${projectId}`, { code: 'PROJECT_NOT_FOUND' });
    }
    const [project, state, config] = await Promise.all([
      readJson(paths.project), readJson(paths.state), readJson(paths.config),
    ]);
    // Add newly introduced stages to existing projects without discarding their completed work.
    const previousStages = state.stages || {};
    const firstMissingIndex = PIPELINE_STAGES.findIndex(id => !previousStages[id]);
    state.stages = Object.fromEntries(PIPELINE_STAGES.map(id => [id, previousStages[id] || createStageRecord(id)]));
    if (firstMissingIndex >= 0) {
      for (let index = firstMissingIndex + 1; index < PIPELINE_STAGES.length; index += 1) {
        const stage = state.stages[PIPELINE_STAGES[index]];
        if (stage.status === 'succeeded') stage.status = 'stale';
      }
      if (state.status === 'completed') state.status = 'stale';
    }
    return { project, state, config, paths };
  }

  async list() {
    await ensureDir(this.projectsDir);
    const entries = await readdir(this.projectsDir, { withFileTypes: true });
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const loaded = await this.load(entry.name);
        projects.push({
          ...loaded.project,
          updatedAt: loaded.state.updatedAt,
          status: loaded.state.status,
          currentStage: loaded.state.currentStage,
          blocked: loaded.state.blocked,
        });
      } catch {
        // Ignore non-project directories.
      }
    }
    return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async archive(projectId) {
    const loaded = await this.load(projectId);
    const token = await this.acquireLock(projectId);
    const trashDir = path.join(this.projectsDir, '.trash');
    const archivedAt = nowIso();
    const destination = resolveInside(trashDir, `${projectId}-${archivedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`);
    try {
      await this.event(projectId, 'project.archived', { archivedAt });
    } finally {
      await this.releaseLock(projectId, token);
    }
    await ensureDir(trashDir);
    let lastError;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rename(loaded.paths.projectDir, destination);
        return { projectId, title: loaded.project.title, archivedAt, recoverable: true };
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt === 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async saveState(projectId, state) {
    state.updatedAt = nowIso();
    await atomicWriteJson(this.paths(projectId).state, state);
  }

  async saveProject(projectId, project) {
    project.updatedAt = nowIso();
    await atomicWriteJson(this.paths(projectId).project, project);
  }

  async event(projectId, type, data = {}) {
    await appendJsonLine(this.paths(projectId).events, { at: nowIso(), type, projectId, ...data });
  }

  async registerArtifacts(projectId, stageId, descriptors, state) {
    const paths = this.paths(projectId);
    const ids = [];
    for (const descriptor of descriptors) {
      const target = path.isAbsolute(descriptor.path)
        ? descriptor.path
        : resolveInside(paths.projectDir, descriptor.path);
      if (!(await exists(target))) {
        throw new HistoryAIError(`Worker output is missing: ${target}`, { code: 'MISSING_ARTIFACT' });
      }
      const id = descriptor.id || `${stageId}.${slugify(path.basename(target))}`;
      state.artifacts[id] = {
        id,
        kind: descriptor.kind || 'file',
        path: relativeInside(paths.projectDir, target),
        mime: descriptor.mime || mimeFor(target),
        sha256: await sha256File(target),
        bytes: await fileSize(target),
        stage: stageId,
        dependencies: descriptor.dependencies || [],
        metadata: descriptor.metadata || {},
        createdAt: nowIso(),
      };
      ids.push(id);
    }
    return ids;
  }

  async verifyStageOutputs(projectId, stage, state) {
    if (!stage.outputs?.length) return false;
    const paths = this.paths(projectId);
    for (const id of stage.outputs) {
      const artifact = state.artifacts[id];
      if (!artifact) return false;
      const target = resolveInside(paths.projectDir, artifact.path);
      if (!(await exists(target))) return false;
      if ((await sha256File(target)) !== artifact.sha256) return false;
    }
    return true;
  }

  async acquireLock(projectId, staleAfterMs = 14_400_000) {
    const lockPath = this.paths(projectId).lock;
    const token = randomUUID();
    const value = JSON.stringify({ token, pid: process.pid, acquiredAt: nowIso() });
    try {
      await createExclusiveFile(lockPath, value);
      return token;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleAfterMs) {
        await rm(lockPath, { force: true });
        await createExclusiveFile(lockPath, value);
        await this.event(projectId, 'lock.recovered', { staleAgeMs: Date.now() - info.mtimeMs });
        return token;
      }
      const current = await readFile(lockPath, 'utf8').catch(() => '{}');
      throw new HistoryAIError('This project already has an active run.', {
        code: 'PROJECT_LOCKED',
        details: { lock: JSON.parse(current || '{}') },
      });
    }
  }

  async releaseLock(projectId, token) {
    const lockPath = this.paths(projectId).lock;
    try {
      const current = JSON.parse(await readFile(lockPath, 'utf8'));
      if (current.token === token) await rm(lockPath, { force: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
