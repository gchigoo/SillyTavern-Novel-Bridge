import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/script.js') return { url: 'nb-mock:///script.js', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'nb-mock:///script.js') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const extension_prompt_types = { IN_CHAT: 1 }; export const extension_prompt_roles = { SYSTEM: 0 };',
      };
    }
    return nextLoad(url, context);
  },
});

class MockElement {
  constructor(tag, attrs = '', inner = '') {
    this.tagName = tag.toUpperCase();
    this.id = '';
    this.className = '';
    this.value = (/value="([^"]*)"/.exec(attrs)?.[1]) ?? inner;
    this.checked = false;
    this.disabled = false;
    this.readOnly = /\breadonly\b/i.test(attrs);
    this.hidden = false;
    this.open = false;
    this.href = '';
    this.textContent = inner;
    this.children = [];
    this.isConnected = true;
    this._classes = new Set();
    this._listeners = new Map();
    this._byNb = new Map();
  }
  set innerHTML(html) {
    this._byNb.clear();
    const re = /<(section|input|button|div|pre|details|select|textarea|a)\b([^>]*)data-nb="([^"]+)"([^>]*)>([\s\S]*?)(?:<\/\1>)?/g;
    for (const match of html.matchAll(re)) {
      const [, tag, before, name, after, body] = match;
      const inner = ['textarea'].includes(tag) ? body.replace(/<\/textarea>[\s\S]*$/, '') : '';
      this._byNb.set(name, new MockElement(tag, `${before} ${after}`, inner));
    }
  }
  querySelector(selector) {
    const m = /^\[data-nb="([^"]+)"\]$/.exec(selector);
    return m ? (this._byNb.get(m[1]) || null) : null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  async trigger(type, event = { type }) {
    const list = this._listeners.get(type) || [];
    const results = [];
    for (const fn of list) results.push(await fn(event));
    return results;
  }
  dispatchEvent(event) {
    for (const fn of this._listeners.get(event.type) || []) fn(event);
    return true;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) if (child instanceof MockElement) child.isConnected = false;
    this.children = [...nodes];
    if (this.tagName === 'SELECT') this.value = nodes[0]?.value ?? '';
    this.textContent = '';
  }
  append(...nodes) {
    for (const node of nodes) if (node instanceof MockElement) node.isConnected = true;
    this.children.push(...nodes);
  }
  get classList() {
    const set = this._classes;
    return {
      toggle(cls, force) {
        const on = force === undefined ? !set.has(cls) : !!force;
        if (on) set.add(cls); else set.delete(cls);
        return on;
      },
      contains(cls) { return set.has(cls); },
    };
  }
}

const novelId = '20feb9bd-3c23-44b6-b9a6-0d9b04b732a8';
const mount = new MockElement('div');
const sendTextarea = new MockElement('textarea');
let drawer = null;
const eventListeners = new Map();
const toasts = [];
let extensionPrompt = '';
let fetchHandler = async () => ({ status: 200, payload: {} });
let generateImpl = async () => {};

const stContext = {
  chatId: 'novel-chat',
  characterId: 0,
  characters: [{ name: 'Narrator', avatar: 'card.png' }],
  chat: [],
  chatMetadata: { integrity: '11111111-1111-4111-8111-111111111111' },
  streamingProcessor: null,
  saveMetadataDebounced() {},
  async saveMetadata() {},
  async saveChat() {},
  getTokenCountAsync: async text => text.length,
  getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
  setExtensionPrompt(_key, text) { extensionPrompt = text; },
  async generate(type) { return generateImpl(type); },
  eventTypes: Object.fromEntries(['CHAT_CHANGED', 'GENERATION_AFTER_COMMANDS', 'MESSAGE_RECEIVED', 'GENERATION_STOPPED', 'GENERATION_ENDED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_SENT'].map(k => [k, k])),
  eventSource: {
    on(name, fn) {
      if (!eventListeners.has(name)) eventListeners.set(name, []);
      eventListeners.get(name).push(fn);
    },
  },
};

