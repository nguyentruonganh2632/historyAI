import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { loadFlowSettings, saveFlowSettings, validateFlowSettings } from '../app/src/providers/visual/flow-browser-settings.mjs';
import { createProviders } from '../app/src/providers/index.mjs';
import { FlowBrowserVisualProvider } from '../app/src/providers/visual/flow-browser.mjs';
import { ROOT_DIR } from '../app/src/core/fs.mjs';
import { matchesRequestedMediaType } from '../tools/flow/media-kind.mjs';

const defaultConfig = JSON.parse(await readFile(path.join(ROOT_DIR, 'config', 'default.json'), 'utf8'));

test('Flow browser settings accept only an exact Flow project URL and keep a private profile path', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-flow-browser-'));
  try {
    assert.throws(() => validateFlowSettings({ projectUrl: 'https://example.com/project/x' }, root));
    const saved = await saveFlowSettings(root, { projectUrl: 'https://flow.google.com/project/abc-123/', browserPath: process.execPath });
    assert.equal(saved.projectUrl, 'https://flow.google.com/project/abc-123');
    assert.equal(loadFlowSettings(root).profileDir, path.join(root, 'tools', 'flow', 'profiles', `historyai-${path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()}`));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Flow browser is a first-class immediate visual provider', () => {
  const config = { ...defaultConfig, providers: { ...defaultConfig.providers, visual: 'flow-browser' } };
  const providers = createProviders(config, ROOT_DIR);
  assert.equal(providers.visual.id, 'flow-browser');
  assert.equal(providers.visual.kind, 'immediate');
  assert.equal(providers.visual.atomicBatch, false);
});

test('Flow browser distinguishes a disabled Generate button from a real quota limit', () => {
  const provider = new FlowBrowserVisualProvider({}, ROOT_DIR);
  assert.throws(
    () => provider._throwWorkerError({ stdout: '', stderr: 'FLOW_GENERATION_UNAVAILABLE: disabled' }),
    error => error.code === 'FLOW_GENERATION_UNAVAILABLE' && /Nút Tạo/.test(error.message),
  );
  assert.throws(
    () => provider._throwWorkerError({ stdout: '', stderr: 'FLOW_QUOTA_LIMIT: exhausted' }),
    error => error.code === 'FLOW_QUOTA_LIMIT' && /giới hạn/.test(error.message),
  );
});

test('Flow browser stops safely when x1 output mode cannot be confirmed', () => {
  const provider = new FlowBrowserVisualProvider({}, ROOT_DIR);
  assert.throws(
    () => provider._throwWorkerError({ stdout: '', stderr: 'FLOW_OUTPUT_COUNT_UNSAFE: not confirmed' }),
    error => error.code === 'FLOW_OUTPUT_COUNT_UNSAFE' && /x1/.test(error.message),
  );
});

test('Flow browser closure becomes a resumable user action', () => {
  const provider = new FlowBrowserVisualProvider({}, ROOT_DIR);
  assert.throws(
    () => provider._throwWorkerError({ stdout: '', stderr: 'FLOW_BROWSER_FAILED: page.waitForTimeout: Target page, context or browser has been closed' }),
    error => error.code === 'FLOW_BROWSER_CLOSED' && /Chạy tiếp/.test(error.action),
  );
});

test('Flow browser never accepts a video tile for an image job or an image for a video job', () => {
  const image = { id: 'image-1', tag: 'IMG', src: 'https://example.test/image.webp' };
  const directVideo = { id: 'video-1', tag: 'VIDEO', src: 'blob:video' };
  const videoTile = { id: 'video:thumb', tag: 'VIDEO_TILE', src: 'https://example.test/thumb.jpg' };

  assert.equal(matchesRequestedMediaType(image, 'IMAGE'), true);
  assert.equal(matchesRequestedMediaType(image, 'IMAGE_MOTION'), true);
  assert.equal(matchesRequestedMediaType(image, 'VIDEO'), false);
  assert.equal(matchesRequestedMediaType(directVideo, 'VIDEO'), true);
  assert.equal(matchesRequestedMediaType(videoTile, 'VIDEO'), true);
  assert.equal(matchesRequestedMediaType(videoTile, 'IMAGE'), false);
});
