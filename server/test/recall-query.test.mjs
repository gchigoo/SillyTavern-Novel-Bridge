import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compactRecallQuery, recallTokenCount, RECALL_QUERY_TOKENS } from '../src/recall-query.mjs';
import { Hindsight, Analyzer, ProviderError, recallFailure, analysisFailure, jsonRequest } from '../src/hindsight.mjs';
import { ChatStore, ChatHindsight, ChatWorker, chatContext } from '../src/chat-memory.mjs';
import { Store } from '../src/store.mjs';
import { Worker, runConcurrent } from '../src/worker.mjs';
import { createApp } from '../src/server.mjs';
import { buildRecallQuery } from '../../helpers.mjs';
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

    assert.equal(services.state.recalls[0].body.max_tokens, 3000);
    assert.equal(services.state.recalls[1].body.max_tokens, 2500);
    const manyChapters = [1, 2, 3, 4].map(number => ({ number, revision: 1, needsReview: false }));
    const manyEntries = [1, 2, 3, 4].map(() => ({ message_id: id, revision: 1 }));
    await hindsight.recall(id, manyChapters, 5, query);
    await chatHindsight.recall(id, manyEntries, query);
    for (const call of services.state.recalls.slice(2)) {
      assert.equal(call.body.tags, undefined);
      assert.equal(call.body.tags_match, undefined);
    }
    assert.equal(services.state.recalls[2].body.max_tokens, 6000);
    assert.equal(services.state.recalls[3].body.max_tokens, 5000);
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

test('two-section recall compaction preserves both head and tail of user request and recent scene within 480 tokens', () => {
  const userPrompt = '请根据以下细纲续写第三章：' + '林岚潜入白塔底层查验旧年粮饷总账，发现军需官伪造印信并与北境商队暗通款曲。'.repeat(12) + '【收尾关键要求】：结尾必须揭露副将其实就是当年失踪的兄长！';
  const prevScene = '第二章正文开头：白塔风雪夜。' + '众人围炉商议城防与旧案线索，长老交出半枚铜符。'.repeat(80) + '第二章结尾：林岚握紧铜符推开了白塔暗门。';
  // Both new frontend buildRecallQuery + backend compactRecallQuery and legacy oversized two-section payload
  const fromFrontend = compactRecallQuery(buildRecallQuery([{ role: 'assistant', content: prevScene }, { role: 'user', content: userPrompt }]));
  const legacyOversized = compactRecallQuery(`当前续写要求：${userPrompt}\n最近正文线索：${prevScene}`);
  for (const bounded of [fromFrontend, legacyOversized]) {
    assert.ok(recallTokenCount(bounded) <= RECALL_QUERY_TOKENS);
    assert.match(bounded, /请根据以下细纲续写第三章/);
    assert.match(bounded, /失踪的兄长/);
    assert.match(bounded, /白塔风雪夜/);
    assert.match(bounded, /推开了白塔暗门/);
  }
});

test('ChatWorker strips inline reasoning before Hindsight retain, deletes pure-think documents, and Analyzer supports optional reasoningEffort', async () => {
  const services = await startMockServices();
  const exportRoot = await mkdtemp(path.join(tmpdir(), 'nb-chat-strip-'));
  try {
    const analyzerOff = new Analyzer({ url: services.url, key: 'k', reasoningEffort: null });
    const analyzerHigh = new Analyzer({ url: services.url, key: 'k', reasoningEffort: 'high' });
    await analyzerOff.analyze('ctx', '草稿一');
    await analyzerHigh.analyze('ctx', '草稿二');
    assert.equal('reasoning_effort' in services.state.analyses[0], false);
    assert.equal(services.state.analyses[1].reasoning_effort, 'high');

    const vaultId = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
    const msg1 = '11111111-1111-4111-8111-111111111111';
    const msg2 = '22222222-2222-4222-8222-222222222222';
    const raw1 = '<think>隐藏思维链：假设主角失败</think>林岚推开白塔铁门。<SUOT>1. 假定全书完结</SUOT>';
    const raw2 = '<thinking>仅有思考没有正文的占位消息</thinking>';
    const updates = [];
    const provider = new ChatHindsight({ url: services.url, key: 'test', operationTimeout: 2000 });
    const worker = new ChatWorker({ pool: {} }, provider, { exportRoot });
    const mockDb = { query: async (sql, params) => { updates.push({ sql, params }); return { rows: [] }; } };

    await worker.process(mockDb, { id: randomUUID(), vault_id: vaultId, message_id: msg1, revision: 1, operation_id: randomUUID(), attempts: 0, exported: false, submitted_at: null, content_hash: 'a'.repeat(64), role: 'assistant', name: '角色', content: raw1 });
    assert.equal(services.state.retains.length, 1);
    assert.equal(services.state.retains[0].body.items[0].content, '林岚推开白塔铁门。');
    const exported1 = JSON.parse(await readFile(path.join(exportRoot, `chat-${vaultId}`, msg1, 'r1.json'), 'utf8'));
    assert.equal(exported1.content, raw1);

    await worker.process(mockDb, { id: randomUUID(), vault_id: vaultId, message_id: msg2, revision: 1, operation_id: randomUUID(), attempts: 0, exported: false, submitted_at: null, content_hash: 'b'.repeat(64), role: 'assistant', name: '角色', content: raw2 });
    assert.equal(services.state.retains.length, 1);
    assert.equal(services.state.deletes.length, 1);
    assert.equal(services.state.deletes[0].document, `message-${msg2}`);

    const pureThinkVault = '30feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
    await worker.process(mockDb, { id: randomUUID(), vault_id: pureThinkVault, message_id: msg2, revision: 1, operation_id: randomUUID(), attempts: 0, exported: false, submitted_at: null, content_hash: 'c'.repeat(64), role: 'assistant', name: '角色', content: '<think>仅思考</think>' });
    assert.ok(services.state.banks.some(b => b.bank === `chat-${pureThinkVault}`), 'pure-reasoning message must ensureBank before remove');
  } finally {
    await services.close();
    await rm(exportRoot, { recursive: true, force: true });
  }
});

