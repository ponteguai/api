import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { LOG_DIR } from '../lib/config.js';

export interface StartOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
}

/** Starts a long-lived child that outlives this script; its output goes to `.stack/logs/<name>.log`. */
export function startDetached(name: string, command: string, args: string[], options: StartOptions): number {
  mkdirSync(LOG_DIR, { recursive: true });
  const out = openSync(join(LOG_DIR, `${name}.log`), 'w');
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  closeSync(out);
  if (!child.pid) throw new Error(`could not start ${name}`);
  return child.pid;
}

export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isPortOpen(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Process ids listening on each TCP port (ports with no listener are absent), or an empty map when the platform tools are missing. */
export function listeningPids(ports: number[]): Map<number, number[]> {
  const found = new Map<number, number[]>();
  const add = (port: number, pid: number) => found.set(port, [...(found.get(port) ?? []), pid]);
  if (process.platform === 'win32') {
    // Get-NetTCPConnection instead of `netstat`, which can hang for minutes on a busy machine
    const script = `Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { @(${ports.join(',')}) -contains $_.LocalPort } | ForEach-Object { "$($_.LocalPort) $($_.OwningProcess)" }`;
    const { stdout } = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
    for (const line of stdout.split(/\r?\n/)) {
      const [port, pid] = line.trim().split(' ').map(Number);
      if (port && pid && pid > 4) add(port, pid);
    }
    return found;
  }
  for (const port of ports) {
    const { stdout } = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    for (const pid of stdout.split('\n').filter(Boolean).map(Number)) add(port, pid);
  }
  return found;
}

/**
 * Stale processes of a previous run (a crashed `stack:up`, a `next dev` that kept serving 404 for dynamic routes) hold the
 * stack's ports: stop them, so every run starts from fresh processes. Only the stack's own ports are touched.
 */
export async function freePorts(ports: number[]): Promise<void> {
  for (const [port, pids] of listeningPids(ports)) {
    for (const pid of pids) {
      if (pid === process.pid) continue;
      console.log(`stopping stale process ${pid} on port ${port}`);
      killTree(pid);
    }
  }
  for (const port of ports) {
    await waitFor(`port ${port} to be free`, async () => !(await isPortOpen(port)), 20_000, 250).catch(() => {
      throw new Error(`Port ${port} is still in use by a process that could not be stopped.`);
    });
  }
}

/** Polls until `check` passes; throws with the last reason after `timeoutMs`. */
export async function waitFor(what: string, check: () => Promise<boolean | string>, timeoutMs: number, intervalMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: boolean | string = false;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last === true) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${what}${typeof last === 'string' ? ` (${last})` : ''}`);
}

export const waitForHttp = (url: string, timeoutMs: number, accept: (status: number) => boolean = (status) => status < 500) =>
  waitFor(
    url,
    async () => {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      return accept(response.status) || `status ${response.status}`;
    },
    timeoutMs,
  );
