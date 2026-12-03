import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// An embedded Codex CLI may have no managed daemon. Resuming through stdio
// lets Codex drain its own existing queue without submitting a second prompt.
const active = new Map();
export function hasThreadWorker() { return active.size > 0; }
export function wakeThread(executable, threadId) {
  if (active.has(threadId)) return active.get(threadId);
  const child = spawn(executable, ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
  const lines = createInterface({ input: child.stdout });
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  active.set(threadId, ready);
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
    if (active.get(threadId) === ready) active.delete(threadId);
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
      resolveReady(true); idleAfter(30_000);
    } else if (event.id != null && event.error) {
      close();
    } else if (event.params?.threadId === threadId) {
      if (event.method === 'turn/started') clearTimeout(timer);
      if (event.method === 'turn/completed') idleAfter(5000);
    }
  });
  idleAfter(15_000);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'later', version: '1.0' }, capabilities: { experimentalApi: true } } });
  return ready;
}