test('Worker caps queued admission to exact maxInFlight headroom, skips TOAST content on polls, and retry handles queued superseding and operation_timeout', async () => {
  const queries = [];
  const novelId = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
  const op1 = randomUUID(), op2 = randomUUID();
  const mockClient = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes("count(*)::int AS n FROM nb_jobs WHERE status='processing'")) return { rows: [{ n: 19 }] };
      if (sql.includes('FROM nb_jobs j JOIN nb_revisions r')) {
        if (params[0].includes('processing')) {
          return { rows: [{ id: randomUUID(), novel_id: novelId, chapter_no: 1, revision: 1, operation_id: op1, status: 'processing', exported: true, submitted_at: new Date().toISOString(), attempts: 0, title: null, content: null, summary: null, story_time: null }] };
        }
        if (params[0].includes('queued')) {
          // Verify exact remaining slot limit (20 - 19 = 1) was passed as LIMIT $2
          assert.equal(params[1], 1);
          return { rows: [{ id: randomUUID(), novel_id: novelId, chapter_no: 2, revision: 1, operation_id: op2, status: 'queued', exported: false, submitted_at: null, attempts: 0, title: '二', content: '正文', summary: '摘', story_time: '今' }] };
        }
      }
      if (sql.includes('SELECT EXISTS')) return { rows: [{ more: true }] };
      return { rows: [] };
    },
    release() {},
  };
  const mockProvider = {
    operation: async (_n, op) => (op === op1 ? 'completed' : 'not_found'),
    ensureBank: async () => {},
    retain: async () => {},
  };
  const worker = new Worker({ pool: { connect: async () => mockClient } }, mockProvider, { exportRoot: tmpdir(), maxInFlight: 20, batchSize: 20 });
  const hasMore = await worker.tick();
  assert.equal(hasMore, true);
  assert.ok(queries.some(q => q.sql.includes('CASE WHEN NOT j.exported OR j.submitted_at IS NULL THEN r.content END')));

  // Verify Store.retry rejects terminal failed job when superseded, rotates operation_id on terminal failed retry, and preserves operation_id on operation_timeout.
  let currentJob = { id: randomUUID(), chapter_no: 1, revision: 1, status: 'failed', terminal: true, error: 'operation_failed', operation_id: op1 };
  let hasNewer = 1;
  let updatedOpId = null;
  const mockStore = Object.create(Store.prototype);
  mockStore.transaction = async fn => fn({
    async query(sql, params) {
      if (sql.startsWith('SELECT * FROM nb_novels')) return { rows: [{ id: novelId, owner: 'alice' }] };
      if (sql.startsWith('SELECT * FROM nb_jobs WHERE id=$1')) return { rows: [currentJob] };
      if (sql.includes('SELECT 1 FROM nb_jobs WHERE novel_id=$1 AND chapter_no=$2 AND revision>$3')) {
        assert.ok(!sql.includes('queued'), 'superseded check must not ignore queued newer revisions');
        return { rows: hasNewer ? [{}] : [] };
      }
      if (sql.startsWith("UPDATE nb_jobs SET status='queued'")) { updatedOpId = params[1]; return { rows: [] }; }
      return { rows: [] };
    },
  });
  await assert.rejects(mockStore.retry('alice', novelId, currentJob.id), { code: 'JOB_SUPERSEDED' });

  hasNewer = 0;
  await mockStore.retry('alice', novelId, currentJob.id);
  assert.notEqual(updatedOpId, op1, 'terminal failure retry must rotate operation_id');

  currentJob = { ...currentJob, status: 'paused', terminal: false, error: 'operation_timeout' };
  await mockStore.retry('alice', novelId, currentJob.id);
  assert.equal(updatedOpId, op1, 'operation_timeout retry must preserve operation_id');

  currentJob = { ...currentJob, status: 'paused', terminal: false, error: 'transport_uncertain' };
  await mockStore.retry('alice', novelId, currentJob.id);
  assert.equal(updatedOpId, op1, 'transport_uncertain retry must preserve operation_id');

  // Verify ChatStore.state SQL filters out superseded terminal failures.
  let stateJobSql = '';
  const chatStore = new ChatStore({
    pool: {},
    transaction: async fn => fn({
      async query(sql) {
        if (sql.startsWith('SELECT * FROM nb_chat_vaults')) return { rows: [{ id: novelId, owner: 'alice', epoch: 2 }] };
        if (sql.includes('GROUP BY status')) { stateJobSql = sql; return { rows: [{ status: 'synced', count: 1 }] }; }
        return { rows: [] };
      },
    }),
  });
  await chatStore.state('alice', novelId);
  assert.match(stateJobSql, /newer\.revision>j\.revision/);
});

