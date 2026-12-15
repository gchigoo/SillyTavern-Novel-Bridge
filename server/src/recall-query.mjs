import { Tiktoken } from 'js-tiktoken/lite';
import cl100k from 'js-tiktoken/ranks/cl100k_base';

// Hindsight's REST endpoint counts cl100k_base tokens, independently of ST's
// writing-model tokenizer. Leave headroom below its default 500-token limit.
export const RECALL_QUERY_TOKENS = 480;
const encoding = new Tiktoken(cl100k);
export const recallTokenCount = text => encoding.encode(String(text), [], []).length;

function fit(points, budget, tail = false) {
  let low = 0, high = points.length;
  const part = n => (tail ? points.slice(points.length - n) : points.slice(0, n)).join('');
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (recallTokenCount(part(middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return part(low);
}

function compactSegment(value, tokenBudget, headBudget) {
  // Bound tokenizer work too: very long unbroken runs (e.g. CJK without spaces)
  // can make pure-JS BPE quadratic. Keep 800-char pre-clip for dense non-ASCII
  // or unbroken runs (which always exceed 480 tokens anyway), while allowing
  // space-delimited English queries up to 3600 chars to avoid premature clipping.
  const trimmed = String(value || '').trim();
  const rawPoints = Array.from(trimmed);
  const nonAscii = rawPoints.reduce((n, ch) => n + (ch.codePointAt(0) > 127 ? 1 : 0), 0);
  const denseLimit = tokenBudget === RECALL_QUERY_TOKENS ? 800 : Math.max(200, Math.ceil(tokenBudget * (800 / RECALL_QUERY_TOKENS)));
  const asciiLimit = tokenBudget === RECALL_QUERY_TOKENS ? 3600 : Math.max(600, Math.ceil(tokenBudget * (3600 / RECALL_QUERY_TOKENS)));
  const rawLimit = nonAscii > tokenBudget || /[^\s]{120}/.test(trimmed) ? denseLimit : asciiLimit;
  const separator = '\n…\n';
  let headPoints, tailPoints;
  if (rawPoints.length > rawLimit) {
    const half = Math.floor(rawLimit / 2);
    headPoints = rawPoints.slice(0, half);
    tailPoints = rawPoints.slice(-half);
  } else {
    if (recallTokenCount(trimmed) <= tokenBudget) return trimmed;
    headPoints = rawPoints;
    tailPoints = rawPoints;
  }
  const combined = headPoints === tailPoints ? trimmed : headPoints.join('') + separator + tailPoints.join('');
  if (headPoints !== tailPoints && recallTokenCount(combined) <= tokenBudget) return combined;
  let head = fit(headPoints, headBudget);
  let tail = fit(tailPoints, Math.max(0, tokenBudget - recallTokenCount(head + separator) - 8), true);
  // Token merges at concatenation boundaries are not additive. Check the final
  // string; trim Unicode code points rather than splitting encoded token bytes.
  while (recallTokenCount(head + separator + tail) > tokenBudget) {
    if (tail) tail = Array.from(tail).slice(1).join('');
    else if (head) head = Array.from(head).slice(0, -1).join('');
    else break;
  }
  return head + separator + tail;
}

export function compactRecallQuery(value) {
  const trimmed = String(value || '').trim();
  const sceneMarker = '\n最近正文线索：';
  const markerIndex = trimmed.indexOf(sceneMarker);
  if (markerIndex > 0) {
    if (trimmed.length <= 3600 && !/[^\s]{480}/.test(trimmed) && recallTokenCount(trimmed) <= RECALL_QUERY_TOKENS) return trimmed;
    const first = trimmed.slice(0, markerIndex).trim();
    const second = trimmed.slice(markerIndex + 1).trim();
    const firstCompacted = compactSegment(first, 265, 155);
    const remaining = Math.max(80, RECALL_QUERY_TOKENS - recallTokenCount(`${firstCompacted}\n`) - 4);
    let secondCompacted = compactSegment(second, remaining, Math.floor(remaining * 0.35));
    while (recallTokenCount(`${firstCompacted}\n${secondCompacted}`) > RECALL_QUERY_TOKENS) {
      const points = Array.from(secondCompacted);
      if (points.length > 12) secondCompacted = points.slice(0, -1).join('');
      else return compactSegment(first, RECALL_QUERY_TOKENS, 280);
    }
    return `${firstCompacted}\n${secondCompacted}`;
  }
  return compactSegment(trimmed, RECALL_QUERY_TOKENS, 280);
}
