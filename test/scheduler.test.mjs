import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const wb = new DatabaseSync(join(home,'workbuddy.db'));
  wb.exec(`CREATE TABLE spaces(id,user_id,name,deleted_at,status);
    CREATE TABLE sessions(id,cwd,status,model,permission_mode,user_id,space_id,custom_title,title,deleted_at,
    transport,is_background_automation,is_playground,visibility,expert_id,buddy_snapshot_id,plugin_context_json,updated_at);
    INSERT INTO spaces VALUES ('space','owner','WorkBuddy project',-1,'active');`);
  wb.prepare("INSERT INTO sessions VALUES (?,?, 'completed','original-model','default','owner','space',NULL,'WB chat',NULL,'local',0,0,NULL,NULL,NULL,NULL,0)").run(threadId,home);
  wb.close();
  const transcripts=join(home,'projects','workspace');
  mkdirSync(transcripts,{recursive:true});
  writeFileSync(join(transcripts,threadId+'.jsonl'),'');
  const cli=join(home,'fixture-cli.mjs');
  writeFileSync(cli,`import {appendFileSync} from 'node:fs';
    import {join} from 'node:path';
    import {createHash} from 'node:crypto';
    const args=process.argv.slice(2), id=args[args.indexOf('--resume')+1];
    process.stdin.setEncoding('utf8'); let prompt='';
    for await (const chunk of process.stdin) prompt+=chunk;
    if(args[args.indexOf('--model')+1]!=='original-model') process.exit(1);
    const content=args.includes('--input-format') ? JSON.parse(prompt).message.content.map(p=>p.type==='text'
      ? {type:'input_text',text:p.text}
      : {type:'image_blob_ref',blob_id:createHash('sha256').update(Buffer.from(p.source.data,'base64')).digest('hex')})
      : [{type:'input_text',text:prompt}];
    appendFileSync(join(process.env.WORKBUDDY_CONFIG_DIR,'projects','workspace',id+'.jsonl'),
      JSON.stringify({sessionId:id,role:'user',content})+'\\n');`);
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
      env:{...process.env,CODEX_HOME:home,WORKBUDDY_CONFIG_DIR:home,LATER_WORKBUDDY_CLI:cli,LATER_DATA_DIR:home,LATER_PORT:String(port),LATER_CODEX_BIN:join(home,'unavailable-codex')},stdio:'ignore'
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
  assert.equal((await request('POST','jobs',{...task,provider:'workbuddy'})).status,409);
  const [wbProject]=await fetch(base+'projects?provider=workbuddy').then(r=>r.json());
  assert.deepEqual(wbProject.threads,[{id:threadId,title:'WB chat'}]);
  const png={name:'截图.png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh1sAAAAASUVORK5CYII='};
  const wbTask={...task,id:randomUUID(),provider:'workbuddy',projectId:wbProject.id,prompt:'',images:[png]};
  assert.equal((await request('POST','jobs',{...wbTask,projectId:'p'})).status,400);
  assert.equal((await request('POST','jobs',wbTask)).status,200);
  const saved=await (await request('POST','jobs',wbTask)).json();
  assert.equal(saved.images[0].name,png.name);
  assert.equal(saved.images[0].data,undefined);
  const binary=await fetch(base+'jobs/'+wbTask.id+'/images/'+saved.images[0].id);
  assert.equal(binary.headers.get('content-type'),'image/png');
  assert.equal(Buffer.from(await binary.arrayBuffer()).toString('base64'),png.data);
  assert.equal((await request('POST','jobs',{...wbTask,images:[]})).status,409);
  assert.equal((await request('PUT','jobs',{...wbTask,images:[{data:'Zm9v'}]})).status,400);
  assert.equal((await request('PUT','jobs',{...wbTask,images:Array(5).fill(png)})).status,400);
  assert.equal((await request('POST','jobs',{...wbTask,id:randomUUID(),images:saved.images})).status,400);
  assert.equal((await request('PUT','jobs',{...wbTask,prompt:'--多行\n原文',images:saved.images})).status,200);
  assert.equal((await request('POST','jobs',task)).status,200);
  assert.equal((await request('PUT','jobs',{...task,prompt:'updated'})).status,200);
  assert.equal((await request('DELETE','jobs/'+task.id)).status,200);
  assert.equal((await request('PUT','jobs',task)).status,409);
  const missed={...task,id:randomUUID()}, uncertain={...task,id:randomUUID()};
  for(const job of [missed,uncertain]) assert.equal((await request('POST','jobs',job)).status,200);
  assert.equal((await fetch(base+'shutdown',{method:'POST'})).status,403);
  assert.equal((await fetch(base+'shutdown')).status,404);
  const exit=once(child,'exit');
  const shutdown=await request('POST','shutdown');
  assert.deepEqual(await shutdown.json(),{stopped:true});
  assert.equal((await exit)[0],0);
  await assert.rejects(fetch(base+'health'));
  const store=new DatabaseSync(join(home,'later.sqlite'));
  store.prepare("UPDATE jobs SET status='sending' WHERE id=?").run(uncertain.id);
  store.prepare('UPDATE jobs SET due=0 WHERE id IN (?,?)').run(missed.id,wbTask.id);store.close();
  await start();
  let jobs;
  for(let n=0;n<70;n++){
    jobs=await fetch(base+'jobs').then(r=>r.json());
    if(jobs.find(j=>j.id===missed.id).status==='failed' && jobs.find(j=>j.id===wbTask.id).status==='delivered')break;
    await delay(50);
  }
  assert.equal(jobs.length,4);
  assert.equal(jobs.find(j=>j.id===wbTask.id).status,'delivered');
  assert.equal(jobs.find(j=>j.id===task.id).prompt,'updated');
  assert.equal(jobs.find(j=>j.id===task.id).status,'cancelled');
  assert.equal(jobs.find(j=>j.id===missed.id).status,'failed');
  assert.equal(jobs.find(j=>j.id===uncertain.id).status,'unconfirmed');
});
