import { mkdir, readFile, writeFile, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { exportParts, markdown } from './domain.mjs';
import { ProviderError } from './hindsight.mjs';

export async function writeImmutableFile(filename, content) {
  await mkdir(path.dirname(filename), { recursive: true });
  try { if (await readFile(filename, 'utf8') !== content) throw new ProviderError('export_mismatch'); return; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    try { await link(temporary, filename); }
    catch (error) { if (error.code !== 'EEXIST') throw error; if (await readFile(filename, 'utf8') !== content) throw new ProviderError('export_mismatch'); }
  } finally { await unlink(temporary).catch(() => {}); }
}
export async function exportRevision(root, job) {
  const filename = path.resolve(root, ...exportParts(job.novel_id, job.chapter_no, job.revision));
  const content = markdown({ number: job.chapter_no, revision: job.revision, title: job.title, content: job.content });
  await writeImmutableFile(filename, content);
}
export function serializeClient(client) {
  let chain = Promise.resolve();
  return {
    query(...args) {
      const next = chain.then(() => client.query(...args));
      chain = next.catch(() => {});
      return next;
    },
  };
}
export async function runConcurrent(items, concurrency, fn, shouldStop = () => false) {
  if (!items.length) return;
  let index = 0, failed = false;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = await Promise.allSettled(Array.from({ length: limit }, async () => {
    while (!shouldStop() && !failed) {
      const current = index++;
      if (current >= items.length) break;
      try { await fn(items[current]); }
      catch (error) { failed = true; throw error; }
    }
  }));
  const rejected = results.find(r => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}
export class Worker {
  constructor(store, hindsight, { exportRoot, pollMs = 5000, maxAttempts = 8, retryBaseMs = 1000, processingTimeoutMs = 1800000, maxInFlight = 20, batchSize = 20, concurrency = 4 } = {}) {
    Object.assign(this, { store, hindsight, exportRoot, pollMs, maxAttempts, retryBaseMs, processingTimeoutMs, maxInFlight, batchSize, concurrency }); this.running = false; this.stopping = false;
  }
  async tick() {
    if (this.running) return false;
    this.running = true;
    let c, locked = false, releaseError;
    try {
      c = await this.store.pool.connect();
      locked = (await c.query('SELECT pg_try_advisory_lock(784210611) AS locked')).rows[0].locked;
      if (!locked) return false;
      const inFlightSql = "SELECT count(*)::int AS n FROM nb_jobs WHERE status='processing' OR (status='retry' AND (submitted_at IS NOT NULL OR exported))";
      const inFlight = (await c.query(inFlightSql)).rows[0].n;
      const readyFilter = `j.status = ANY($1::text[]) AND j.retry_at<=now()
        AND NOT EXISTS(SELECT 1 FROM nb_jobs old WHERE old.novel_id=j.novel_id AND old.chapter_no=j.chapter_no AND old.revision<j.revision AND NOT (old.status='synced' OR (old.status='failed' AND old.terminal)))`;
      const selectCols = `SELECT j.*,
          CASE WHEN NOT j.exported OR j.submitted_at IS NULL THEN r.title END AS title,
          CASE WHEN NOT j.exported OR j.submitted_at IS NULL THEN r.content END AS content,
          CASE WHEN j.submitted_at IS NULL THEN r.summary END AS summary,
          CASE WHEN j.submitted_at IS NULL THEN r.story_time END AS story_time
        FROM nb_jobs j JOIN nb_revisions r USING(novel_id,chapter_no,revision)`;
      const pollRows = (await c.query(`${selectCols} WHERE ${readyFilter} AND (j.submitted_at IS NOT NULL OR j.exported) ORDER BY j.retry_at,j.created_at,j.id LIMIT $2`, [['processing', 'retry'], this.batchSize])).rows;
      const slots = Math.min(this.batchSize - pollRows.length, Math.max(0, this.maxInFlight - inFlight));
      const submitRows = slots > 0 ? (await c.query(`${selectCols} WHERE ${readyFilter} AND j.submitted_at IS NULL AND (j.status='queued' OR NOT j.exported) ORDER BY (j.status='queued'),j.retry_at,j.created_at,j.id LIMIT $2`, [['retry', 'queued'], slots])).rows : [];
      const rows = pollRows.concat(submitRows);
      // Every selected job belongs to a distinct (novel_id, chapter_no) due to NOT EXISTS.
      const db = serializeClient(c);
      await runConcurrent(rows, this.concurrency, job => this.process(db, job), () => this.stopping);
      if (this.stopping || !rows.length) return false;
      const nextInFlight = (await c.query(inFlightSql)).rows[0].n;
      if (nextInFlight < this.maxInFlight) {
        return (await c.query(`SELECT EXISTS(SELECT 1 FROM nb_jobs j WHERE ${readyFilter}) AS more`, [['queued', 'processing', 'retry']])).rows[0].more;
      }
      return (await c.query(`SELECT EXISTS(SELECT 1 FROM nb_jobs j WHERE ${readyFilter} AND (j.submitted_at IS NOT NULL OR j.exported)) AS more`, [['processing', 'retry']])).rows[0].more;
    } finally {
      if (locked) await c.query('SELECT pg_advisory_unlock(784210611)').catch(error => { releaseError = error; });
      c?.release(releaseError); this.running = false;
    }
  }
  async process(c, job) {
    try {
      if (!job.exported) {
        try { await exportRevision(this.exportRoot, job); } catch (error) { throw error instanceof ProviderError ? error : new ProviderError('export_failed'); }
        await c.query('UPDATE nb_jobs SET exported=true WHERE id=$1', [job.id]);
      }
      const status = await this.hindsight.operation(job.novel_id, job.operation_id);
      if (status === 'completed') {
        await c.query(`UPDATE nb_jobs SET status='synced',terminal=true,error=NULL WHERE id=$1`, [job.id]); return;
      }
      if (['failed', 'cancelled'].includes(status)) {
        await c.query(`UPDATE nb_jobs SET status='failed',terminal=true,error=$2 WHERE id=$1`, [job.id, `operation_${status}`]); return;
      }
      if (status === 'not_found') {
        if (job.submitted_at !== null && job.submitted_at !== undefined) throw new ProviderError('operation_missing');
        await this.hindsight.ensureBank(job.novel_id); await this.hindsight.retain(job);
      } else if (job.submitted_at && Date.now() - new Date(job.submitted_at).getTime() >= this.processingTimeoutMs) {
        await c.query(`UPDATE nb_jobs SET status='paused',error='operation_timeout',retry_at=now() WHERE id=$1`, [job.id]); return;
      }
      await c.query(`UPDATE nb_jobs SET status='processing',error=NULL,submitted_at=COALESCE(submitted_at,now()),retry_at=now()+($2::double precision * interval '1 millisecond') WHERE id=$1`, [job.id, this.pollMs]);
    } catch (error) {
      const attempts = job.attempts + 1;
      const category = error instanceof ProviderError ? error.category : 'worker_failure';
      await c.query(`UPDATE nb_jobs SET status=$2,attempts=$3,error=$4,retry_at=now()+($5::double precision * interval '1 millisecond') WHERE id=$1`, [job.id, attempts >= this.maxAttempts ? 'paused' : 'retry', attempts, category, Math.min(300000, this.retryBaseMs * 2 ** Math.min(attempts - 1, 16))]);
    }
  }
  start() {
    this.stopping = false;
    const loop = async () => {
      let hasMore = false;
      try { hasMore = !!(await this.tick()); } catch (error) { console.error('novel_bridge_worker_database_unavailable', { worker: this.constructor.name, code: error?.code || error?.name || 'Error' }); }
      if (!this.stopping) this.timer = setTimeout(loop, hasMore ? Math.min(this.pollMs, 100) : this.pollMs);
    };
    this.loopPromise = loop();
  }
  async stop() {
    this.stopping = true; clearTimeout(this.timer);
    while (this.running) await new Promise(resolve => setTimeout(resolve, 20));
  }
}
