import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Release id shown in logs, Sentry and the MCP server info: the `version` of package.json. It sits four levels above this
 * file both in the sources (`src/shared/infrastructure/config`) and in the compiled code (`dist/...`), and the runtime
 * image copies it next to `dist/`.
 */
export function readAppVersion(packageJsonPath = path.join(__dirname, '..', '..', '..', '..', 'package.json')): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    const version = (parsed as { version?: unknown } | null)?.version;
    if (typeof version === 'string' && version !== '') return version;
  } catch {
    // fall through: a missing or unreadable package.json must never stop the API from booting
  }
  return 'unknown';
}

export const APP_VERSION = readAppVersion();
