import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runDatabase } from './database.mjs';

const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
  throw new Error('Playwright requires a postgres:// or postgresql:// DATABASE_URL.');
}
const dbName = 'ovc_test_' + randomBytes(8).toString('hex');
const admin = new pg.Client({ connectionString: url.href });
let created = false;
let playwright, interrupted;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = signal;
    playwright?.kill('SIGINT');
  });
}

try {
  await admin.connect();
  if (!interrupted) {
    await admin.query('CREATE DATABASE ' + dbName);
    created = true;
    url.pathname = '/' + dbName;
    process.env.DATABASE_URL = url.href;
    if (!interrupted) await runDatabase({ seed: true });
    if (!interrupted) {
      const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
      playwright = spawn(process.execPath, [cli, 'test', ...process.argv.slice(2)], {
        detached: process.platform !== 'win32',
        stdio: 'inherit',
      });
      const [code, signal] = await once(playwright, 'exit');
      playwright = undefined;
      process.exitCode = code ?? 128 + constants.signals[signal];
    }
  }
} finally {
  try {
    if (created) await admin.query('DROP DATABASE ' + dbName + ' WITH (FORCE)');
  } finally {
    await admin.end();
  }
}
if (interrupted) process.exitCode = 128 + constants.signals[interrupted];
