import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { STACK_DIR, STATE_FILE } from '../lib/config.js';
import { isAlive, killTree, sleep } from './process.js';

/** Stops everything `stack:up` started (process trees), removes the embedded database files and the state file. */
export async function stackDown(): Promise<void> {
  if (existsSync(STATE_FILE)) {
    const { pids } = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { pids?: Record<string, number> };
    // Reverse start order: frontends first, database last
    for (const [name, pid] of Object.entries(pids ?? {}).reverse()) {
      if (isAlive(pid)) {
        killTree(pid);
        console.log(`stopped ${name} (${pid})`);
      }
    }
    await sleep(2000);
    rmSync(STATE_FILE, { force: true });
  } else {
    console.log('No state file: nothing to stop.');
  }
  rmSync(join(STACK_DIR, 'pgdata'), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