const emit = async (name, ...args) => {
  for (const fn of eventListeners.get(name) || []) await fn(...args);
};

globalThis.Option = class Option { constructor(text, value) { this.text = text; this.value = value; } };
globalThis.Event = class Event { constructor(type, init) { this.type = type; Object.assign(this, init); } };
globalThis.confirm = () => true;
globalThis.prompt = () => '测试小说';
globalThis.window = globalThis;
globalThis.toastr = { error(msg) { toasts.push(msg); } };
globalThis.SillyTavern = { getContext: () => stContext };
globalThis.document = {
  readyState: 'complete',
  createElement: tag => new MockElement(tag),
  querySelector(sel) {
    if (sel === '#novel_bridge_drawer') return drawer;
    if (sel === '#extensions_settings2') return mount;
    if (sel === '#send_textarea') return sendTextarea;
    return null;
  },
};
const originalAppend = mount.append.bind(mount);
mount.append = (...nodes) => {
  for (const n of nodes) if (n?.id === 'novel_bridge_drawer') drawer = n;
  return originalAppend(...nodes);
};
globalThis.fetch = async (url, options = {}) => {
  const { status = 200, payload = {} } = await fetchHandler(url, options);
  return { ok: status >= 200 && status < 300, status, json: async () => structuredClone(payload) };
};

await import('../../index.js');
const $ = name => drawer.querySelector(`[data-nb="${name}"]`);

async function setupManualChat() {
  toasts.length = 0;
  extensionPrompt = '';
  sendTextarea.value = '';
  stContext.streamingProcessor = null;
  stContext.chat = [{ is_user: true, name: '作者', mes: '开篇' }];
  stContext.chatMetadata = {
    integrity: crypto.randomUUID(),
    novelBridge: { enabled: true, novelId, chapterNumber: 2, editors: {}, canonEditors: {} },
  };
  fetchHandler = async url => {
    if (url.endsWith('/novels')) return { payload: { novels: [{ id: novelId, title: '白塔记', canon: '', canonRevision: 0, epoch: 1 }] } };
    if (url.endsWith(`/novels/${novelId}`)) return { payload: { novel: { id: novelId, title: '白塔记', canon: '设定', canonRevision: 1, epoch: 1 }, chapters: [{ number: 1, title: '一', revision: 1, needsReview: false }], jobs: [] } };
    if (url.endsWith('/context')) return { payload: { contextText: '【作者设定】\n白塔设定', sources: [{ chapterNumber: 1, revision: 1, text: '林岚入塔' }], warnings: [] } };
    return { payload: {} };
  };
  await emit('CHAT_CHANGED');
  $('outline').value = '林岚调查白塔底层账册';
  $('outline').dispatchEvent(new Event('input', { bubbles: true }));
}

test('manual generate preserves interceptor block reason and toastr alert instead of overwriting status', async () => {
  await setupManualChat();
  const prevFetch = fetchHandler;
  fetchHandler = async (url, opts) => {
    if (url.endsWith('/context')) {
      return { status: 409, payload: { error: { code: 'REVIEW_REQUIRED', message: '前序章节待复核，请重新确认定稿', details: { chapters: [1] } } } };
    }
    return prevFetch(url, opts);
  };
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    let aborted = false;
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => { aborted = true; }, type);
    assert.equal(aborted, true);
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.match($('status').textContent, /前序章节待复核.*第 1 章/);
  assert.equal($('status').classList.contains('nb-error'), true);
  assert.ok(toasts.some(t => t.includes('前序章节待复核')));
  assert.equal($('draft').value, '');
});

test('manual generate refuses to copy stopped stream into draft and fills draft only on clean completion', async () => {
  await setupManualChat();
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('unexpected abort'), type);
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '半截被中止的章节正文' });
    stContext.streamingProcessor = { isFinished: false, isStopped: true, abortController: { signal: { aborted: true } } };
    await emit('GENERATION_STOPPED');
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal($('draft').value, '');
  assert.match($('status').textContent, /生成已中止/);
  assert.equal($('status').classList.contains('nb-error'), true);

  stContext.streamingProcessor = null;
  sendTextarea.value = '';
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('unexpected abort'), type);
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '完整生成的第二章正文' });
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal($('draft').value, '完整生成的第二章正文');
  assert.match($('status').textContent, /已填入生成草稿/);
});

