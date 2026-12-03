import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// An embedded Codex CLI may have no managed daemon. Resuming through stdio
// lets Codex drain its own existing queue without submitting a second prompt.
const active = new Map();
export function hasThreadWorker() { return active.size > 0; }
// The queue CLI accepts text only. The app-server queue accepts native image inputs.
export async function queueImageMessage(executable, job) {
  const queued = await new Promise(resolve => {
    const child = spawn(executable,['app-server','--stdio'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    const lines = createInterface({input:child.stdout});
    let submitted=false, done=false;
    const timer=setTimeout(()=>finish(),60000);
    function finish(result) {
      if (done) return;
      done=true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      resolve(result || {status:submitted?'unconfirmed':'failed',detail:submitted?'未收到图文入队确认，请核对原对话。':'无法连接 Codex app-server，请检查 Codex 安装。'});
    }
    const send = msg => child.stdin.write(JSON.stringify(msg)+'\n');
    child.on('error',()=>finish());
    child.once('close',()=>finish());
    child.stdin.on('error',()=>finish());
    lines.on('line',line=>{
      let reply;
      try { reply=JSON.parse(line); } catch { return; }
      if (done) return;
      if (reply.error && (reply.id===1 || reply.id===2)) {
        return finish({status:'failed',detail:'Codex 拒绝图文入队，请检查版本和目标对话。'});
      }
      if (reply.id===1 && reply.result && !submitted) {
        send({method:'initialized'});
        const input=job.prompt ? [{type:'text',text:job.prompt,text_elements:[]}] : [];
        for (const im of job.images) input.push({type:'image',url:'data:'+im.type+';base64,'+im.bytes.toString('base64')});
        submitted=true;
        send({id:2,method:'thread/queue/add',params:{threadId:job.threadId,clientUserMessageId:job.id,input}});
      } else if (reply.id===2) {
        const receipt=reply.result?.queuedSubmission;
        if (receipt?.clientUserMessageId===job.id && receipt.input?.filter(x=>x.type==='image').length===job.images.length)
          finish({status:'queued',detail:'Codex 已接收带图片的消息。'});
        else finish();
      }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'later',version:'1.0'},capabilities:{experimentalApi:true}}});
  });
  if (queued.status==='queued' && !await wakeThread(executable,job.threadId,true).catch(()=>false))
    queued.detail+=' 请在 Codex 中打开原对话以继续处理。';
  return queued;
}
export function wakeThread(executable, threadId, drainQueue=false) {
  const existing=active.get(threadId);
  if (existing) {
    if (drainQueue) existing.drain();
    return existing.ready;
  }
  const child = spawn(executable, ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
  const lines = createInterface({ input: child.stdout });
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  let idle=false, starting=false, nextRequest=3, startRequest;
  function startNext() {
    if (!drainQueue || !idle || starting || stopping) return;
    starting=true;
    startRequest=nextRequest++;
    send({id:startRequest,method:'thread/queue/start',params:{threadId}});
  }
  const worker={ready,drain(){drainQueue=true;startNext();}};
  active.set(threadId, worker);
  let timer, stopping = false;
  function close() {
    if (stopping) return;
    stopping = true;
    active.delete(threadId);
    clearTimeout(timer);
    resolveReady(false);
    child.stdin.end();
    timer = setTimeout(() => child.kill(), 5000);
  }
  function idleAfter(ms) { clearTimeout(timer); timer = setTimeout(close, ms); }
  function send(message) {
    if (!stopping && child.stdin.writable) child.stdin.write(JSON.stringify(message) + '\n');
  }
  function ended() {
    if (active.get(threadId) === worker) active.delete(threadId);
    clearTimeout(timer); resolveReady(false);
  }
  child.once('error', ended); child.once('close', ended); child.stdin.on('error', close);
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (stopping) return;
    if (event.method && event.id != null) {
      // Interactive approvals belong to an interactive client.
      send({ id: event.id, error: { code: -32601, message: 'This scheduler cannot answer interactive requests.' } });
    } else if (event.id === 1 && event.result) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'thread/resume', params: { threadId } });
    } else if (event.id === 2 && event.result?.thread?.id === threadId) {
      idle=event.result.thread.status?.type==='idle';
      resolveReady(true);
      if (drainQueue && event.result.thread.status?.type==='active') clearTimeout(timer);
      else idleAfter(30_000);
      startNext();
    } else if (startRequest != null && event.id === startRequest) {
      starting=false;
      if (event.result?.turn) { idle=false; clearTimeout(timer); }
      else if (idle) idleAfter(5000);
    } else if (event.id != null && event.error) {
      close();
    } else if (event.params?.threadId === threadId) {
      if (event.method === 'turn/started') { idle=false; clearTimeout(timer); }
      if (event.method === 'turn/completed') { idle=true; idleAfter(5000); startNext(); }
    }
  });
  idleAfter(15_000);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'later', version: '1.0' }, capabilities: { experimentalApi: true } } });
  return ready;
}
