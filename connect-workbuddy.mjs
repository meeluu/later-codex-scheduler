import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliPath, cliEnv } from './workbuddy.mjs';

try {
  console.log('Sign in with your WorkBuddy Desktop account. If needed, enter /login. After signing in, enter /exit.');
  const cli = spawn(process.execPath, [cliPath()], {
    cwd: mkdtempSync(join(tmpdir(), 'later-workbuddy-login-')), env: cliEnv(), stdio: 'inherit'
  });
  cli.on('exit', code => { process.exitCode = code ?? 1; });
} catch (err) { console.error(err.message); process.exitCode = 1; }
