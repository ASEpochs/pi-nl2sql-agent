import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../src/load-env.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pidFile = join(root, '.web-dev.pid');
const entry = join(root, 'node_modules', 'concurrently', 'dist', 'bin', 'concurrently.js');
const url = 'http://127.0.0.1:5173';
const apiPort = Number(process.env.NL2SQL_WEB_PORT || 8787);

function commandLine(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`,
  ], { encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

function ownsProcess(pid) {
  const line = commandLine(pid);
  return Boolean(line && line.toLowerCase().includes(entry.toLowerCase()));
}

function savedPid() {
  if (!existsSync(pidFile)) return null;
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (ownsProcess(pid)) return pid;
  } catch { /* Treat an invalid PID file as stale. */ }
  unlinkSync(pidFile);
  return null;
}

function portIsOpen(port) {
  return new Promise((resolvePort) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return resolvePort(false);
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolvePort(true); });
    socket.once('error', () => resolvePort(false));
    socket.once('timeout', () => { socket.destroy(); resolvePort(false); });
  });
}

async function ready() {
  try {
    const [page, health] = await Promise.all([
      fetch(url, { signal: AbortSignal.timeout(1000) }),
      fetch(`http://127.0.0.1:${apiPort}/api/health`, { signal: AbortSignal.timeout(1000) }),
    ]);
    return page.ok && health.ok;
  } catch {
    return false;
  }
}

async function start() {
  const existing = savedPid();
  if (existing) {
    console.log(`Web service is already running (PID ${existing}): ${url}`);
    return;
  }
  if (!existsSync(entry)) throw new Error('Dependencies are missing. Run pnpm install --frozen-lockfile first.');
  if (await portIsOpen(5173) || await portIsOpen(apiPort)) {
    throw new Error(`Port 5173 or ${apiPort} is occupied. Stop the existing service first.`);
  }
  const child = spawn(process.execPath, [
    entry, '-k', 'node --import tsx web/server.ts',
    'node node_modules/vite/bin/vite.js --config web/vite.config.js',
  ], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
  if (!child.pid) throw new Error('Could not start the web service.');
  child.unref();
  writeFileSync(pidFile, String(child.pid));

  for (let attempt = 0; attempt < 40; attempt++) {
    if (await ready()) {
      console.log(`Web service started: ${url}`);
      return;
    }
    if (!ownsProcess(child.pid)) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }
  throw new Error('Web service did not become ready. Run pnpm dev in a terminal to see the startup error.');
}

function stop() {
  const pid = savedPid();
  if (!pid) {
    console.log('Web service started by start-web.cmd is not running.');
    return;
  }
  const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`Could not stop web service PID ${pid}: ${result.stderr.trim()}`);
  unlinkSync(pidFile);
  console.log('Web service stopped.');
}

try {
  if (process.argv[2] === 'start') await start();
  else if (process.argv[2] === 'stop') stop();
  else throw new Error('Usage: node scripts/web-control.mjs start|stop');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