test('runConcurrent waits for all in-flight tasks before rejecting, Worker admission bounds unsubmitted retries, and Store.finalize enforces review/epoch gates', async () => {
  let slowSettled = false;
  const started = [];
  await assert.rejects(runConcurrent([1, 2, 3, 4], 2, async item => {
    started.push(item);
    if (item === 1) { await new Promise(r => setTimeout(r, 40)); slowSettled = true; return; }
    if (item === 2) { await new Promise(r => setTimeout(r, 5)); throw new Error('boom'); }
  }), /boom/);
  assert.equal(slowSettled, true, 'sibling fiber must finish before runConcurrent exits');
  assert.deepEqual(started, [1, 2], 'no new items start after a fiber fails');

  const novelId = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
  const queries = [];
  const mockClient = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes("status='processing' OR (status='retry' AND (submitted_at IS NOT NULL OR exported))")) return { rows: [{ n: 18 }] };
      if (sql.includes('j.submitted_at IS NOT NULL OR j.exported')) return { rows: [] };
      if (sql.includes("j.submitted_at IS NULL AND (j.status='queued' OR NOT j.exported)")) {
        assert.equal(params[1], 2, 'remaining slots must be maxInFlight (20) - inFlight (18)');
        assert.deepEqual(params[0], ['retry', 'queued']);
        return { rows: [{ id: randomUUID(), novel_id: novelId, chapter_no: 1, revision: 1, operation_id: randomUUID(), status: 'retry', exported: false, submitted_at: null, attempts: 1, title: '一', content: '正', summary: '摘', story_time: '今' }] };
      }
      if (sql.includes('SELECT EXISTS')) return { rows: [{ more: true }] };
      return { rows: [] };
    },
    release() {},
  };
  const worker = new Worker({ pool: { connect: async () => mockClient } }, { operation: async () => 'not_found', ensureBank: async () => {}, retain: async () => {} }, { exportRoot: tmpdir(), maxInFlight: 20, batchSize: 20 });
  const more = await worker.tick();
  assert.equal(more, true, 'single-row tick that unlocks next revision must report more=true');
  assert.ok(queries.some(q => q.sql.includes("status='processing' OR (status='retry' AND (submitted_at IS NOT NULL OR exported))")));

  let staleChapters = [1];
  let novelEpoch = 5;
  let currentChapterRow = [];
  const mockStore = Object.create(Store.prototype);
  mockStore.transaction = async fn => fn({
    async query(sql) {
      if (sql.startsWith('SELECT * FROM nb_novels')) return { rows: [{ id: novelId, owner: 'alice', epoch: novelEpoch }] };
      if (sql.startsWith('SELECT * FROM nb_requests')) return { rows: [] };
      if (sql.includes('needs_review=true')) return { rows: staleChapters.map(chapter_no => ({ chapter_no })) };
      if (sql.startsWith('SELECT active_revision,needs_review FROM nb_chapters')) return { rows: currentChapterRow };
      if (sql.startsWith('UPDATE nb_chapters SET needs_review=true')) return { rows: [] };
      return { rows: [] };
    },
  });
  const baseFinalize = { requestId: randomUUID(), expectedRevision: 0, expectedEpoch: 5, title: 't', content: 'c', summary: 's', stateDelta: [], storyTime: '', sourceChatId: 'chat' };
  await assert.rejects(mockStore.finalize('alice', novelId, 2, baseFinalize), err => err.code === 'REVIEW_REQUIRED' && err.details.chapters.join() === '1');
  staleChapters = [];
  // !currentChapterRow with stale expectedEpoch rejects with CONTEXT_CHANGED
  await assert.rejects(mockStore.finalize('alice', novelId, 2, { ...baseFinalize, expectedEpoch: 4 }), { code: 'CONTEXT_CHANGED' });
  // currentChapterRow with needs_review=true and stale expectedEpoch rejects with CONTEXT_CHANGED
  currentChapterRow = [{ active_revision: 1, needs_review: true }];
  await assert.rejects(mockStore.finalize('alice', novelId, 2, { ...baseFinalize, expectedRevision: 1, expectedEpoch: 4 }), { code: 'CONTEXT_CHANGED' });
  // currentChapterRow with needs_review=false and matching active_revision succeeds even if downstream chapters advanced novelEpoch
  currentChapterRow = [{ active_revision: 1, needs_review: false }];
  const receipt = await mockStore.finalize('alice', novelId, 1, { ...baseFinalize, expectedRevision: 1, expectedEpoch: 4 });
  assert.equal(receipt.revision, 2);
  assert.equal(receipt.epoch, 6);
});
