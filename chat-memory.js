import { draftHash, buildRecallQuery } from './helpers.mjs';

const FIELD = 'novelBridgeMemory';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const supported = type => ['normal', 'continue', 'regenerate', 'swipe'].includes(type || 'normal');
export const bodyOf = message => ({ role: message.is_user ? 'user' : 'assistant', name: String(message.name ?? ''), content: String(message.mes ?? '') });
export const bodyHash = body => draftHash(JSON.stringify([body.role, body.name, body.content]));
const hashCache = new WeakMap();
const stoppedWhileDisabled = new WeakMap();
const disabledStreamBaseline = new WeakMap();
const getCachedHash = (message, body) => {
  const cached = hashCache.get(message);
  return cached && cached.role === body.role && cached.name === body.name && cached.content === body.content ? cached.hash : null;
};
async function cachedBodyHash(message, body) {
  const hit = getCachedHash(message, body);
  if (hit) return hit;
  const hash = await bodyHash(body);
  hashCache.set(message, { role: body.role, name: body.name, content: body.content, hash });
  return hash;
}
const sameEntries = (a, b) => a.length === b.length && a.every((item, i) => item.id === b[i].id && item.hash === b[i].hash);
const usable = m => !m.is_system && !m.extra?.tool_invocations && typeof m.mes === 'string' && m.mes.trim() && m.mes !== '...';
const stale = () => new Error('聊天已变化，本次记忆操作已取消');
const variant = m => JSON.stringify([m.swipe_id ?? 0, m.gen_started ? String(new Date(m.gen_started).getTime()) : '']);
const isGroup = c => c.groupId !== undefined && c.groupId !== null && c.groupId !== '';
const sameBody = (a, b) => a && a.role === b.role && a.name === b.name && a.content === b.content;
const incomplete = (data, candidate, hash) => data.incomplete?.some(item => item.variant === candidate || (item.hash && item.hash === hash));
const acceptBody = (data, candidate, hash) => {
  delete data.interrupted;
  data.rejected = (data.rejected || []).filter(value => value !== hash);
  data.incomplete = (data.incomplete || []).filter(item => item.variant !== candidate && item.hash !== hash);
  data.completedHash = hash;
};

// Read only the first object (chat metadata header) from ST's JSON array response
// so long fiction chats do not download and JSON-parse megabytes on every turn.
async function readFirstJsonArrayElement(response, maxBytes = 16 * 1024 * 1024) {
  if (!response.body?.getReader) {
    const data = await response.json();
    return data?.[0];
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '', bytes = 0, start = -1, depth = 0, inString = false, escaped = false, openedArray = false, scanned = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) { text += decoder.decode(); }
      else {
        bytes += part.value.length;
        if (bytes > maxBytes) { await reader.cancel().catch(() => {}); return undefined; }
        text += decoder.decode(part.value, { stream: true });
      }
      for (; scanned < text.length; scanned++) {
        const ch = text[scanned];
        if (!openedArray) {
          if (/\s/.test(ch)) continue;
          if (ch !== '[') { await reader.cancel().catch(() => {}); return undefined; }
          openedArray = true;
          continue;
        }
        if (start < 0) {
          if (/\s/.test(ch)) continue;
          if (ch === ']' || ch !== '{') { await reader.cancel().catch(() => {}); return undefined; }
          start = scanned; depth = 1;
          continue;
        }
        if (inString) {
          if (escaped) { escaped = false; continue; }
          if (ch === '\\') { escaped = true; continue; }
          if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{') { depth++; continue; }
        if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = text.slice(start, scanned + 1);
            await reader.cancel().catch(() => {});
            return JSON.parse(slice);
          }
        }
      }
      if (part.done) break;
    }
  } finally {
    reader.releaseLock();
  }
  return undefined;
}