test('manual interceptor survives nested quiet generation without losing injected memory prompt', async () => {
  await setupManualChat();
  let promptDuringQuiet = null;
  let promptForMainModel = null;
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('aborted'), type);
    // Simulate a higher-loading-order extension running generateQuietPrompt() inside its interceptor.
    await emit('GENERATION_AFTER_COMMANDS', 'quiet', {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('quiet aborted'), 'quiet');
    promptDuringQuiet = extensionPrompt;
    await emit('GENERATION_ENDED');
    promptForMainModel = extensionPrompt;
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '主模型拿到了完整设定记忆后的正文' });
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal(promptDuringQuiet, '');
  assert.match(promptForMainModel, /白塔设定/);
  assert.equal($('draft').value, '主模型拿到了完整设定记忆后的正文');
});

test('enabling auto memory disables manual mode and invalidates in-flight manual recall', async () => {
  await setupManualChat();
  let releaseRecall;
  const recallGate = new Promise(resolve => { releaseRecall = resolve; });
  const baseFetch = fetchHandler;
  fetchHandler = async (url, opts) => {
    if (url.endsWith(`/novels/${novelId}/context`)) {
      await recallGate;
      return { payload: { contextText: '过期的手动记忆预览', sources: [], warnings: [] } };
    }
    if (url.endsWith('/chats')) return { payload: { id: JSON.parse(opts.body).id, epoch: 0, entries: [] } };
    if (url.includes('/chats/') && url.endsWith('/stage')) return { payload: { staged: 1 } };
    if (url.includes('/chats/') && url.endsWith('/sync')) return { payload: { epoch: 1 } };
    return baseFetch(url, opts);
  };
  const pendingRecall = $('recall').trigger('click');
  $('autoEnabled').checked = true;
  await $('autoEnabled').trigger('change');
  assert.equal($('enabled').checked, false);
  assert.equal(stContext.chatMetadata.novelBridge.enabled, false);
  releaseRecall();
  await pendingRecall;
  assert.equal($('context').textContent, '');
  // Clean up auto mode timers
  $('autoEnabled').checked = false;
  await $('autoEnabled').trigger('change');
});

test('chatChanged immediately clears activeNovel and locks canon while /novels is pending or failing', async () => {
  await setupManualChat();
  assert.equal($('canon').readOnly, false);
  assert.equal($('canon').value, '设定');

  stContext.chatId = 'other-chat';
  stContext.chatMetadata = {
    integrity: crypto.randomUUID(),
    novelBridge: { enabled: true, novelId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', chapterNumber: 1, editors: {}, canonEditors: {} },
  };
  let rejectNovels;
  fetchHandler = url => {
    if (url.endsWith('/novels')) return new Promise((_, reject) => { rejectNovels = reject; });
    return { payload: {} };
  };
  const switching = emit('CHAT_CHANGED');
  assert.equal($('canon').readOnly, true);
  assert.equal($('canon').value, '');
  await $('saveCanon').trigger('click');
  assert.match($('status').textContent, /请先载入小说/);
  rejectNovels(new Error('network error'));
  await switching;
  assert.equal($('canon').readOnly, true);
});

test('manual generate checks stream.isFinished and skips placeholder and tool messages', async () => {
  await setupManualChat();
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('unexpected abort'), type);
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '未结束的流' });
    stContext.streamingProcessor = { isFinished: false, isStopped: false, abortController: { signal: { aborted: false } } };
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal($('draft').value, '');
  assert.match($('status').textContent, /生成已中止/);

  stContext.streamingProcessor = { isFinished: true, isStopped: false, abortController: { signal: { aborted: false } } };
  sendTextarea.value = '';
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('unexpected abort'), type);
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '真正生成的正文' });
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: 'tool output', extra: { tool_invocations: [{}] } });
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '...' });
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal($('draft').value, '真正生成的正文');
});

