import path from 'node:path';
import process from 'node:process';
import { exists, readJson, ROOT_DIR } from './fs.mjs';

export function mergeDeep(base, overlay) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay ?? base;
  const result = { ...(base || {}) };
  for (const [key, value] of Object.entries(overlay)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Invalid configuration key.');
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeDeep(result[key], value)
      : value;
  }
  return result;
}

export async function loadEnvironment(rootDir = ROOT_DIR) {
  const envPath = path.join(rootDir, '.env');
  if (await exists(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
  }
}

export async function loadDefaultConfig(rootDir = ROOT_DIR) {
  await loadEnvironment(rootDir);
  const config = await readJson(path.join(rootDir, 'config', 'default.json'));
  const environmentOverlay = {};
  if (process.env.HISTORYAI_GFLOW_COMMAND) {
    environmentOverlay.visual = { flowCli: { command: process.env.HISTORYAI_GFLOW_COMMAND } };
  }
  if (process.env.HISTORYAI_GFLOW_ARGS) {
    let args;
    try {
      args = JSON.parse(process.env.HISTORYAI_GFLOW_ARGS);
      if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) throw new Error();
    } catch {
      throw new Error('HISTORYAI_GFLOW_ARGS must be a JSON array of strings.');
    }
    environmentOverlay.visual = mergeDeep(environmentOverlay.visual, { flowCli: { args } });
  }
  return mergeDeep(config, environmentOverlay);
}
