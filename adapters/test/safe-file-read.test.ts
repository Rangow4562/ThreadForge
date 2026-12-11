import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBoundedRegularFileNoFollow } from '../src/safe-file-read.ts';

test('reads bounded regular files through a verified file handle', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-safe-file-'));
  try {
    const file = path.join(root, 'settings.json');
    await writeFile(file, '{"value":true}\n', { mode: 0o640 });
    const snapshot = await readBoundedRegularFileNoFollow(file, 64, 'fixture');
    assert.equal(snapshot?.bytes.toString('utf8'), '{"value":true}\n');
    assert.equal(snapshot?.mode, (await stat(file)).mode & 0o777);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('returns undefined only when the target is absent and rejects over-limit content', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-safe-file-'));
  try {
    assert.equal(await readBoundedRegularFileNoFollow(path.join(root, 'missing.json'), 8, 'fixture'), undefined);
    const file = path.join(root, 'large.json');
    await writeFile(file, '123456789');
    await assert.rejects(readBoundedRegularFileNoFollow(file, 8, 'fixture'), /exceeds the local size limit/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('does not return data read through a symbolic link', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-safe-file-'));
  const target = path.join(root, 'outside.json');
  const link = path.join(root, 'settings.json');
  try {
    await writeFile(target, '{"private":true}\n');
    try {
      await symlink(target, link, process.platform === 'win32' ? 'file' : undefined);
    } catch {
      t.skip('file symlink creation is unavailable in this environment');
      return;
    }
    await assert.rejects(readBoundedRegularFileNoFollow(link, 128, 'fixture'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