test('analyze ignores stale result when outline changes and nested quiet does not restore stale prompt when outline changes', async () => {
  await setupManualChat();
  $('draft').value = '草稿内容';
  const baseFetch = fetchHandler;
  fetchHandler = async (url, opts) => {
    if (url.endsWith('/analyze')) {
      $('outline').value = '用户改写后的大纲';
      return { payload: { summary: '不应填入的摘要', stateDelta: [], warnings: [], sourceHash: '0'.repeat(64) } };
    }
    return baseFetch(url, opts);
  };
  await $('analyze').trigger('click');
  assert.equal($('summary').value, '');

  await setupManualChat();
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('aborted'), type);
    assert.match(extensionPrompt, /白塔设定/);
    await emit('GENERATION_AFTER_COMMANDS', 'quiet', {}, false);
    assert.equal(extensionPrompt, '');
    $('outline').value = '中途修改的大纲';
    $('outline').dispatchEvent(new Event('input', { bubbles: true }));
    await emit('GENERATION_ENDED');
    assert.equal(extensionPrompt, '', 'stale manual prompt must not be restored after outline changed');
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
});

test('finalize sends expectedEpoch tracked from loadNovel/recall/loadChapter/analyze and advances it on success', async () => {
  await setupManualChat();
  const finalizePayloads = [];
  const baseFetch = fetchHandler;
  fetchHandler = async (url, opts) => {
    if (url.endsWith('/analyze')) {
      const body = JSON.parse(opts.body);
      const buf = new TextEncoder().encode(body.content);
      const digest = await crypto.subtle.digest('SHA-256', buf);
      const sourceHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
      return { payload: { summary: '分析后摘要', stateDelta: [], warnings: [], sourceHash, epoch: 7 } };
    }
    if (url.endsWith('/finalize')) {
      const body = JSON.parse(opts.body);
      finalizePayloads.push(body);
      return { payload: { chapterNumber: 2, revision: body.expectedRevision + 1, jobId: crypto.randomUUID(), syncStatus: 'queued', invalidatedChapters: [], epoch: (body.expectedEpoch ?? 1) + 1 } };
    }
    return baseFetch(url, opts);
  };
  $('draft').value = '第二章完整正文';
  $('summary').value = '第二章摘要';
  await $('finalize').trigger('click');
  assert.equal(finalizePayloads[0].expectedEpoch, 1);

  $('draft').value = '第二章修订正文';
  await $('finalize').trigger('click');
  assert.equal(finalizePayloads[1].expectedEpoch, 2);

  await $('analyze').trigger('click');
  assert.equal($('summary').value, '分析后摘要');
  await $('finalize').trigger('click');
  assert.equal(finalizePayloads[2].expectedEpoch, 7);
});

