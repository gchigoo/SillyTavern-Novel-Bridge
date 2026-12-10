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

export function compactRecallQuery(value) {
  // Bound tokenizer work too: very long unbroken runs (e.g. CJK without spaces)
  // can make pure-JS BPE quadratic. Keep 800-char pre-clip for dense non-ASCII
  // or unbroken runs (which always exceed 480 tokens anyway), while allowing
  // space-delimited English queries up to 3600 chars to avoid premature clipping.
  const trimmed = String(value || '').trim();
  const rawPoints = Array.from(trimmed);
  const nonAscii = rawPoints.reduce((n, ch) => n + (ch.codePointAt(0) > 127 ? 1 : 0), 0);
  const rawLimit = nonAscii > 480 || /[^\s]{120}/.test(trimmed) ? 800 : 3600;
  const separator = '\n…\n';
  let headPoints, tailPoints;
  if (rawPoints.length > rawLimit) {
    const half = rawLimit / 2;
    headPoints = rawPoints.slice(0, half);
    tailPoints = rawPoints.slice(-half);
  } else {
    if (recallTokenCount(trimmed) <= RECALL_QUERY_TOKENS) return trimmed;
    headPoints = rawPoints;
    tailPoints = rawPoints;
  }
  const combined = headPoints === tailPoints ? trimmed : headPoints.join('') + separator + tailPoints.join('');
  if (headPoints !== tailPoints && recallTokenCount(combined) <= RECALL_QUERY_TOKENS) return combined;
  let head = fit(headPoints, 280);
  let tail = fit(tailPoints, RECALL_QUERY_TOKENS - recallTokenCount(head + separator) - 8, true);
  // Token merges at concatenation boundaries are not additive. Check the final
  // string; trim Unicode code points rather than splitting encoded token bytes.
  while (recallTokenCount(head + separator + tail) > RECALL_QUERY_TOKENS) {
    if (tail) tail = Array.from(tail).slice(1).join('');
    else head = Array.from(head).slice(0, -1).join('');
  }
  return head + separator + tail;
}
