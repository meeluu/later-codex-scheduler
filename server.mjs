import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog, deliver } from './codex.mjs';
import * as workbuddy from './workbuddy.mjs';
import { hasThreadWorker } from './wake-thread.mjs';
import { imageStore } from './images.mjs';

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
if (!db.prepare('PRAGMA table_info(jobs)').all().some(col => col.name === 'provider')) {
  db.exec("ALTER TABLE jobs ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'");
}
const getJob = db.prepare('SELECT * FROM jobs WHERE id=?');
const images = imageStore(db);
const describe = job => ({...job, images:images.list(job.id)});
const change = db.prepare('UPDATE jobs SET status=?, detail=? WHERE id=? AND status=?');
const missing = (message, status = 400) => Object.assign(new Error(message), { status });
const assets = new Map(Object.entries({
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/mark.svg': ['mark.svg', 'image/svg+xml']
}).map(([url, [name, type]]) => [url, { type, body: readFileSync(join(root, 'public', name)) }]));

function projects(provider = 'codex') {
  if (!['codex','workbuddy'].includes(provider)) throw missing('未知目标应用。');
  const name = provider === 'codex' ? 'Codex' : 'WorkBuddy';
  try { return provider === 'codex' ? catalog() : workbuddy.catalog(); } catch (e) {
    throw missing(e.message.includes(name) ? e.message : '无法读取 '+name+' 项目索引，请确认桌面端版本并刷新。', 503);
  }
}
async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw missing('需要 JSON 数据。', 415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 12 * 1024 * 1024) throw missing('图片和文字超出大小限制。', 413);
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString()); } catch { throw missing('数据格式有误。'); }
}
function save(input, edit) {
  if (!input || typeof input !== 'object' || !/^[a-f0-9-]{36}$/i.test(input.id)) throw missing('计划 ID 无效。');
  const { id, provider = 'codex', projectId, threadId, prompt, due } = input;
  const existing = getJob.get(id);
  const attachments = input.images === undefined && edit ? images.load(id) : images.parse(id,input.images === undefined ? [] : input.images);
  if (!edit && existing) {
    const saved = describe(existing);
    const sameImages = saved.images.length === attachments.length && saved.images.every((im,i) => im.id === attachments[i].id && im.name === attachments[i].name);
    if (sameImages && existing.provider === provider && existing.prompt === prompt && existing.due === due && existing.projectId === projectId && existing.threadId === threadId) return saved;
    throw missing('计划编号冲突，请重新创建。', 409);
  }
  if (edit && existing?.status !== 'pending') throw missing('这条计划已无法编辑。', 409);
  if (!Number.isSafeInteger(due) || due <= Date.now() || due > 8640000000000000) throw missing('请选择未来的发送时间。');
  if (typeof prompt !== 'string' || (!prompt.trim() && !attachments.length) || prompt.length > 8000 || prompt.includes('\0')) throw missing('请添加文字或图片，文字最多 8000 个字符。');
  const p = projects(provider).find(item => item.id === projectId);
  const t = p?.threads.find(item => item.id === threadId);
  if (!t) throw missing('所选对话已移动或归档，请刷新项目后重选。');
  const args = [provider, projectId, p.name, threadId, t.title, prompt, due, id];
  db.exec('BEGIN IMMEDIATE');
  try {
    if (edit) {
      const updated = db.prepare("UPDATE jobs SET provider=?, projectId=?, project=?, threadId=?, thread=?, prompt=?, due=? WHERE id=? AND status='pending'").run(...args);
      if (!updated.changes) throw missing('这条计划已无法编辑。',409);
    } else db.prepare('INSERT INTO jobs(provider,projectId,project,threadId,thread,prompt,due,id) VALUES (?,?,?,?,?,?,?,?)').run(...args);
    images.replace(id,attachments);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return describe(getJob.get(id));
}
let scheduler;
let stopping = false;
const server = http.createServer(async (req, res) => {
  const respond = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        req.headers['sec-fetch-site'] === 'cross-site') throw missing('仅允许从本机应用访问。', 403);
    const url = req.url;
    if (stopping) throw missing('服务正在退出。', 503);
    if (req.method === 'GET' && assets.has(url)) {
      const asset = assets.get(url);
      res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
      return res.end(asset.body);
    }
    if (req.method === 'GET' && url === '/api/health') return respond(200, { app: 'later-codex' });
    if (req.method === 'GET' && url === '/api/projects') return respond(200, projects());
    if (req.method === 'GET' && url.startsWith('/api/projects?')) {
      return respond(200, projects(new URL(url, 'http://' + host).searchParams.get('provider')));
    }
    if (req.method === 'GET' && url === '/api/jobs') return respond(200, db.prepare('SELECT * FROM jobs ORDER BY due, id').all().map(describe));
    const imagePath = /^\/api\/jobs\/([a-f0-9-]{36})\/images\/([a-f0-9]{64})$/i.exec(url);
    if (req.method === 'GET' && imagePath) {
      const image = images.read(imagePath[1],imagePath[2]);
      if (!image) throw missing('找不到这张图片。',404);
      res.writeHead(200,{'Content-Type':image.type});
      return res.end(image.bytes);
    }
    if (req.method !== 'GET' && req.headers['x-later'] !== '1') throw missing('请求来源无效。', 403);
    if (url === '/api/shutdown' && req.method === 'POST') {
      if (busyThreads.size || hasThreadWorker()) throw missing('Later 正在投递消息或协助 Codex 处理对话，请等本轮结束后再停止。', 409);
      stopping = true;
      clearInterval(scheduler);
      res.setHeader('Connection', 'close');
      server.close(() => db.close());
      res.once('finish', () => server.closeAllConnections());
      return respond(200, { stopped: true });
    }
    if (url === '/api/jobs' && ['POST', 'PUT'].includes(req.method)) {
      const input = await body(req);
      if (stopping) throw missing('服务正在退出。', 503);
      return respond(200, save(input, req.method === 'PUT'));
    }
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
  const key = job.provider + '/' + job.threadId;
  busyThreads.add(key);
  try {
    const claimed = change.run('sending', '', job.id, 'pending');
    if (!claimed.changes) return;
    let result;
    try {
      const project = projects(job.provider).find(p => p.id === job.projectId);
      if (!project?.threads.some(t => t.id === job.threadId)) throw new Error('目标对话已移动或归档，请重新选择。');
      job.images = images.load(job.id);
      result = await (job.provider === 'workbuddy' ? workbuddy.deliver(job) : deliver(job));
    } catch (err) { result = { status: 'failed', detail: err.message }; }
    change.run(result.status, result.detail, job.id, 'sending');
  } finally { busyThreads.delete(key); }
}
function tick() {
  const jobs = db.prepare("SELECT * FROM jobs WHERE status='pending' AND due<=? ORDER BY due,rowid").all(Date.now());
  for (const job of jobs) {
    if (!busyThreads.has(job.provider + '/' + job.threadId)) sendJob(job).catch(err => console.error(err.message));
  }
}
server.on('error', err => { console.error(err.message); process.exit(1); });
server.listen(port, '127.0.0.1', () => {
  db.prepare("UPDATE jobs SET status='unconfirmed',detail=? WHERE status='sending'").run('服务在投递期间中断，请核对原对话。');
  console.log('Later is running at http://' + host);
  scheduler = setInterval(tick, 1000);
});