test('atomic loadChapter, legacy needsReview epoch gate, disabled-auto prompt isolation, concurrent quiet buffering, outline change guard, and autoContext reset', async () => {
  await setupManualChat();
  // M7: MESSAGE_UPDATED / MESSAGE_SENT while auto mode is disabled must NOT clear manual mode's prompt.
  await emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('aborted'), 'normal');
  assert.match(extensionPrompt, /白塔设定/);
  await emit('MESSAGE_UPDATED', 0);
  await emit('MESSAGE_SENT', 0);
  assert.match(extensionPrompt, /白塔设定/, 'disabled auto-memory listener must not clear manual prompt');
  await emit('GENERATION_ENDED');

  // M4 (manual): Nested quiet starting while /context is in flight buffers prompt until quiet ends.
  let releaseCtx;
  const baseFetch = fetchHandler;
  fetchHandler = async (url, opts) => {
    if (url.endsWith('/context')) {
      await new Promise(r => { releaseCtx = r; });
    }
    return baseFetch(url, opts);
  };
  await emit('GENERATION_AFTER_COMMANDS', 'normal', {}, false);
  const pendingIntercept = globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('aborted'), 'normal');
  while (!releaseCtx) await new Promise(r => setTimeout(r, 10));
  await emit('GENERATION_AFTER_COMMANDS', 'quiet', {}, false);
  await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => {}, 'quiet');
  releaseCtx();
  await pendingIntercept;
  assert.equal(extensionPrompt, '', 'manual prompt must stay buffered while quiet is active');
  await emit('GENERATION_ENDED');
  assert.match(extensionPrompt, /白塔设定/, 'manual prompt restores after quiet ends');
  await emit('GENERATION_ENDED');
  fetchHandler = baseFetch;

  // L1: Outline modified during manual generate() prevents auto-overwriting draft with old outline's output.
  $('draft').value = '';
  sendTextarea.value = '';
  generateImpl = async type => {
    await emit('GENERATION_AFTER_COMMANDS', type, {}, false);
    await globalThis.novelBridgeInterceptor(stContext.chat, 16000, () => assert.fail('aborted'), type);
    $('outline').value = '生成中途改掉的新大纲';
    stContext.chat.push({ is_user: false, name: 'Narrator', mes: '按旧大纲生成的章节正文' });
    await emit('GENERATION_ENDED');
  };
  await $('generate').trigger('click');
  assert.equal($('draft').value, '');
  assert.match($('status').textContent, /大纲已变更/);

  // M1 + H3: Legacy draft without expectedEpoch on a needsReview chapter blocks finalize until atomic loadChapter runs.
  stContext.chatMetadata = {
    integrity: crypto.randomUUID(),
    novelBridge: {
      enabled: true, novelId, chapterNumber: 2,
      editors: { [`${novelId}:2`]: { title: '二', outline: '纲', storyTime: '', draft: '旧遗留草稿', summary: '旧摘要', delta: '[]', expectedRevision: 1 } },
      canonEditors: {},
    },
  };
  let detailCalls = 0, chapterCalls = 0;
  fetchHandler = async (url, opts) => {
    if (url.endsWith(`/novels/${novelId}`)) {
      detailCalls++;
      return { payload: { novel: { id: novelId, title: '白塔记', canon: '新设定', canonRevision: 2, epoch: 5 }, chapters: [{ number: 1, title: '一', revision: 1, needsReview: false }, { number: 2, title: '二', revision: 1, needsReview: true }], jobs: [] } };
    }
    if (url.endsWith(`/novels/${novelId}/chapters/2`)) {
      chapterCalls++;
      return { payload: { chapter: { number: 2, title: '二', revision: 1, content: '服务器定稿', summary: '服务器摘要', stateDelta: [], storyTime: '', needsReview: true }, epoch: 5 } };
    }
    if (url.endsWith('/finalize')) {
      const body = JSON.parse(opts.body);
      assert.equal(body.expectedEpoch, 5);
      return { payload: { chapterNumber: 2, revision: 2, jobId: crypto.randomUUID(), syncStatus: 'queued', invalidatedChapters: [], epoch: 6 } };
    }
    return baseFetch(url, opts);
  };
  await emit('CHAT_CHANGED');
  await $('finalize').trigger('click');
  assert.match($('status').textContent, /待复核状态/);
  const detailsBeforeLoad = detailCalls;
  await $('load').trigger('click');
  assert.equal(chapterCalls, 1);
  assert.equal(detailCalls, detailsBeforeLoad, 'loadChapter must use single atomic chapter snapshot without extra detail call');
  await $('finalize').trigger('click');
  assert.match($('status').textContent, /已保存/);

  // L2: Switching chats clears autoContext preview.
  $('autoContext').textContent = '上一聊天的残留预览';
  stContext.chatId = 'clean-chat';
  stContext.chatMetadata = { integrity: crypto.randomUUID() };
  await emit('CHAT_CHANGED');
  assert.equal($('autoContext').textContent, '');
});
