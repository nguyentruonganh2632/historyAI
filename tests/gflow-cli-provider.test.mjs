import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GflowCliVisualProvider, classifyGflowFailure, flowProjectId } from '../app/src/providers/visual/gflow-cli.mjs';

test('extracts only a Flow project id from a project URL', () => {
  assert.equal(flowProjectId('https://flow.google.com/project/abc-123'), 'abc-123');
  assert.equal(flowProjectId('https://example.com/project/abc-123'), 'abc-123');
  assert.equal(flowProjectId('not a url'), '');
});

test('gflow provider makes one image command with project, reference and explicit output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-gflow-'));
  const projectDir = path.join(root, 'projects', 'sample');
  await mkdir(path.join(root, 'config'), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(root, 'config', 'flow.local'), JSON.stringify({
    projectUrl: 'https://flow.google.com/project/project-42', browserPath: process.execPath,
  }));
  const fixture = path.join(root, 'fake-gflow.mjs');
  await writeFile(fixture, `
    import { writeFile } from 'node:fs/promises';
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output') + 1];
    await writeFile(output, Buffer.from('fake-image'));
    process.stdout.write(JSON.stringify({ local_path: output, workflow_id: 'image-job-1', args }));
  `);
  const outputPath = path.join(projectDir, 'artifacts', 'visuals', 'raw', 'scene-001.png');
  const reference = path.join(projectDir, 'reference.png');
  await writeFile(reference, 'ref');
  const provider = new GflowCliVisualProvider({ gflowCli: { command: process.execPath, prefixArgs: [fixture] } }, root);
  const result = await provider.generate({
    scene: { id: 'scene-001', media_type: 'IMAGE_MOTION', durationMs: 3200 },
    prompt: { text: 'historical illustration' }, outputPath, projectDir,
    referenceImages: [{ absolutePath: reference }],
  });
  assert.equal(await readFile(outputPath, 'utf8'), 'fake-image');
  assert.equal(result.remoteJobId, 'image-job-1');
});

test('gflow provider selects one native-duration video command', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-gflow-video-'));
  const projectDir = path.join(root, 'projects', 'sample');
  await mkdir(path.join(root, 'config'), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(root, 'config', 'flow.local'), JSON.stringify({
    projectUrl: 'https://flow.google.com/project/video-project', browserPath: process.execPath,
  }));
  const argsPath = path.join(root, 'args.json');
  const fixture = path.join(root, 'fake-gflow.mjs');
  await writeFile(fixture, `
    import { writeFile } from 'node:fs/promises';
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output') + 1];
    await writeFile(output, Buffer.from('fake-video'));
    await writeFile(${JSON.stringify(argsPath)}, JSON.stringify(args));
    process.stdout.write(JSON.stringify({ local_path: output, media_id: 'video-job-1' }));
  `);
  const outputPath = path.join(projectDir, 'artifacts', 'visuals', 'raw', 'scene-002.mp4');
  const provider = new GflowCliVisualProvider({ gflowCli: { command: process.execPath, prefixArgs: [fixture] } }, root);
  await provider.generate({
    scene: { id: 'scene-002', media_type: 'VIDEO', durationMs: 5900, flow_video_duration_seconds: 6 },
    prompt: { text: 'restrained historical motion' }, outputPath, projectDir, referenceImages: [],
  });
  const args = JSON.parse(await readFile(argsPath, 'utf8'));
  assert.deepEqual(args.slice(0, 2), ['video', 't2v']);
  assert.equal(args[args.indexOf('--duration') + 1], '6');
  assert.equal(args[args.indexOf('--count') + 1], '1');
  assert.equal(args[args.indexOf('--project') + 1], 'video-project');
});

test('gflow browser-close code is retryable and is not reported as missing login', () => {
  const error = classifyGflowFailure({
    code: 15,
    stdout: '',
    stderr: 'Browser session closed while waiting for media',
  }, 'scene-001');
  assert.equal(error.code, 'GFLOW_BROWSER_CLOSED');
  assert.equal(error.retryable, true);
  assert.doesNotMatch(error.message, /đăng nhập/i);
});

test('gflow typed missing-auth code still requests login', () => {
  const error = classifyGflowFailure({
    code: 8,
    stdout: '{"title":"No session for profile"}',
    stderr: '',
  }, 'scene-001');
  assert.equal(error.code, 'GFLOW_AUTH_REQUIRED');
  assert.match(error.message, /đăng nhập/i);
});

