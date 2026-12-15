export function selectionKey(selection) { return JSON.stringify([selection.chatId, selection.novelId, selection.chapterNumber]); }
export class RaceGuard {
  constructor(readSelection) { this.readSelection = readSelection; this.epoch = 0; this.channels = new Map(); }
  invalidate() { this.epoch++; }
  begin(channel = 'default') {
    const sequence = (this.channels.get(channel) || 0) + 1; this.channels.set(channel, sequence);
    return { key: selectionKey(this.readSelection()), epoch: this.epoch, channel, sequence };
  }
  valid(ticket) { return ticket.epoch === this.epoch && ticket.key === selectionKey(this.readSelection()) && this.channels.get(ticket.channel) === ticket.sequence; }
}
export function canReplaceDraft({ ticketValid, originalDraft, currentDraft }) { return ticketValid && !originalDraft.trim() && originalDraft === currentDraft; }
export function reconcileCanon(saved, novel) {
  if (!saved || saved.canon === novel.canon) return { canon: novel.canon, expectedRevision: novel.canonRevision, keepDraft: false, conflict: false };
  return { ...saved, keepDraft: true, conflict: saved.expectedRevision !== novel.canonRevision };
}
export function stablePayload(value) {
  if (Array.isArray(value)) return '[' + value.map(stablePayload).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stablePayload(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export class FinalizationIdentity {
  constructor(randomId = () => crypto.randomUUID()) { this.randomId = randomId; this.key = null; this.id = null; }
  forPayload(payload) { const key = stablePayload(payload); if (key !== this.key) { this.key = key; this.id = this.randomId(); } return this.id; }
}
export function parseStateDelta(text) {
  let value;
  try { value = JSON.parse(text || '[]'); }
  catch { throw new Error('状态变更须为 entity、field、value、evidence 对象的 JSON 数组'); }
  if (!Array.isArray(value) || value.length > 200 || value.some(item => !item || typeof item.entity !== 'string' || !item.entity || item.entity.length > 100 || typeof item.field !== 'string' || !item.field || item.field.length > 100 || !(item.value === null || typeof item.value === 'string' && item.value.length <= 2000) || typeof item.evidence !== 'string' || item.evidence.length > 2000 || Object.keys(item).some(k => !['entity', 'field', 'value', 'evidence'].includes(k)))) throw new Error('状态变更须为 entity、field、value、evidence 对象的 JSON 数组');
  return value;
}
export async function draftHash(content) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)))].map(n => n.toString(16).padStart(2, '0')).join('');
}

export function stripReasoningBlocks(text) {
  const s = String(text || '');
  const tagRe = /<(\/?)(suot|think|thinking)\b([^>]*)>/gi;
  const stack = [];
  let out = '', last = 0, match;
  while ((match = tagRe.exec(s))) {
    const close = match[1] === '/', name = match[2].toLowerCase(), attrs = match[3];
    if (close) {
      if (/\S/.test(attrs)) continue;
      const idx = stack.lastIndexOf(name);
      if (idx === -1) continue;
      stack.length = idx;
      if (!stack.length) last = tagRe.lastIndex;
    } else {
      if ((attrs && !/^\s/.test(attrs)) || attrs.trimEnd().endsWith('/')) continue;
      if (!stack.length) out += s.slice(last, match.index);
      stack.push(name);
    }
  }
  if (!stack.length) out += s.slice(last);
  return out.trim();
}

function estimateQueryTokens(points) {
  let tokens = 0;
  for (const ch of points) tokens += ch.codePointAt(0) > 127 ? 1.55 : 0.28;
  return Math.ceil(tokens);
}

function clipByTokenBudget(text, budget, headRatio = 0.58) {
  const points = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  if (!points.length || estimateQueryTokens(points) <= budget) return points.join('');
  const take = (fromEnd, target) => {
    let used = 0, count = 0;
    while (count < points.length) {
      const ch = points[fromEnd ? points.length - 1 - count : count];
      const cost = ch.codePointAt(0) > 127 ? 1.55 : 0.28;
      if (used + cost > target) break;
      used += cost; count++;
    }
    return fromEnd ? points.slice(points.length - count).join('') : points.slice(0, count).join('');
  };
  const headBudget = Math.max(16, Math.floor((budget - 4) * headRatio));
  const tailBudget = Math.max(16, budget - 4 - headBudget);
  const head = take(false, headBudget);
  const tail = take(true, tailBudget);
  return Array.from(head).length + Array.from(tail).length >= points.length ? points.join('') : `${head} … ${tail}`;
}

// A recall query is a search cue, not a second copy of the chapter. Keep the
// author's latest request first, then the latest scene; fit both cues' head and
// tail within Hindsight's 480-token cl100k budget without altering stored text.
export function buildRecallQuery(messages) {
  let userText = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      const cleaned = stripReasoningBlocks(messages[i].content).replace(/\s+/g, ' ').trim();
      if (cleaned) { userText = cleaned; break; }
    }
  }
  let scene = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      const cleaned = stripReasoningBlocks(messages[i].content);
      if (cleaned) { scene = cleaned; break; }
    }
  }
  const totalBudget = 430;
  let userBudget = totalBudget, sceneBudget = totalBudget;
  if (userText && scene) {
    const userTokens = estimateQueryTokens(Array.from(userText));
    const sceneTokens = estimateQueryTokens(Array.from(scene.replace(/\s+/g, ' ').trim()));
    if (userTokens <= 240) {
      userBudget = userTokens;
      sceneBudget = Math.max(150, totalBudget - userTokens);
    } else if (sceneTokens <= 190) {
      sceneBudget = sceneTokens;
      userBudget = Math.max(240, totalBudget - sceneTokens);
    } else {
      userBudget = 240;
      sceneBudget = 190;
    }
  }
  return [userText && `当前续写要求：${clipByTokenBudget(userText, userBudget, 0.58)}`,
    scene && `最近正文线索：${clipByTokenBudget(scene, sceneBudget, 0.32)}`].filter(Boolean).join('\n') || '当前聊天的人物、地点、事件与未解决的伏笔';
}
