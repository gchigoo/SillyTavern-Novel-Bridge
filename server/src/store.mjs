import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AppError, hash } from './domain.mjs';

const novelView = r => ({ id: r.id, title: r.title, canon: r.canon, canonRevision: r.canon_revision, epoch: r.epoch });
const chapterView = r => ({ number: r.chapter_no, title: r.title, revision: r.revision, content: r.content, summary: r.summary, stateDelta: r.state_delta, storyTime: r.story_time, needsReview: r.needs_review });
const chapterQuery = `SELECT r.*, c.needs_review FROM nb_chapters c JOIN nb_revisions r ON (r.novel_id,r.chapter_no,r.revision)=(c.novel_id,c.chapter_no,c.active_revision) WHERE c.novel_id=$1`;
const contextQuery = chapterQuery.replace('r.*', 'r.chapter_no,r.title,r.revision,r.summary,r.state_delta,r.story_time');
const detailQuery = chapterQuery.replace('r.*', 'r.chapter_no,r.title,r.revision,r.summary');
export class Store {
  constructor(connectionString, options = {}) {
    this.pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000, ...options });
    this.pool.on('error', error => { console.error('novel_bridge_pg_pool_error', { code: error?.code || error?.name || 'Error' }); });
  }
  async migrate() {
    await this.pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
    await this.transaction(async c => {
      const legacy = (await c.query(`SELECT j.id FROM nb_chat_jobs j
        JOIN nb_chat_entries e ON (e.vault_id,e.message_id,e.revision)=(j.vault_id,j.message_id,j.revision)
        JOIN nb_chat_objects o ON (o.vault_id,o.message_id,o.content_hash)=(e.vault_id,e.message_id,e.content_hash)
        WHERE j.reasoning_cleaned IS NULL AND j.status='synced' AND e.position IS NOT NULL
          AND o.content ~* '<(suot|think|thinking)([[:space:]>]|$)'
        FOR UPDATE OF j`)).rows;
      if (legacy.length) {
        const updates = legacy.map(r => ({ id: r.id, operation_id: randomUUID() }));
        await c.query(`UPDATE nb_chat_jobs j
          SET status='queued',terminal=false,submitted_at=NULL,attempts=0,error=NULL,retry_at=now(),operation_id=u.operation_id,reasoning_cleaned=true
          FROM jsonb_to_recordset($1::jsonb) AS u(id uuid,operation_id uuid)
          WHERE j.id=u.id`, [JSON.stringify(updates)]);
      }
      await c.query('UPDATE nb_chat_jobs SET reasoning_cleaned=true WHERE reasoning_cleaned IS NULL');
    });
  }
  async close() { await this.pool.end(); }
  async transaction(fn, isolation = '') {
    const c = await this.pool.connect();
    let releaseError;
    try { await c.query(`BEGIN ${isolation}`); const value = await fn(c); await c.query('COMMIT'); return value; }
    catch (error) { await c.query('ROLLBACK').catch(rollbackError => { releaseError = rollbackError; }); throw error; } finally { c.release(releaseError); }
  }
  async owned(c, owner, id, lock = '') {
    const { rows } = await c.query(`SELECT * FROM nb_novels WHERE id=$1 AND owner=$2 ${lock}`, [id, owner]);
    if (!rows.length) throw new AppError(404, 'NOT_FOUND', '小说不存在');
    return rows[0];
  }
  async list(owner) { return (await this.pool.query('SELECT * FROM nb_novels WHERE owner=$1 ORDER BY created_at,id', [owner])).rows.map(novelView); }
  async create(owner, title) { return novelView((await this.pool.query('INSERT INTO nb_novels(id,owner,title) VALUES($1,$2,$3) RETURNING *', [randomUUID(), owner, title])).rows[0]); }
  async snapshot(owner, id, target = 100001) {
    return this.transaction(async c => {
      const novel = novelView(await this.owned(c, owner, id));
      const chapters = (await c.query(contextQuery + ' AND c.chapter_no<$2 ORDER BY c.chapter_no', [id, target])).rows.map(chapterView);
      return { novel, chapters };
    }, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }
  async detail(owner, id) {
    return this.transaction(async c => {
      const novel = novelView(await this.owned(c, owner, id));
      const chapters = (await c.query(detailQuery + ' ORDER BY c.chapter_no', [id])).rows.map(chapterView);
      const chapterStatuses = new Map((await c.query(`SELECT j.chapter_no,j.revision,j.status FROM nb_chapters c JOIN nb_jobs j ON (j.novel_id,j.chapter_no,j.revision)=(c.novel_id,c.chapter_no,c.active_revision) WHERE c.novel_id=$1`, [id])).rows.map(r => [`${r.chapter_no}:${r.revision}`, r.status]));
      const jobs = (await c.query(`WITH visible AS (
          SELECT j.* FROM nb_jobs j WHERE j.novel_id=$1 AND j.status<>'synced'
          UNION ALL
          (SELECT j.* FROM nb_jobs j WHERE j.novel_id=$1 AND j.status='synced' ORDER BY j.created_at DESC,j.id DESC LIMIT 100)
        )
        SELECT j.*,
          EXISTS(SELECT 1 FROM nb_jobs old WHERE old.novel_id=j.novel_id AND old.chapter_no=j.chapter_no AND old.revision<j.revision AND NOT (old.status='synced' OR (old.status='failed' AND old.terminal))) AS blocked,
          EXISTS(SELECT 1 FROM nb_jobs newer WHERE newer.novel_id=j.novel_id AND newer.chapter_no=j.chapter_no AND newer.revision>j.revision) AS superseded
        FROM visible j ORDER BY j.chapter_no,j.revision`, [id])).rows.map(j => ({ id: j.id, chapterNumber: j.chapter_no, revision: j.revision, status: j.status, attempts: j.attempts, ...(j.error ? { error: j.error } : {}), blockedByEarlierJob: j.blocked, ...(j.superseded && j.status === 'failed' && j.terminal ? { superseded: true } : {}) }));
      return { novel, chapters: chapters.map(c => ({ number: c.number, title: c.title, revision: c.revision, needsReview: c.needsReview, summary: c.summary, syncStatus: chapterStatuses.get(`${c.number}:${c.revision}`) || 'queued' })), jobs };
    }, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }
  async chapter(owner, id, number) {
    await this.owned(this.pool, owner, id);
    const rows = (await this.pool.query(chapterQuery + ' AND c.chapter_no=$2', [id, number])).rows;
    return rows.length ? chapterView(rows[0]) : null;
  }
  async chapterSnapshot(owner, id, number) {
    return this.transaction(async c => {
      const novel = await this.owned(c, owner, id);
      const rows = (await c.query(chapterQuery + ' AND c.chapter_no=$2', [id, number])).rows;
      return { chapter: rows.length ? chapterView(rows[0]) : null, epoch: novel.epoch };
    }, 'ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }
  async checkEpoch(owner, id, epoch) {
    const novel = await this.owned(this.pool, owner, id);
    if (novel.epoch !== epoch) throw new AppError(409, 'CONTEXT_CHANGED', '小说内容已变更，请重新召回记忆');
  }
  async saveCanon(owner, id, input) {
    return this.transaction(async c => {
      const novel = await this.owned(c, owner, id, 'FOR UPDATE');
      if (novel.canon_revision !== input.expectedRevision) throw new AppError(409, 'REVISION_CONFLICT', '设定已更新，请重新载入');
      await c.query('INSERT INTO nb_canon_revisions(novel_id,revision,canon) VALUES($1,$2,$3)', [id, novel.canon_revision + 1, input.canon]);
      await c.query('UPDATE nb_chapters SET needs_review=true WHERE novel_id=$1', [id]);
      return novelView((await c.query('UPDATE nb_novels SET canon=$2,canon_revision=canon_revision+1,epoch=epoch+1 WHERE id=$1 RETURNING *', [id, input.canon])).rows[0]);
    });
  }
  async finalize(owner, id, number, input) {
    return this.transaction(async c => {
      const novel = await this.owned(c, owner, id, 'FOR UPDATE');
      const { expectedEpoch, ...hashInput } = input;
      const payloadHash = hash({ number, ...hashInput });
      const prior = (await c.query('SELECT * FROM nb_requests WHERE novel_id=$1 AND request_id=$2', [id, input.requestId])).rows[0];
      if (prior) {
        if (prior.payload_hash !== payloadHash) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', '此请求编号已用于不同内容');
        return prior.receipt;
      }
      const stale = (await c.query('SELECT chapter_no FROM nb_chapters WHERE novel_id=$1 AND chapter_no<$2 AND needs_review=true ORDER BY chapter_no', [id, number])).rows.map(r => r.chapter_no);
      if (stale.length) throw new AppError(409, 'REVIEW_REQUIRED', '前序章节待复核，请重新确认定稿', { chapters: stale });
      const current = (await c.query('SELECT active_revision,needs_review FROM nb_chapters WHERE novel_id=$1 AND chapter_no=$2', [id, number])).rows[0];
      if ((current?.active_revision || 0) !== input.expectedRevision) throw new AppError(409, 'REVISION_CONFLICT', '章节版本已变化，请载入后合并');
      if (expectedEpoch !== undefined && novel.epoch !== expectedEpoch && (!current || current.needs_review)) throw new AppError(409, 'CONTEXT_CHANGED', '小说内容已变更，请重新载入复核后再定稿');
      const revision = input.expectedRevision + 1;
      await c.query(`INSERT INTO nb_revisions(novel_id,chapter_no,revision,title,content,summary,state_delta,story_time,source_chat_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, number, revision, input.title, input.content, input.summary, JSON.stringify(input.stateDelta), input.storyTime, input.sourceChatId]);
      await c.query(`INSERT INTO nb_chapters(novel_id,chapter_no,active_revision) VALUES($1,$2,$3) ON CONFLICT(novel_id,chapter_no) DO UPDATE SET active_revision=$3,needs_review=false`, [id, number, revision]);
      const invalidated = (await c.query('UPDATE nb_chapters SET needs_review=true WHERE novel_id=$1 AND chapter_no>$2 RETURNING chapter_no', [id, number])).rows.map(r => r.chapter_no).sort((a, b) => a - b);
      const jobId = randomUUID();
      await c.query('INSERT INTO nb_jobs(id,novel_id,chapter_no,revision,operation_id) VALUES($1,$2,$3,$4,$5)', [jobId, id, number, revision, randomUUID()]);
      const receipt = { chapterNumber: number, revision, jobId, syncStatus: 'queued', invalidatedChapters: invalidated, epoch: novel.epoch + 1 };
      await c.query('INSERT INTO nb_requests(novel_id,request_id,payload_hash,receipt) VALUES($1,$2,$3,$4)', [id, input.requestId, payloadHash, JSON.stringify(receipt)]);
      await c.query('UPDATE nb_novels SET epoch=epoch+1 WHERE id=$1', [id]);
      return receipt;
    });
  }
  async retry(owner, id, jobId) {
    return this.transaction(async c => {
      await this.owned(c, owner, id, 'FOR UPDATE');
      const j = (await c.query('SELECT * FROM nb_jobs WHERE id=$1 AND novel_id=$2 FOR UPDATE', [jobId, id])).rows[0];
      if (!j) throw new AppError(404, 'NOT_FOUND', '同步任务不存在');
      if (j.status === 'synced') return { status: 'synced' };
      // The worker owns in-flight jobs; a manual retry never resets an active submission.
      if (['queued', 'processing', 'retry'].includes(j.status)) return { status: j.status };
      if (j.status === 'failed' && j.terminal) {
        const newer = (await c.query(`SELECT 1 FROM nb_jobs WHERE novel_id=$1 AND chapter_no=$2 AND revision>$3 LIMIT 1`, [id, j.chapter_no, j.revision])).rows.length;
        if (newer) throw new AppError(409, 'JOB_SUPERSEDED', '该失败版本已被更新版本替代，无需重试');
      }
      const nextOperationId = j.terminal ? randomUUID() : j.operation_id;
      await c.query(`UPDATE nb_jobs SET status='queued',operation_id=$2,attempts=0,error=NULL,retry_at=now(),submitted_at=NULL,terminal=false WHERE id=$1`, [jobId, nextOperationId]);
      return { status: 'queued' };
    });
  }
}
