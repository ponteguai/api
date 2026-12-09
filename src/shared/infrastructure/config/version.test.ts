import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { APP_VERSION, readAppVersion } from './version';

describe('app version', () => {
  it('is the version of the repository package.json', () => {
    const { version } = JSON.parse(readFileSync(path.join(__dirname, '..', '..', '..', '..', 'package.json'), 'utf8')) as { version: string };
    assert.equal(APP_VERSION, version);
  });

  it('falls back to "unknown" when package.json is missing, unreadable or has no version', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'app-version-'));
    try {
      assert.equal(readAppVersion(path.join(dir, 'missing.json')), 'unknown');
      writeFileSync(path.join(dir, 'broken.json'), '{ not json');
      assert.equal(readAppVersion(path.join(dir, 'broken.json')), 'unknown');
      writeFileSync(path.join(dir, 'empty.json'), '{"name":"x"}');
      assert.equal(readAppVersion(path.join(dir, 'empty.json')), 'unknown');
      writeFileSync(path.join(dir, 'ok.json'), '{"version":"2.3.4"}');
      assert.equal(readAppVersion(path.join(dir, 'ok.json')), '2.3.4');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
