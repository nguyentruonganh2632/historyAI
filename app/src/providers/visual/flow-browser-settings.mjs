import { readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, exists } from '../../core/fs.mjs';
import { ValidationError } from '../../core/errors.mjs';

export const FLOW_SETTINGS_FILE = 'config/flow.local';

function defaultBrowserPath() {
  return 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
}

export function validateFlowSettings(value = {}, rootDir) {
  const projectUrl = String(value.projectUrl || '').trim();
  let parsed;
  try { parsed = new URL(projectUrl); } catch { throw new ValidationError('Địa chỉ dự án Flow không hợp lệ.'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'flow.google.com' || !/^\/project\/[a-z0-9-]+\/?$/i.test(parsed.pathname)) {
    throw new ValidationError('Chỉ chấp nhận đường dẫn https://flow.google.com/project/<id>.');
  }
  const browserPath = path.resolve(String(value.browserPath || defaultBrowserPath()));
  const browserName = path.basename(browserPath, path.extname(browserPath)).toLowerCase().replace(/[^a-z0-9-]/g, '');
  const profileDir = path.resolve(rootDir, 'tools', 'flow', 'profiles', `historyai-${browserName}`);
  return { schemaVersion: 1, projectUrl: parsed.href.replace(/\/$/, ''), browserPath, profileDir };
}

export function loadFlowSettings(rootDir) {
  try {
    return validateFlowSettings(JSON.parse(readFileSync(path.join(rootDir, FLOW_SETTINGS_FILE), 'utf8')), rootDir);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveFlowSettings(rootDir, value) {
  const settings = validateFlowSettings(value, rootDir);
  if (!await exists(settings.browserPath)) throw new ValidationError(`Không tìm thấy trình duyệt: ${settings.browserPath}`);
  await atomicWriteJson(path.join(rootDir, FLOW_SETTINGS_FILE), settings);
  return settings;
}