// saveMetadata() in ST can resolve without writing. Read the persisted header
// through ST's authenticated API before allowing generation to begin.
export async function verifyChatCheckpoint(c, expected, request = fetch) {
  const group = isGroup(c), character = c.characters?.[c.characterId];
  if (!group && !character?.avatar) return false;
  const response = await request(group ? '/api/chats/group/get' : '/api/chats/get', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000), headers: c.getRequestHeaders(),
    body: JSON.stringify(group ? { id: c.chatId } : { ch_name: character.name || c.name2 || '', file_name: c.chatId, avatar_url: character.avatar }),
  });
  if (!response.ok) return false;
  const first = await readFirstJsonArrayElement(response), saved = first?.chat_metadata?.[FIELD];
  return saved?.id === expected.id && saved?.binding === expected.binding && saved?.pending?.id === expected.pending.id && JSON.stringify(saved?.pending?.entries) === JSON.stringify(expected.pending.entries);
}

// This controller uses ST's existing generation and event pipeline. It never calls
// a writing model, edits a character/world book, or chooses a reply for the user.
export class ChatMemory {
  constructor({ context, request, setPrompt, report = () => {}, preview = () => {}, changed = () => {}, verifyCheckpoint = verifyChatCheckpoint }) {
    Object.assign(this, { context, request, setPrompt, report, preview, changed, verifyCheckpoint });
    this.version = 0; this.mutationSeq = 0; this.tail = Promise.resolve(); this.remote = null; this.generation = null; this.lastAccepted = null;
  }
  key() {
    const c = this.context();
    // ST 1.19 gives each chat a persistent integrity UUID, including group chats.
    // It survives avatar rename; a group speaker never participates in identity.
    const identity = c.chatMetadata?.integrity || (isGroup(c) ? '' : (c.characters?.[c.characterId]?.avatar ?? c.characterId ?? ''));
    return c.chatId ? JSON.stringify([isGroup(c) ? String(c.groupId) : '', String(identity), String(c.chatId)]) : '';
  }
  settings() {
    const metadata = this.context().chatMetadata, binding = this.key();
    let s = metadata[FIELD];
    if (!s || s.binding !== binding) {
      s = metadata[FIELD] = { enabled: s?.enabled ?? false, binding, id: crypto.randomUUID(), ...(s?.pending ? { pending: s.pending } : {}) };
      this.context().saveMetadataDebounced();
    }
    return s;
  }
  enabled() { return !!this.key() && !!this.context().chatMetadata && !!this.settings().enabled; }
  ticket() { return { key: this.key(), version: this.version, id: this.settings().id }; }
  valid(t) { const s = this.context().chatMetadata?.[FIELD]; return !!s?.enabled && t.key === this.key() && t.version === this.version && t.id === s.id && s.binding === t.key; }
  check(t) { if (!this.valid(t)) throw stale(); }
  enqueue(action) {
    const task = this.tail.then(action);
    this.tail = task.catch(() => {});
    return task;
  }
  clear() { this.setPrompt(''); }
  async toggle(enabled) {
    this.mutationSeq++;
    if (enabled && (!this.key() || !this.context().chatMetadata)) { this.changed(false); throw new Error('请先打开一个聊天'); }
    if (!this.key() || !this.context().chatMetadata) {
      this.version++; this.clear(); clearTimeout(this.timer); clearTimeout(this.finishTimer); clearTimeout(this.startWatchdog);
      this.generation = null; this.changed(false); return;
    }
    const c = this.context(), stream = c.streamingProcessor;
    if (!enabled && this.generation) {
      if (this.generation.stopped || stream?.isStopped || stream?.abortController?.signal.aborted) this.latchUnfinished();
      else {
        const live = c.chat?.[stream?.messageId ?? c.chat.length - 1];
        if (live && this.generation.baseline) disabledStreamBaseline.set(live, this.generation.baseline.get(live[FIELD]?.id) || null);
      }
    }
    this.settings().enabled = enabled; this.version++; this.clear(); clearTimeout(this.startWatchdog);
    if (!enabled && this.settings().pending) delete this.settings().pending;
    this.context().saveMetadataDebounced(); this.changed(enabled);
    if (enabled) await this.chatChanged();
    else { clearTimeout(this.timer); clearTimeout(this.finishTimer); this.generation = null; this.preview(null); this.report('当前聊天已关闭自动记忆'); }
  }
  async snapshot(t) {
    this.check(t);
    const c = this.context(), messages = [], seen = new Set(); let dirty = false;
    const stream = c.streamingProcessor;
    const activeStreamIndex = stream && !stream.isFinished && !stream.isStopped && !stream.abortController?.signal.aborted ? (stream.messageId ?? -1) : -1;
    for (let i = 0; i < c.chat.length; i++) {
      if (i === activeStreamIndex) continue;
      const source = c.chat[i];
      if (!usable(source)) continue;
      if (!uuid.test(source[FIELD]?.id) || seen.has(source[FIELD].id)) {
        const prior = source[FIELD] && typeof source[FIELD] === 'object' ? source[FIELD] : {};
        source[FIELD] = { ...prior, id: crypto.randomUUID() }; dirty = true;
      }
      const passiveStop = !source.is_user ? stoppedWhileDisabled.get(source) : null;
      if (passiveStop) {
        if (passiveStop.variant === variant(source) && passiveStop.content === String(source.mes ?? '')) {
          source[FIELD].interrupted = passiveStop.variant; dirty = true;
        }
        stoppedWhileDisabled.delete(source);
      }
      seen.add(source[FIELD].id);
    }
    // Capture immutable string references before awaits; avoids copying megabytes of text.
    const mutationSeq = this.mutationSeq;
    const fingerprint = this.captureFingerprint();
    for (let i = 0; i < c.chat.length; i++) {
      if (i === activeStreamIndex) continue;
      const source = c.chat[i];
      if (!usable(source)) continue;
      const body = bodyOf(source);
      if (body.content.length > 250000 || body.name.length > 200) throw new Error('单条消息超出记忆容量，请缩短消息后同步');
      messages.push({ id: source[FIELD].id, ...body, source, index: i });
    }
    if (messages.length > 10000) throw new Error('单个聊天最多同步 10000 条消息，请创建后续聊天');
    const result = [];
    for (const message of messages) {
      const hash = getCachedHash(message.source, message) ?? await cachedBodyHash(message.source, message);
      const stoppedStream = !message.source.is_user && stream && !stream.isFinished && message.index === (stream.messageId ?? -1) && (stream.isStopped || stream.abortController?.signal.aborted) && message.source[FIELD].completedHash !== hash && !sameBody(disabledStreamBaseline.get(message.source), message);
      if (!stoppedStream && message.source[FIELD].interrupted !== variant(message.source) && !message.source[FIELD].rejected?.includes(hash) && !incomplete(message.source[FIELD], variant(message.source), hash)) {
        const { source: _source, index: _index, ...body } = message; result.push({ ...body, hash });
      }
    }
    this.check(t);
    if (!this.sameFingerprint(fingerprint)) throw stale();
    if (dirty) {
      await c.saveChat();
      this.check(t);
      if (!this.sameFingerprint(fingerprint)) throw stale();
    }
    return { messages: result, entries: result.map(({ id, hash }) => ({ id, hash })), fingerprint, mutationSeq };
  }
  captureFingerprint() {
    return this.context().chat.map(m => {
      const data = m[FIELD];
      return {
        id: data?.id || '',
        is_user: !!m.is_user, is_system: !!m.is_system, tool: !!m.extra?.tool_invocations,
        name: m.name, mes: m.mes, variant: variant(m),
        interrupted: data?.interrupted,
        rejected: data?.rejected ? JSON.stringify(data.rejected) : '',
        incomplete: data?.incomplete ? JSON.stringify(data.incomplete) : '',
      };
    });
  }
  sameFingerprint(snapshot) {
    const chat = this.context().chat;
    if (chat.length !== snapshot.length) return false;
    for (let i = 0; i < chat.length; i++) {
      const m = chat[i], prev = snapshot[i], data = m[FIELD];
      if (
        (data?.id || '') !== prev.id ||
        !!m.is_user !== prev.is_user || !!m.is_system !== prev.is_system || !!m.extra?.tool_invocations !== prev.tool ||
        m.name !== prev.name || m.mes !== prev.mes || variant(m) !== prev.variant ||
        data?.interrupted !== prev.interrupted ||
        (data?.rejected ? JSON.stringify(data.rejected) : '') !== prev.rejected ||
        (data?.incomplete ? JSON.stringify(data.incomplete) : '') !== prev.incomplete
      ) return false;
    }
    return true;
  }
  async connect(t) {
    if (this.remote?.id === t.id) return;
    const opened = await this.request('/chats', { id: t.id, binding: await draftHash(t.key) }); this.check(t);
    const state = Number.isInteger(opened?.epoch) && Array.isArray(opened?.entries) ? opened : await this.request(`/chats/${t.id}`);
    this.check(t);
    this.remote = { id: t.id, epoch: state.epoch, entries: state.entries };
  }
  async synchronize(t) {
    this.check(t);
    const snap = await this.snapshot(t);
    await this.connect(t); this.check(t);
    if (!this.sameFingerprint(snap.fingerprint)) throw stale();
    if (sameEntries(this.remote.entries, snap.entries)) {
      this.settings().syncedEpoch = this.remote.epoch;
      delete this.settings().pendingSyncEpoch;
      this.context().saveMetadataDebounced();
      this.report(`已同步 ${snap.entries.length} 条当前消息`);
      return { ...snap, epoch: this.remote.epoch };
    }
    const knownEpoch = Math.max(this.settings().syncedEpoch ?? 0, this.settings().pendingSyncEpoch ?? 0);
    if (this.remote.epoch > knownEpoch) throw new Error('聊天记忆版本已变更，请重新载入聊天后同步');
    const known = new Map(this.remote.entries.map(e => [e.id, e.hash]));
    const missing = snap.messages.filter(m => known.get(m.id) !== m.hash);
    const chunks = [];
    let chunk = [], size = 0;
    for (const message of missing) {
      const bytes = new TextEncoder().encode(JSON.stringify(message)).length;
      if (chunk.length && (chunk.length >= 20 || size + bytes > 1000000)) { chunks.push(chunk); chunk = []; size = 0; }
      chunk.push(message); size += bytes;
    }
    if (chunk.length) chunks.push(chunk);
    if (chunks.length) {
      let cursor = 0;
      const concurrency = Math.min(3, chunks.length);
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (true) {
          const current = cursor++;
          if (current >= chunks.length) break;
          this.check(t); if (this.mutationSeq !== snap.mutationSeq) throw stale();
          await this.request(`/chats/${t.id}/stage`, { messages: chunks[current] });
          this.check(t);
        }
      }));
    }
    this.check(t);
    if (!this.sameFingerprint(snap.fingerprint)) throw stale();
    this.settings().pendingSyncEpoch = this.remote.epoch + 1;
    this.context().saveMetadataDebounced();
    let result;
    try {
      result = await this.request(`/chats/${t.id}/sync`, { expectedEpoch: this.remote.epoch, entries: snap.entries });
    } catch (error) {
      if (error?.code && this.valid(t)) {
        delete this.settings().pendingSyncEpoch;
        this.context().saveMetadataDebounced();
      }
      throw error;
    }
    this.check(t);
    this.remote = { id: t.id, epoch: result.epoch, entries: snap.entries };
    this.settings().syncedEpoch = result.epoch;
    delete this.settings().pendingSyncEpoch;
    this.context().saveMetadataDebounced();
    if (!this.sameFingerprint(snap.fingerprint)) throw stale();
    this.report(`已保存 ${snap.entries.length} 条当前消息，记忆索引在后台更新`);
    return { ...snap, epoch: result.epoch };
  }
  schedule() {
    this.mutationSeq++;
    clearTimeout(this.timer);
    if (this.generation) this.generation.prompt = '';
    if (!this.enabled()) return;
    this.clear();
    if (this.generation) return;
    const t = this.ticket();
    this.timer = setTimeout(() => this.enqueue(() => this.synchronize(t)).catch(e => { if (this.valid(t)) this.report(e.message, true); }), 350);
  }
  async rejectUnfinished(pending, accepted = new Map()) {
    const t = this.ticket(), before = new Map(pending.entries.map(e => [e.id, e.hash]));
    const c = this.context();
    for (const message of c.chat) {
      if (!usable(message) || message.is_user) continue;
      message[FIELD] ||= { id: crypto.randomUUID() };
      const data = message[FIELD], hash = await cachedBodyHash(message, bodyOf(message)); this.check(t);
      if (before.get(data.id) === hash || accepted.get(data.id) === hash || data.completedHash === hash) continue;
      data.interrupted = variant(message);
      data.rejected = [...new Set([...(data.rejected || []), hash])];
    }
    this.check(t); delete this.settings().pending;
    await c.saveChat(); this.check(t);
  }
  async chatChanged() {
    this.version++; this.mutationSeq++; this.clear(); this.preview(null); clearTimeout(this.timer); clearTimeout(this.finishTimer); clearTimeout(this.startWatchdog);
    this.remote = null; this.generation = null; this.lastAccepted = null;
    this.changed(this.enabled());
    if (!this.enabled()) { this.report('启用后，发送与生成仍使用 ST 当前角色卡、世界书和模型'); return; }
    const t = this.ticket();
    try {
      await this.enqueue(async () => {
        this.check(t);
        if (this.settings().pending) await this.rejectUnfinished(this.settings().pending);
        await this.synchronize(t);
      });
    } catch (e) { if (this.valid(t)) this.report(e.message, true); }
  }
  start(type, _options, dryRun) {
    if (dryRun || !this.enabled()) return;
    if (!supported(type)) {
      if (this.generation && this.generation.key === this.key()) {
        this.generation.nested = (this.generation.nested || 0) + 1;
        this.clear();
      }
      return;
    }
    this.clear(); clearTimeout(this.timer); clearTimeout(this.finishTimer); clearTimeout(this.startWatchdog);
    // Preserve received results through automatic continuation/tool recursion.
    const g = this.generation = { id: crypto.randomUUID(), key: this.key(), stopped: false, intercepted: false, nested: 0, prompt: '', promptFingerprint: null, accepted: this.generation?.accepted || new Map() };
    // Release stale generation lock if an earlier extension's interceptor aborts before ours runs.
    this.startWatchdog = setTimeout(() => {
      if (this.generation === g && !g.intercepted && !this.context().streamingProcessor) this.generation = null;
    }, 15000);
    this.startWatchdog.unref?.();
  }
  received(index) {
    this.mutationSeq++;
    const g = this.generation, c = this.context(), message = c.chat[index];
    if (!this.enabled() || !message || !usable(message) || message.is_user || (g && g.key !== this.key())) return;
    const stream = c.streamingProcessor?.messageId === index ? c.streamingProcessor : null;
    if (!g && !stream) { this.schedule(); return; }
    const complete = !g?.stopped && (!stream || (stream.isFinished && !stream.isStopped && !stream.abortController?.signal.aborted));
    message[FIELD] ||= { id: crypto.randomUUID() };
    const data = message[FIELD], body = bodyOf(message), t = this.ticket(), candidate = variant(message);
    const baseline = this.settings().pending?.entries.find(e => e.id === data.id)?.hash;
    return this.enqueue(async () => {
      const hash = await cachedBodyHash(message, body); if (!this.valid(t)) return;
      let changed = false;
      if (complete) { g?.accepted.set(data.id, hash); acceptBody(data, candidate, hash); changed = true; }
      else if (hash !== baseline && hash !== data.completedHash) {
        data.interrupted = candidate; data.rejected = [...new Set([...(data.rejected || []), hash])];
        data.incomplete ||= [];
        if (!data.incomplete.some(item => item.variant === candidate)) data.incomplete.push({ variant: candidate, hash });
        changed = true;
      }
      if (changed) {
        try { await c.saveChat(); } catch (e) { if (this.valid(t)) this.report(e.message, true); return; }
        if (!this.valid(t)) return;
      }
      if (!g) this.schedule();
    });
  }
  edited(index) {
    const m = this.context().chat?.[index];
    if (m) stoppedWhileDisabled.delete(m);
    return this.acceptSelection(index, true);
  }
  selected(index) { return this.acceptSelection(index, false); }
  acceptSelection(index, edit) {
    this.mutationSeq++;
    if (!this.enabled()) return;
    const c = this.context(), message = c.chat[index];
    if (!message || !usable(message)) { this.schedule(); return; }
    message[FIELD] ||= { id: crypto.randomUUID() };
    const t = this.ticket(), body = bodyOf(message), candidate = variant(message), data = message[FIELD];
    const interrupted = data.interrupted, rejected = [...(data.rejected || [])];
    return this.enqueue(async () => {
      const hash = await cachedBodyHash(message, body);
      if (!this.valid(t) || message.mes !== body.content || variant(message) !== candidate) return;
      // A selected stopped swipe remains rejected unless the author explicitly edits it.
      if (edit || (interrupted !== candidate && !rejected.includes(hash) && !incomplete(data, candidate, hash))) {
        const needsSave = data.interrupted !== undefined || data.rejected?.includes(hash) || data.incomplete?.some(item => item.variant === candidate || item.hash === hash) || data.completedHash !== hash;
        acceptBody(data, candidate, hash); this.generation?.accepted.set(data.id, hash);
        if (needsSave) {
          try { await c.saveChat(); } catch (e) { if (this.valid(t)) this.report(e.message, true); return; }
          if (!this.valid(t)) return;
        }
      }
      this.schedule();
    });
  }
  latchUnfinished() {
    this.mutationSeq++;
    const g = this.generation, c = this.context();
    if (!g?.baseline || g.key !== this.key() || !this.enabled()) return;
    const index = c.streamingProcessor?.messageId ?? c.chat.length - 1, message = c.chat[index];
    if (!message || !usable(message) || message.is_user) return;
    message[FIELD] ||= { id: crypto.randomUUID() };
    const data = message[FIELD], body = bodyOf(message), before = g.baseline.get(data.id), candidate = variant(message), t = this.ticket();
    if (sameBody(before, body)) return;
    // Capture the actual stopped variant synchronously, before another swipe or
    // generation can replace the visible text. A null hash still blocks that
    // variant if ST saves it before the asynchronous digest finishes.
    data.incomplete ||= [];
    if (data.incomplete.some(item => item.variant === candidate)) return;
    const marker = { variant: candidate, hash: null }; data.incomplete.push(marker);
    const sameVault = () => t.key === this.key() && this.context().chatMetadata?.[FIELD]?.id === t.id;
    this.enqueue(async () => {
      const hash = await cachedBodyHash(message, body); if (!sameVault()) return;
      if (before?.hash === hash || g.accepted.get(data.id) === hash || data.completedHash === hash) {
        data.incomplete = data.incomplete.filter(item => item !== marker);
      } else {
        marker.hash = hash;
        data.rejected = [...new Set([...(data.rejected || []), hash])];
      }
      await c.saveChat();
    }).catch(e => { if (sameVault()) this.report(e.message, true); });
  }
  stopped() {
    clearTimeout(this.startWatchdog);
    if (!this.enabled()) {
      const c = this.context(), index = c.streamingProcessor?.messageId ?? c.chat.length - 1, message = c.chat?.[index];
      if (message && !message.is_user && usable(message) && !sameBody(disabledStreamBaseline.get(message), bodyOf(message))) {
        stoppedWhileDisabled.set(message, { variant: variant(message), content: String(message.mes ?? '') });
      }
      return;
    }
    if (this.generation) { this.generation.stopped = true; this.generation.nested = 0; this.generation.prompt = ''; }
    this.latchUnfinished();
    this.ended();
  }
  ended() {
    if (this.generation?.nested > 0) {
      this.generation.nested--;
      if (
        this.generation.nested === 0 && !this.generation.stopped && this.generation.intercepted &&
        this.generation.prompt && this.generation.promptFingerprint &&
        this.sameFingerprint(this.generation.promptFingerprint) &&
        this.generation.key === this.key() && this.enabled()
      ) {
        this.setPrompt(this.generation.prompt);
      }
      return;
    }
    clearTimeout(this.startWatchdog);
    if (!this.generation) return;
    const stream = this.context().streamingProcessor;
    if (stream?.isStopped || stream?.abortController?.signal.aborted) this.latchUnfinished();
    if (stream?.isFinished && !stream.isStopped && !stream.abortController?.signal.aborted) this.received(stream.messageId);
    clearTimeout(this.finishTimer);
    const g = this.generation, t = this.ticket();
    this.lastAccepted = g.accepted;
    // ST may emit ENDED just before MESSAGE_RECEIVED during stream finalization.
    this.finishTimer = setTimeout(() => this.enqueue(async () => {
      if (!this.valid(t) || this.generation !== g) return;
      if (this.settings().pending) await this.rejectUnfinished(this.settings().pending, g.accepted);
      this.lastAccepted = null;
      if (this.generation !== g) return;
      this.generation = null;
      await this.synchronize(t);
    }).catch(e => { if (this.valid(t)) { if (this.generation === g) this.generation = null; if (!this.generation || this.generation === g) this.report(e.message, true); } }), 150);
  }
  async intercept(_chat, contextSize, abort, type) {
    if (!supported(type)) {
      if (!this.generation?.intercepted || this.generation.nested > 0 || this.generation.key !== this.key()) this.clear();
      return;
    }
    this.clear(); if (!this.enabled()) return;
    clearTimeout(this.timer); clearTimeout(this.startWatchdog);
    const t = this.ticket();
    const gen = this.generation?.key === t.key ? this.generation : null;
    let pendingId = null;
    const checkGen = () => { this.check(t); if (gen && this.generation !== gen) throw stale(); };
    if (gen) { gen.intercepted = true; gen.prompt = ''; gen.promptFingerprint = null; }
    try {
      const snapshot = await this.enqueue(async () => {
        checkGen();
        if (this.settings().pending) {
          await this.rejectUnfinished(this.settings().pending, gen?.accepted || this.lastAccepted || new Map());
          this.lastAccepted = null;
          checkGen();
        }
        return this.synchronize(t);
      });
      checkGen();
      if (gen) gen.baseline = new Map(snapshot.messages.map(message => [message.id, message]));
      // A durable assistant baseline prevents recovery from treating a crashed partial reply as completed.
      const settings = this.settings();
      const assistantEntries = snapshot.messages.filter(m => m.role === 'assistant').map(({ id, hash }) => ({ id, hash }));
      pendingId = crypto.randomUUID();
      settings.pending = { id: pendingId, entries: assistantEntries };
      const checkpoint = structuredClone({ id: settings.id, binding: settings.binding, pending: settings.pending });
      const c = this.context();
      await c.saveMetadata(); checkGen();
      if (!await this.verifyCheckpoint(c, checkpoint)) throw new Error('ST 尚未确认保存聊天，已暂停生成；请等待聊天保存完成后重试');
      checkGen();
      const last = snapshot.messages.at(-1);
      const exclude = ['swipe', 'continue'].includes(type) && last?.role === 'assistant' ? [last.id] : [];
      const queryMessages = type === 'swipe' && exclude.length ? snapshot.messages.filter(m => !exclude.includes(m.id)) : snapshot.messages;
      const query = buildRecallQuery(queryMessages);
      const result = await this.request(`/chats/${t.id}/context`, { expectedEpoch: snapshot.epoch, query, exclude });
      checkGen(); if (!this.sameFingerprint(snapshot.fingerprint)) throw stale();
      // Memory is auxiliary: leave most of the context to cards, books and ST's chat.
      const budget = Math.max(0, Math.min(3000, Math.floor(contextSize * 0.2)));
      if (!Number.isFinite(budget)) throw new Error('无法读取 ST 上下文预算');
      let text = result.contextText, trimmed = false;
      if (text) {
        const countTokens = async value => {
          const tokens = await this.context().getTokenCountAsync(value);
          if (!Number.isFinite(tokens)) throw new Error('无法计算记忆的上下文占用');
          return tokens;
        };
        if (await countTokens(text) > budget) {
          trimmed = true;
          const lines = text.split('\n');
          const minLines = lines[0] === '【聊天历史辅助记忆】' ? 3 : 1;
          let low = 0, high = lines.length - 1;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (await countTokens(lines.slice(0, mid).join('\n')) <= budget) low = mid;
            else high = mid - 1;
          }
          text = low >= minLines ? lines.slice(0, low).join('\n') : '';
        }
      }
      checkGen(); if (!this.sameFingerprint(snapshot.fingerprint)) throw stale();
      if (trimmed) result.warnings.push('部分历史记忆因上下文预算未注入');
      if (gen) { gen.prompt = text; gen.promptFingerprint = snapshot.fingerprint; }
      if (!gen || gen.nested === 0) this.setPrompt(text);
      this.preview({ ...result, contextText: text });
      this.report(result.warnings.join('\n') || `已召回 ${result.sources.length} 条历史记忆，交由 ST 生成`);
    } catch (e) {
      abort(true);
      if (this.valid(t)) {
        if (!gen || this.generation === gen) {
          this.clear();
          if (this.generation === gen) this.generation = null;
        }
        if (pendingId && this.settings().pending?.id === pendingId) {
          delete this.settings().pending;
          this.context().saveMetadataDebounced();
        }
        if (!gen || this.generation === gen || !this.generation) this.report(e.message, true);
      }
    }
  }
  async refresh(retry = false) {
    if (!this.enabled()) throw new Error('请先启用当前聊天自动记忆');
    if (this.generation) throw new Error('请等待本次生成完成');
    const t = this.ticket();
    return this.enqueue(async () => {
      const snap = await this.synchronize(t);
      if (retry) { await this.request(`/chats/${t.id}/retry`, {}); this.check(t); }
      const state = await this.request(`/chats/${t.id}`); this.check(t);
      if (state.epoch !== this.remote.epoch && !sameEntries(state.entries, snap.entries)) throw new Error('聊天记忆版本已变更，请重新载入聊天后同步');
      this.remote = { id: t.id, epoch: state.epoch, entries: state.entries };
      this.settings().syncedEpoch = state.epoch; this.context().saveMetadataDebounced();
      const labels = { queued: '排队', processing: '处理中', retry: '重试中', paused: '已暂停', failed: '失败', synced: '完成' };
      this.report(`${state.entries.length} 条当前消息；历史索引任务：${state.jobs.map(j => `${labels[j.status] || j.status} ${j.count}`).join('，') || '暂无'}。中止回复可编辑后入库。`);
    });
  }
  installEvents() {
    const c = this.context(), on = (name, fn) => { if (c.eventTypes[name]) c.eventSource.on(c.eventTypes[name], fn); };
    on('CHAT_CHANGED', () => this.chatChanged());
    on('GENERATION_AFTER_COMMANDS', (...args) => this.start(...args));
    on('MESSAGE_RECEIVED', index => this.received(index));
    on('MESSAGE_EDITED', index => this.edited(index));
    on('MESSAGE_SWIPED', index => this.selected(index));
    on('GENERATION_STOPPED', () => this.stopped());
    on('GENERATION_ENDED', () => this.ended());
    for (const name of ['MESSAGE_UPDATED', 'MESSAGE_DELETED', 'MESSAGE_SENT']) on(name, () => this.schedule());
  }
}