test('gflow configuration rejection (exit 11) is not reported as a wrong project or mode', () => {
  const error = classifyGflowFailure({
    code: 11,
    stdout: JSON.stringify({
      error_class: 'ConfigurationError',
      problem: { detail: 'this host offers reference-to-video only at 8s' },
    }),
    stderr: '',
  }, 'scene-001');
  assert.equal(error.code, 'GFLOW_CONFIGURATION_REJECTED');
  assert.match(error.message, /only at 8s/);
  assert.doesNotMatch(error.message, /dự án hoặc chế độ/i);
});

test('gflow migrated-host rejection (exit 36) is terminal and names the migrated host', () => {
  const error = classifyGflowFailure({
    code: 36,
    stdout: JSON.stringify({
      error_class: 'FlowHostMigratedError',
      problem: { detail: 'an end frame is not ported yet (#639)' },
    }),
    stderr: '',
  }, 'scene-001');
  assert.equal(error.code, 'GFLOW_HOST_MIGRATED');
  assert.equal(error.retryable, undefined);
  assert.match(error.message, /flow\.google\.com/);
});

test('gflow provider uses r2v at 8s but image-to-video when the scene needs another duration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-gflow-mode-'));
  const projectDir = path.join(root, 'projects', 'sample');
  await mkdir(path.join(root, 'config'), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(root, 'config', 'flow.local'), JSON.stringify({
    projectUrl: 'https://flow.google.com/project/mode-project', browserPath: process.execPath,
  }));
  const argsPath = path.join(root, 'args.json');
  const fixture = path.join(root, 'fake-gflow.mjs');
  await writeFile(fixture, `
    import { writeFile } from 'node:fs/promises';
    const args = process.argv.slice(2);
    const output = args[args.indexOf('--output') + 1];
    await writeFile(output, Buffer.from('fake-video'));
    await writeFile(${JSON.stringify(argsPath)}, JSON.stringify(args));
    process.stdout.write(JSON.stringify({ local_path: output, media_id: 'video-job' }));
  `);
  const reference = path.join(projectDir, 'reference.png');
  await writeFile(reference, 'ref');
  const provider = new GflowCliVisualProvider({ gflowCli: { command: process.execPath, prefixArgs: [fixture] } }, root);

  // 8s keeps reference-to-video, the only duration that mode offers on the migrated host.
  await provider.generate({
    scene: { id: 'scene-001', media_type: 'VIDEO', durationMs: 7900, flow_video_duration_seconds: 8 },
    prompt: { text: 'restrained historical motion' },
    outputPath: path.join(projectDir, 'artifacts', 'visuals', 'raw', 'scene-001.mp4'),
    projectDir, referenceImages: [{ absolutePath: reference }],
  });
  const r2vArgs = JSON.parse(await readFile(argsPath, 'utf8'));
  assert.deepEqual(r2vArgs.slice(0, 2), ['video', 'r2v']);
  assert.equal(r2vArgs[r2vArgs.indexOf('--ref') + 1], reference);
  assert.equal(r2vArgs[r2vArgs.indexOf('--duration') + 1], '8');

  // 6s cannot use r2v, so the first reference becomes the initial frame instead.
  await provider.generate({
    scene: { id: 'scene-002', media_type: 'VIDEO', durationMs: 5900, flow_video_duration_seconds: 6 },
    prompt: { text: 'restrained historical motion' },
    outputPath: path.join(projectDir, 'artifacts', 'visuals', 'raw', 'scene-002.mp4'),
    projectDir, referenceImages: [{ absolutePath: reference }],
  });
  const i2vArgs = JSON.parse(await readFile(argsPath, 'utf8'));
  assert.deepEqual(i2vArgs.slice(0, 2), ['video', 'i2v']);
  assert.equal(i2vArgs[i2vArgs.indexOf('--initial-frame') + 1], reference);
  assert.equal(i2vArgs.includes('--ref'), false);
  assert.equal(i2vArgs.includes('--end-frame'), false);
  assert.equal(i2vArgs[i2vArgs.indexOf('--duration') + 1], '6');

  // Without references the same scene is plain text-to-video, which also accepts 6s.
  await provider.generate({
    scene: { id: 'scene-003', media_type: 'VIDEO', durationMs: 5900, flow_video_duration_seconds: 6 },
    prompt: { text: 'restrained historical motion' },
    outputPath: path.join(projectDir, 'artifacts', 'visuals', 'raw', 'scene-003.mp4'),
    projectDir, referenceImages: [],
  });
  const t2vArgs = JSON.parse(await readFile(argsPath, 'utf8'));
  assert.deepEqual(t2vArgs.slice(0, 2), ['video', 't2v']);
  assert.equal(t2vArgs[t2vArgs.indexOf('--duration') + 1], '6');
});
