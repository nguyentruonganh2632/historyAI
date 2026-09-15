import { spawn } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { BlockedError, RetryableError } from '../../core/errors.mjs';
import { ensureDir, exists } from '../../core/fs.mjs';

function replaceTokens(value, tokens) {
  return Object.entries(tokens).reduce((result, [name, replacement]) => (
    result.replaceAll(`{${name}}`, String(replacement))
  ), value);
}

function execute(command, args, { cwd, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new RetryableError('Flow batch command timed out.', { code: 'FLOW_TIMEOUT' }));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') {
        reject(new BlockedError(`Flow CLI executable was not found: ${command}`, {
          code: 'FLOW_CLI_MISSING',
          action: 'Install/configure a compatible Flow batch tool, then resume this project.',
        }));
      } else reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export class FlowCliVisualProvider {
  constructor(config = {}) {
    this.id = 'flow-cli';
    this.kind = 'immediate';
    this.config = config;
  }

  async generate({ scene, prompt, outputPath, projectDir, referenceImages = [] }) {
    const command = process.env.HISTORYAI_GFLOW_COMMAND || this.config.flowCli?.command;
    if (!command) {
      throw new BlockedError('The Flow/gflow-compatible command has not been configured.', {
        code: 'FLOW_CLI_NOT_CONFIGURED',
        action: 'Set HISTORYAI_GFLOW_COMMAND and HISTORYAI_GFLOW_ARGS after choosing a legitimate compatible tool, then resume.',
      });
    }
    await ensureDir(path.dirname(outputPath));
    const extension = path.extname(outputPath);
    const partialPath = `${outputPath.slice(0, -extension.length)}.partial${extension}`;
    const tokens = {
      promptFile: prompt.promptFile,
      output: partialPath,
      sceneId: scene.id,
      mediaType: scene.media_type,
      durationMs: scene.durationMs,
      projectDir,
      referenceFiles: referenceImages.map(image => image.absolutePath).join(';'),
      referenceFilesJson: JSON.stringify(referenceImages.map(image => image.absolutePath)),
    };
    let configuredArgs = scene.media_type === 'VIDEO'
      ? (this.config.flowCli?.videoArgs || this.config.flowCli?.args || [])
      : (this.config.flowCli?.args || []);
    const environmentArgs = scene.media_type === 'VIDEO'
      ? (process.env.HISTORYAI_GFLOW_VIDEO_ARGS || process.env.HISTORYAI_GFLOW_ARGS)
      : process.env.HISTORYAI_GFLOW_ARGS;
    if (environmentArgs) {
      try {
        const parsed = JSON.parse(environmentArgs);
        if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) throw new Error();
        configuredArgs = parsed;
      } catch {
        throw new BlockedError(`${scene.media_type === 'VIDEO' ? 'HISTORYAI_GFLOW_VIDEO_ARGS' : 'HISTORYAI_GFLOW_ARGS'} is not a JSON array of strings.`, {
          code: 'FLOW_CLI_ARGS_INVALID',
          action: 'Correct the non-secret argument template in .env, then resume.',
        });
      }
    }
    const args = configuredArgs.map((item) => replaceTokens(item, tokens));
    const result = await execute(command, args, { cwd: projectDir });
    const combined = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0) {
      await rm(partialPath, { force: true }).catch(() => {});
      if (/login|sign[ -]?in|auth|2fa|verification|captcha/i.test(combined)) {
        throw new BlockedError('Google Flow requires an interactive sign-in or verification step.', {
          code: 'FLOW_AUTH_REQUIRED',
          action: 'Complete login or 2FA in the legitimate Flow session, then resume. HistoryAI will not automate the challenge.',
          details: { sceneId: scene.id, exitCode: result.code },
        });
      }
      if (/quota|rate.?limit|too many requests|resource exhausted/i.test(combined)) {
        throw new BlockedError('Google Flow reported a quota or rate limit.', {
          code: 'FLOW_QUOTA_LIMIT',
          action: 'Wait for the provider limit to reset or reduce generation load, then resume. No bypass will be attempted.',
          details: { sceneId: scene.id, exitCode: result.code },
        });
      }
      throw new RetryableError(`Flow CLI failed for ${scene.id}: ${combined.trim().slice(-1200)}`, {
        code: 'FLOW_GENERATION_FAILED', details: { sceneId: scene.id, exitCode: result.code },
      });
    }
    if (!(await exists(partialPath))) {
      throw new RetryableError(`Flow CLI did not create the expected ${scene.media_type === 'VIDEO' ? 'video' : 'image'} for ${scene.id}.`, {
        code: 'FLOW_OUTPUT_MISSING', details: { expected: partialPath },
      });
    }
    await rename(partialPath, outputPath);
    return { outputPath, provider: this.id, remoteJobId: null };
  }
}
