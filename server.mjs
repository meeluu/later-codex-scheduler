import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog, deliver } from './codex.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const data = process.env.LATER_DATA_DIR || join(root, '.local');
const port = Number(process.env.LATER_PORT || 17342);
const host = '127.0.0.1:' + port;
mkdirSync(data, { recursive: true });
const db = new DatabaseSync(join(data, 'later.sqlite'));
db.exec(`PRAGMA busy_timeout=3000;
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL, project TEXT NOT NULL,
    threadId TEXT NOT NULL, thread TEXT NOT NULL, prompt TEXT NOT NULL,
    due INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS due_jobs ON jobs(status, due);`);
const getJob = db.prepare('SELECT * FROM jobs WHERE id=?');
const change = db.prepare('UPDATE jobs SET status=?, detail=? WHERE id=? AND status=?');
const missing = (message, status = 400) => Object.assign(new Error(message), { status });
const assets = new Map(Object.entries({
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/mark.svg': ['mark.svg', 'image/svg+xml']
}).map(([url, [name, type]]) => [url, { type, body: readFileSync(join(root, 'public', name)) }]));

function projects() {
  try { return catalog(); } catch (e) {
    throw missing(e.message.includes('Codex') ? e.message : '无法读取 Codex 项目索引，请确认桌面端版本并刷新。', 503);
  }
}
async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw missing('需要 JSON 数据。', 415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 96 * 1024) throw missing('消息太长。', 413);
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); } catch { throw missing('数据格式有误。'); }
}
function save(input, edit) {
  if (!input || typeof input !== 'object' || !/^[a-f0-9-]{36}$/i.test(input.id)) throw missing('计划 ID 无效。');
  const { id, projectId, threadId, prompt, due } = input;
  const existing = getJob.get(id);
  if (!edit && existing) {
    if (existing.prompt === prompt && existing.due === due && existing.projectId === projectId && existing.threadId === threadId) return existing;
    throw missing('计划编号冲突，请重新创建。', 409);
  }
  if (edit && existing?.status !== 'pending') throw missing('这条计划已无法编辑。', 409);
  if (!Number.isSafeInteger(due) || due <= Date.now() || due > 8640000000000000) throw missing('请选择未来的发送时间。');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 || prompt.includes('\0')) throw missing('请输入 1 至 8000 个字符的提示词。');
  const p = projects().find(item => item.id === projectId);
  const t = p?.threads.find(item => item.id === threadId);
  if (!t) throw missing('所选对话已移动或归档，请刷新项目后重选。');
  const args = [projectId, p.name, threadId, t.title, prompt, due, id];
  if (edit) db.prepare("UPDATE jobs SET projectId=?, project=?, threadId=?, thread=?, prompt=?, due=? WHERE id=? AND status='pending'").run(...args);
  else db.prepare('INSERT INTO jobs(projectId,project,threadId,thread,prompt,due,id) VALUES (?,?,?,?,?,?,?)').run(...args);
  return getJob.get(id);
}
const server = http.createServer(async (req, res) => {
  const respond = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        req.headers['sec-fetch-site'] === 'cross-site') throw missing('仅允许从本机应用访问。', 403);
    const url = req.url;
    if (req.method === 'GET' && assets.has(url)) {
      const asset = assets.get(url);
      res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
      return res.end(asset.body);
    }
    if (req.method === 'GET' && url === '/api/health') return respond(200, { app: 'later-codex' });
    if (req.method === 'GET' && url === '/api/projects') return respond(200, projects());
    if (req.method === 'GET' && url === '/api/jobs') return respond(200, db.prepare('SELECT * FROM jobs ORDER BY due, id').all());
    if (req.method !== 'GET' && req.headers['x-later'] !== '1') throw missing('请求来源无效。', 403);
    if (url === '/api/jobs' && ['POST', 'PUT'].includes(req.method)) return respond(200, save(await body(req), req.method === 'PUT'));
    if (req.method === 'DELETE' && /^\/api\/jobs\/[a-f0-9-]{36}$/i.test(url)) {
      const result = change.run('cancelled', '', url.split('/').pop(), 'pending');
      if (!result.changes) throw missing('计划状态已改变，无法取消。', 409);
      return respond(200, { ok: true });
    }
    throw missing('未找到。', 404);
  } catch (error) {
    respond(error.status || 500, { error: error.status ? error.message : '本地服务出错，请重新打开应用后再试。' });
  }
});

const busyThreads = new Set();
async function sendJob(job) {
  busyThreads.add(job.threadId);
  try {
    const claimed = change.run('sending', '', job.id, 'pending');
    if (!claimed.changes) return;
    let result;
    try {
      const project = projects().find(p => p.id === job.projectId);
      if (!project?.threads.some(t => t.id === job.threadId)) throw new Error('目标对话已移动或归档，请重新选择。');
      result = await deliver(job);
    } catch (err) { result = { status: 'failed', detail: err.message }; }
    change.run(result.status, result.detail, job.id, 'sending');
  } finally { busyThreads.delete(job.threadId); }
}
function tick() {
  const jobs = db.prepare("SELECT * FROM jobs WHERE status='pending' AND due<=? ORDER BY due,rowid").all(Date.now());
  for (const job of jobs) {
    if (!busyThreads.has(job.threadId)) sendJob(job).catch(err => console.error(err.message));
  }
}
server.on('error', err => { console.error(err.message); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
  db.prepare("UPDATE jobs SET status='unconfirmed',detail=? WHERE status='sending'").run('服务在投递期间中断，请核对原对话。');
  console.log('Later is running at http://' + host);
  setInterval(tick, 1000);
});
