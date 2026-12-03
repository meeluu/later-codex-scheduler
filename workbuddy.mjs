import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const dataDir = () => process.env.WORKBUDDY_CONFIG_DIR || join(homedir(), '.workbuddy');

export function cliPath() {
  if (process.env.LATER_WORKBUDDY_CLI) return process.env.LATER_WORKBUDDY_CLI;
  const cli = fileURLToPath(new URL('./.local/workbuddy-cli/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy', import.meta.url));
  if (existsSync(cli)) return cli;
  throw new Error('请先双击 Connect-WorkBuddy.cmd 安装并登录 WorkBuddy CLI。');
}

function sessions(home) {
  const file = join(home, 'workbuddy.db');
  if (!existsSync(file)) throw new Error('没有找到 WorkBuddy 本地索引，请先登录桌面版并创建对话。');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT s.id, s.cwd, s.status, s.model, s.permission_mode,
      s.user_id, s.space_id, sp.name, COALESCE(NULLIF(s.custom_title,''), NULLIF(s.title,''), '未命名对话') title
      FROM sessions s LEFT JOIN spaces sp ON sp.id=s.space_id AND sp.user_id=s.user_id
      WHERE s.deleted_at IS NULL AND s.transport='local' AND s.status IN ('completed','active')
      AND (s.space_id IS NULL OR (sp.id IS NOT NULL AND COALESCE(sp.deleted_at,-1)<=0 AND sp.status='active'))
      AND COALESCE(s.is_background_automation,0)=0 AND COALESCE(s.is_playground,0)=0
      AND COALESCE(s.visibility,'') IN ('','visible') AND COALESCE(s.expert_id,'')=''
      AND COALESCE(s.buddy_snapshot_id,'')='' AND s.plugin_context_json IS NULL
      ORDER BY s.updated_at DESC, s.id`).all();
    const base = join(home, 'projects');
    if (!existsSync(base)) return [];
    const files = new Map();
    for (const folder of readdirSync(base, { withFileTypes: true })) {
      if (!folder.isDirectory()) continue;
      const parent = join(base, folder.name);
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const id = entry.name.slice(0,-6);
        files.set(id, files.has(id) ? null : join(parent,entry.name));
      }
    }
    const result = [];
    for (const s of rows) {
      const file = files.get(s.id);
      if (!file || !uuid.test(s.id) || !s.cwd || !existsSync(s.cwd)) continue;
      const projectId = JSON.stringify([s.user_id, s.space_id ? 'space' : 'cwd', s.space_id || s.cwd]);
      result.push({ ...s, projectId, file });
    }
    return result;
  } finally { db.close(); }
}

export function catalog(home = dataDir()) {
  const projects = new Map();
  for (const s of sessions(home)) {
    if (!projects.has(s.projectId)) projects.set(s.projectId, { id: s.projectId, name: s.name || basename(s.cwd) || s.cwd, threads: [] });
    projects.get(s.projectId).threads.push({ id: s.id, title: s.title.slice(0,180) });
  }
  return [...projects.values()];
}

export function cliEnv(home = dataDir()) {
  return { ...process.env, CODEBUDDY_CONFIG_DIR: home, WORKBUDDY_CONFIG_DIR: home };
}

async function hasPromptSince(file, start, job) {
  const lines = createInterface({ input: createReadStream(file, { start, encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.sessionId !== job.threadId || row.role !== 'user') continue;
      const content = Array.isArray(row.content) ? row.content.map(p => p.text || '').join('') : row.content;
      const refs = Array.isArray(row.content) ? row.content.filter(p=>p.type==='image_blob_ref') : [];
      const expected = job.images || [];
      if (content === job.prompt && refs.length === expected.length && refs.every((ref,i)=>ref.blob_id===expected[i].id)) return true;
    }
    return false;
  } finally { lines.close(); lines.input.destroy(); }
}

export async function deliver(job, home = dataDir()) {
  const s = sessions(home).find(s => s.projectId === job.projectId && s.id === job.threadId);
  if (!s || !existsSync(s.cwd)) throw new Error('WorkBuddy 原对话或工作目录已不可用。');
  if (s.status === 'active') throw new Error('WorkBuddy 对话正在运行，请等本轮结束再安排发送。');
  const file = s.file, start = statSync(file).size;
  const withImages = Boolean(job.images?.length);
  const args = [cliPath(), '--resume', s.id, '--print', '--output-format', withImages ? 'stream-json' : 'json',
    '--permission-mode', s.permission_mode === 'plan' ? 'plan' : 'default'];
  if (s.model) args.push('--model', s.model);
  let input = job.prompt;
  if (withImages) {
    args.push('--input-format','stream-json','--verbose');
    const content = job.prompt ? [{type:'text',text:job.prompt}] : [];
    for (const im of job.images) content.push({type:'image',source:{type:'base64',media_type:im.type,data:im.bytes.toString('base64')}});
    input = JSON.stringify({type:'user',session_id:s.id,parent_tool_use_id:null,message:{role:'user',content}})+'\n';
  }
  const result = await new Promise(resolve => {
    const cli = spawn(process.execPath, args, { cwd:s.cwd, env:cliEnv(home), windowsHide:true, timeout:1800000 });
    let stdout='', stderr='';
    cli.stdout.setEncoding('utf8').on('data',chunk=>{stdout=(stdout+chunk).slice(-16384);});
    cli.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-16384);});
    cli.once('error',error=>resolve({error,stdout,stderr}));
    cli.once('close',code=>resolve({error:code!==0,stdout,stderr}));
    cli.stdin.on('error', () => { /* The CLI may exit before reading input. */ });
    cli.stdin.end(input, 'utf8');
  });
  const loginRequired = /authentication required|please use \/login/i.test(result.stderr + '\n' + result.stdout);
  if (await hasPromptSince(file, start, job).catch(() => false)) {
    if (loginRequired || result.error) return { status: 'delivered', detail: loginRequired
      ? '提示词已写入原对话，CLI 要求登录才能继续。请登录后回到原对话查看。'
      : '提示词已写入原对话，CLI 未正常结束。请在原对话核对执行结果。' };
    return { status: 'delivered', detail: '已在 WorkBuddy 原对话记录中核对到提示词。打开或重新进入该对话可查看执行结果。' };
  }
  if (loginRequired) {
    return { status: 'failed', detail: 'WorkBuddy CLI 需要登录。请双击 Connect-WorkBuddy.cmd 登录同一账号后重新安排。' };
  }
  if (/No conversation found with session ID:/i.test(result.stderr)) {
    return { status: 'failed', detail: 'WorkBuddy CLI 未能恢复指定 ID 的对话。请打开桌面端的原对话并检查工作目录。' };
  }
  return { status: 'unconfirmed', detail: '尚未在 WorkBuddy 原对话记录中确认这条消息。请打开原对话核对。' };
}
