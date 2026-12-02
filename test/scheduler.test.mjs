import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('project targeting, edit, cancel, persistence, interrupted sends and overdue dispatch', async t => {
  const home = mkdtempSync(join(tmpdir(), 'later-test-'));
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec(`CREATE TABLE projects(id, name, position); INSERT INTO projects VALUES ('p', 'Project', 0);
    CREATE TABLE threads(id,project_id,name,title,archived,thread_source,source,attached_thread_parent_id,updated_at);`);
  const threadId = randomUUID();
  const insert = db.prepare("INSERT INTO threads VALUES(?, 'p', NULL, 'Chat', ?, 'user', 'cli', NULL, 0)");
  insert.run(threadId,0); insert.run(randomUUID(),1); db.close();
  const probe = net.createServer().listen(0,'127.0.0.1'); await once(probe,'listening');
  const port = probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const base = 'http://127.0.0.1:' + port + '/api/';
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child,'exit'); child.kill(); await exit;
  }
  t.after(async()=>{ await stop(); rmSync(home,{recursive:true,force:true}); });
  async function start() {
    child = spawn(process.execPath,[fileURLToPath(new URL('../server.mjs',import.meta.url))],{
      env:{...process.env,CODEX_HOME:home,LATER_DATA_DIR:home,LATER_PORT:String(port),LATER_CODEX_BIN:join(home,'unavailable-codex')},stdio:'ignore'
    });
    for(let n=0;n<100;n++) {
      if(await fetch(base+'health').then(r=>r.ok).catch(()=>false))return;
      await delay(40);
    }
    assert.fail('server failed to start');
  }
  const request=(method,path,body)=>fetch(base+path,{method,headers:{'X-Later':'1','Content-Type':'application/json'},body:body && JSON.stringify(body)});
  await start();
  const [project]=await fetch(base+'projects').then(r=>r.json());
  assert.deepEqual(project.threads,[{id:threadId,title:'Chat'}]);
  const task={id:randomUUID(),projectId:'p',threadId,prompt:'first',due:Date.now()+120000};
  assert.equal((await request('POST','jobs',{...task,projectId:'wrong'})).status,400);
  assert.equal((await request('POST','jobs',{...task,due:0})).status,400);
  assert.equal((await request('POST','jobs',task)).status,200);
  assert.equal((await request('POST','jobs',task)).status,200);
  assert.equal((await request('PUT','jobs',{...task,prompt:'updated'})).status,200);
  assert.equal((await request('DELETE','jobs/'+task.id)).status,200);
  assert.equal((await request('PUT','jobs',task)).status,409);
  const missed={...task,id:randomUUID()}, uncertain={...task,id:randomUUID()};
  for(const job of [missed,uncertain]) assert.equal((await request('POST','jobs',job)).status,200);
  await stop();
  const store=new DatabaseSync(join(home,'later.sqlite'));
  store.prepare("UPDATE jobs SET status='sending' WHERE id=?").run(uncertain.id);
  store.prepare('UPDATE jobs SET due=0 WHERE id=?').run(missed.id);store.close();
  await start();
  let jobs;
  for(let n=0;n<70;n++){
    jobs=await fetch(base+'jobs').then(r=>r.json());
    if(jobs.find(j=>j.id===missed.id).status==='failed')break;
    await delay(50);
  }
  assert.equal(jobs.length,3);
  assert.equal(jobs.find(j=>j.id===task.id).prompt,'updated');
  assert.equal(jobs.find(j=>j.id===task.id).status,'cancelled');
  assert.equal(jobs.find(j=>j.id===missed.id).status,'failed');
  assert.equal(jobs.find(j=>j.id===uncertain.id).status,'unconfirmed');
});
