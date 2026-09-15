import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { IntelligenceProvider, validateServiceSettings } from '../app/src/providers/intelligence.mjs';
import { FactCheckAgent, classifyClaimEvidence } from '../app/src/agents/fact-check.mjs';
import { MultiSourceResearchProvider } from '../app/src/providers/research-web.mjs';
import { ResearchAgent } from '../app/src/agents/research.mjs';
import { atomicWriteJson, readJson } from '../app/src/core/fs.mjs';

test('compatible provider uses configured DeepSeek model and refuses malformed output', async () => {
  let captured;
  let calls = 0;
  let reply = '{"ok":true}';
  let replyQueue = [];
  let responseSuffix = '';
  const server = createServer(async (req, res) => {
    calls += 1;
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    captured = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) };
    const currentReply = replyQueue.length ? replyQueue.shift() : reply;
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: currentReply } }] }) + responseSuffix);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const ai = new IntelligenceProvider({ kind: 'compatible', endpoint: `http://127.0.0.1:${server.address().port}/v1`, model: 'deepseek-example-id', visionModel: '', apiKey: 'fake-test-key' });
    const result = await ai.json('Return JSON {ok:true}', {}, { validate: v => v.ok === true });
    assert.equal(result.ok, true);
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.body.model, 'deepseek-example-id');
    assert.equal(captured.authorization, 'Bearer fake-test-key');
    assert.equal(captured.body.max_tokens, 8192);
    assert.equal(captured.body.temperature, 0.2);
    reply = '```json\n{"wrapped":true}\n```';
    assert.equal((await ai.json('Accept fenced JSON', {}, { validate: v => v.wrapped === true })).wrapped, true);
    reply = '{"first":true}\n{"ignored":true}';
    assert.equal((await ai.json('Accept first complete model JSON', {}, { validate: v => v.first === true })).first, true);
    reply = '{"wrong":true}\n{"second":true}';
    assert.equal((await ai.json('Select the matching JSON object', {}, { validate: v => v.second === true })).second, true);
    replyQueue = ['{"wrong":true}', '{"repaired":true}'];
    assert.equal((await ai.json('Repair invalid structure once', {}, { validate: v => v.repaired === true })).repaired, true);
    reply = '{"transport":true}'; responseSuffix = '\n{"provider_metadata":{"request":"extra"}}';
    assert.equal((await ai.json('Accept valid response with trailing provider JSON', {}, { validate: v => v.transport === true })).transport, true);
    responseSuffix = '';
    const cache = await mkdtemp(path.join(os.tmpdir(), 'historyai-ai-cache-'));
    try {
      ai.cacheDir = cache;
      await ai.json('Cached worker', { scene: 'one' });
      const count = calls;
      await ai.json('Cached worker', { scene: 'one' });
      assert.equal(calls, count);
      await ai.json('Cached worker', { scene: 'changed' });
      assert.equal(calls, count + 1);
    } finally { delete ai.cacheDir; await rm(cache, { recursive: true, force: true }); }
    reply = '{"ok":false}';
    await assert.rejects(ai.json('Return JSON {ok:true}', {}, { validate: v => v.ok === true }), e => e.code === 'AI_INVALID_OUTPUT');
    await assert.rejects(ai.json('Review image', {}, { imagePath: 'unused.png' }), e => e.code === 'AI_NOT_CONFIGURED');
    assert.throws(() => validateServiceSettings({ kind: 'compatible', endpoint: 'http://remote.example/v1', model: 'deepseek', visionModel: '', apiKey: '' }));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('fact checker rejects fabricated evidence even when AI claims support', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-evidence-'));
  try {
    await atomicWriteJson(path.join(root, 'research/research.json'), { sources: [{ id: 'source-1', excerpt: 'The expedition crossed the river at dawn.' }], claims: [{ id: 'claim-1', statement: 'The expedition crossed at noon.', sourceIds: [] }] });
    const ai = { json: async () => ({ claims: [{ id: 'claim-1', status: 'supported', rationale: 'A fabricated quote', evidence: [{ sourceId: 'source-1', quote: 'The expedition crossed the river at noon.' }] }] }) };
    await new FactCheckAgent().run({ paths: { artifacts: root }, providers: { ai } });
    const report = await readJson(path.join(root, 'research/fact-check.json'));
    assert.equal(report.claims[0].status, 'UNVERIFIED');
    assert.equal(report.claims[0].evidence.length, 0);
    assert.equal(report.productionReady, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fact-check gate requires two independent sources and one strong tier for VERIFIED', () => {
  const sources = [
    { id: 'academic', trustTier: 'B', independenceGroup: 'publisher-one' },
    { id: 'encyclopedia', trustTier: 'C', independenceGroup: 'publisher-two' },
    { id: 'copied', trustTier: 'C', independenceGroup: 'publisher-two' },
  ];
  const one = classifyClaimEvidence({}, [{ sourceId: 'academic', stance: 'SUPPORTS' }], sources);
  assert.equal(one.status, 'SUPPORTED');
  const independent = classifyClaimEvidence({}, [{ sourceId: 'academic', stance: 'SUPPORTS' }, { sourceId: 'encyclopedia', stance: 'SUPPORTS' }], sources);
  assert.equal(independent.status, 'VERIFIED');
  const copied = classifyClaimEvidence({}, [{ sourceId: 'encyclopedia', stance: 'SUPPORTS' }, { sourceId: 'copied', stance: 'SUPPORTS' }], sources);
  assert.equal(copied.status, 'SUPPORTED');
  const conflict = classifyClaimEvidence({}, [{ sourceId: 'academic', stance: 'SUPPORTS' }, { sourceId: 'encyclopedia', stance: 'CONTRADICTS' }], sources);
  assert.equal(conflict.status, 'DISPUTED');
});

test('multi-source research keeps successful providers when another provider is unavailable', async () => {
  const provider = new MultiSourceResearchProvider([
    { id: 'primary', search: async items => [{ id: 'source-a', claimIds: [items[0].claimId], trustTier: 'A' }] },
    { id: 'academic', search: async () => { throw new Error('temporary outage'); } },
    { id: 'encyclopedia', search: async () => [{ id: 'source-c', trustTier: 'C' }] },
  ]);
  const result = await provider.search([{ claimId: 'claim-001', query: 'historical event' }], 'vi-VN');
  assert.deepEqual(result.sources.map(source => source.id), ['source-a', 'source-c']);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /academic/);
});

test('user-supplied sources cannot promote their own trust tier', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-user-source-'));
  try {
    const input = path.join(root, 'input'); const artifacts = path.join(root, 'artifacts');
    await mkdir(input); await mkdir(artifacts, { recursive: true });
    await writeFile(path.join(input, 'script.txt'), 'Năm 938, một trận chiến lịch sử đã diễn ra trên sông Bạch Đằng.\n');
    await new ResearchAgent().run({ paths: { input, artifacts }, project: { metadata: { sources: [{ title: 'Nguồn tự khai', excerpt: 'Một đoạn trích do người dùng cung cấp.', trustTier: 'A' }] } }, providers: {} });
    const result = await readJson(path.join(artifacts, 'research/research.json'));
    assert.equal(result.sources[0].trustTier, 'D');
    assert.equal(result.sources[0].claimedTrustTier, 'A');
  } finally { await rm(root, { recursive: true, force: true }); }
});
