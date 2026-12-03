import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { queueImageMessage, wakeThread } from './wake-thread.mjs';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function catalog(home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const files = existsSync(home) ? readdirSync(home).filter(f => /^state_\d+\.sqlite$/.test(f)) : [];
  files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!files.length) throw new Error('没有找到本地 Codex 索引。请先在 Codex 桌面端打开项目并创建对话。');
  const db = new DatabaseSync(join(home, files.at(-1)), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    const projects = db.prepare('SELECT id, name FROM projects ORDER BY position, name').all()
      .map(p => ({ ...p, threads: [] }));
    const byId = new Map(projects.map(p => [p.id, p]));
    const other = { id: '_unassigned', name: '未归入项目', threads: [] };
    for (const t of db.prepare(`
      SELECT id, project_id, COALESCE(NULLIF(name,''), NULLIF(title,''), '未命名对话') AS title
      FROM threads WHERE archived = 0 AND (thread_source IS NULL OR thread_source = 'user')
        AND source NOT LIKE '%subagent%' AND attached_thread_parent_id IS NULL
      ORDER BY updated_at DESC, id`).all()) {
      if (!uuid.test(t.id)) continue;
      (byId.get(t.project_id) || other).threads.push({ id: t.id, title: t.title.slice(0, 180) });
    }
    if (other.threads.length) projects.push(other);
    return projects;
  } finally {
    db.close();
  }
}

// Deliver by immutable thread ID. Codex itself owns queuing and resuming the turn.
export function deliver(job, executable = process.env.LATER_CODEX_BIN || 'codex') {
  if (!uuid.test(job.threadId)) throw new Error('对话 ID 无效。');
  if (job.images?.length) return queueImageMessage(executable, job);
  return new Promise(resolve => {
    execFile(executable, ['queue', '--thread', job.threadId, '--message=' + job.prompt, '--resume'],
      { windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 }, async (error, stdout, stderr) => {
        const output = (stderr + '\n' + stdout).replaceAll(job.prompt, '…').trim();
        if (error?.code === 'ENOENT' || error?.code === 'EACCES') {
          resolve({ status: 'failed', detail: '无法启动 Codex CLI。请确认 codex 可运行后重新安排。' });
        } else if (error) {
          resolve({ status: 'unconfirmed', detail: output.slice(-500) || '未收到投递确认，请在原对话核对。' });
        } else {
          const needsWake = /could not resume|failed to resume|not resumed|unable to resume/i.test(output);
          const awake = !needsWake || await wakeThread(executable, job.threadId).catch(() => false);
          resolve({ status: 'queued', detail: !awake
            ? '提示词已入队，唤起状态未确认。请在 Codex 中打开原对话查看。'
            : 'Codex 已接收提示词。执行进度可在原对话中查看。' });
        }
      });
  });
}
