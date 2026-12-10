import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compactRecallQuery, recallTokenCount, RECALL_QUERY_TOKENS } from '../src/recall-query.mjs';
import { Hindsight, ProviderError, recallFailure, analysisFailure, jsonRequest } from '../src/hindsight.mjs';
import { ChatHindsight, chatContext } from '../src/chat-memory.mjs';
import { runConcurrent } from '../src/worker.mjs';
import { createApp } from '../src/server.mjs';
import { startMockServices } from './mock-services.mjs';

test('recall queries fit the cl100k limit for Chinese, English, emoji and special-token literals', () => {
  for (const filler of ['林岚面对山城危局，需要继续调查粮饷与账册。', 'Long fiction with a scene and political choices. ', '🧭𠮷👨‍👩‍👧‍👦', '<|endoftext|><|fim_prefix|>']) {
    const query = '当前要求：继续第二章，调查失踪账册。\n' + filler.repeat(800) + '\n最新线索：钥匙藏在白塔。';
    const bounded = compactRecallQuery(query);
    assert.ok(recallTokenCount(query) > 500);
    assert.ok(recallTokenCount(bounded) <= RECALL_QUERY_TOKENS);
    assert.ok(bounded.startsWith('当前要求：继续第二章'));
    assert.ok(bounded.endsWith('最新线索：钥匙藏在白塔。'));
    assert.ok(!bounded.includes('\uFFFD'));
  }
  const mediumEnglish = 'Chapter outline: '.concat('The envoy crosses the mountain pass before winter arrives. '.repeat(20)).trim();
  assert.ok(mediumEnglish.length > 1000 && recallTokenCount(mediumEnglish) <= RECALL_QUERY_TOKENS);
  assert.equal(compactRecallQuery(mediumEnglish), mediumEnglish);
  const compactedCjk = compactRecallQuery('纲'.repeat(7900));
  assert.ok(recallTokenCount(compactedCjk) <= RECALL_QUERY_TOKENS);
  assert.ok(compactedCjk.includes('\n…\n'));
  assert.equal(compactRecallQuery('继续下一章'), '继续下一章');
  assert.equal(compactRecallQuery('<|endoftext|>'), '<|endoftext|>');
});

test('both provider paths bound real HTTP recall payloads, cache bank setup, and cap large tag arrays', async () => {
  const services = await startMockServices();
  try {
    const options = { url: services.url, key: 'test', recallTimeout: 3000, maxRecallTags: 3 };
    const id = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
    const query = '继续下一章。' + '中文长篇正文与人物交锋。'.repeat(500);
    const hindsight = new Hindsight(options);
    const chatHindsight = new ChatHindsight(options);
    await Promise.all([hindsight.ensureBank(id), hindsight.ensureBank(id), hindsight.ensureBank(id)]);
    await Promise.all([chatHindsight.ensureBank(id), chatHindsight.ensureBank(id), chatHindsight.ensureBank(id)]);
    assert.equal(services.state.banks.length, 2);

    let active = 0, peak = 0;
    const processed = [];
    await runConcurrent([1, 2, 3, 4, 5, 6], 3, async item => {
      active++; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 15));
      processed.push(item);
      active--;
    });
    assert.equal(peak, 3);
    assert.deepEqual(processed.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);

    await hindsight.recall(id, [{ number: 1, revision: 1 }], 2, query);
    await chatHindsight.recall(id, [{ message_id: id, revision: 1 }], query);
    assert.equal(services.state.recalls.length, 2);
    for (const call of services.state.recalls) {
      assert.ok(recallTokenCount(call.body.query) <= 480);
      assert.equal(call.body.tags_match, 'any_strict');
      assert.equal(call.body.tags.length, 1);
    }

    const manyChapters = [1, 2, 3, 4].map(number => ({ number, revision: 1, needsReview: false }));
    const manyEntries = [1, 2, 3, 4].map(() => ({ message_id: id, revision: 1 }));
    await hindsight.recall(id, manyChapters, 5, query);
    await chatHindsight.recall(id, manyEntries, query);
    for (const call of services.state.recalls.slice(2)) {
      assert.equal(call.body.tags, undefined);
      assert.equal(call.body.tags_match, undefined);
    }
  } finally { await services.close(); }
});

test('recall and analysis failures expose safe categories without upstream bodies', () => {
  const failure = recallFailure(new ProviderError('provider_http', 400), true);
  assert.equal(failure.code, 'RECALL_FAILED');
  assert.match(failure.message, /HTTP 400/);
  assert.match(failure.message, /重新生成/);
  assert.match(recallFailure(new ProviderError('transport_uncertain')).message, /超时/);

  assert.match(analysisFailure(new ProviderError('provider_http', 401)).message, /HTTP 401/);
  assert.match(analysisFailure(new ProviderError('transport_uncertain')).message, /超时/);
  assert.match(analysisFailure(new ProviderError('analysis_schema')).message, /结构/);
  assert.match(analysisFailure(new ProviderError('analysis_json')).message, /有效 JSON/);
});

test('jsonRequest classifies mid-body disconnect as transport_uncertain and handles 204', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/empty') { res.writeHead(204).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
    res.write('{"partial":');
    setTimeout(() => req.socket.destroy(), 15);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await jsonRequest(`${base}/empty`, { key: 'k', timeout: 1000 }), {});
    await assert.rejects(jsonRequest(`${base}/abort`, { key: 'k', timeout: 1000 }), err => err instanceof ProviderError && err.category === 'transport_uncertain');
  } finally {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
});

test('chatContext skips null fact elements and createApp validates exact PUBLIC_ORIGIN and cache headers', async () => {
  const id = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
  const msgId = '11111111-1111-4111-8111-111111111111';
  const mockStore = {
    snapshot: async () => [{ message_id: msgId, revision: 1, position: 0, role: 'assistant', status: 'synced' }],
    checkEpoch: async () => {},
  };
  const mockProvider = {
    recall: async () => [null, undefined, { text: '有效事实', type: 'world', document_id: `message-${msgId}`, metadata: { vault_id: id, message_id: msgId, revision: '1', role: 'assistant' }, tags: [`msg-${msgId}-r-1`] }],
  };
  const ctxResult = await chatContext(mockStore, mockProvider, 'alice', id, { expectedEpoch: 1, query: 'q', exclude: [] });
  assert.equal(ctxResult.sources.length, 1);

  assert.throws(() => createApp({ store: { pool: {} }, hindsight: { url: 'http://x', key: 'k' }, analyzer: {}, gatewaySecret: 'a'.repeat(24), publicOrigin: 'https://tavern.example/' }));
  const app = createApp({ store: { pool: {}, list: async () => [] }, hindsight: { url: 'http://x', key: 'k' }, analyzer: {}, gatewaySecret: 'a'.repeat(24), publicOrigin: 'https://tavern.example' });
  const srv = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/novel-bridge/api/novels`, { headers: { 'X-Novel-Gateway': 'a'.repeat(24), 'X-Novel-User': 'alice' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); });
  }
});
