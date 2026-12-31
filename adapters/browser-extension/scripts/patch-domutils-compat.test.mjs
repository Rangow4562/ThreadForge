import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { patchDomutilsCompatibility } from './patch-domutils-compat.mjs';

const barrel = [
  'export * from "./feeds.js";',
  'export * from "./helpers.js";',
  'export * from "./legacy.js";',
  'export * from "./manipulation.js";',
  'export * from "./querying.js";',
  'export * from "./stringify.js";',
  'export * from "./traversal.js";',
].join('\n');

function makeFixture(t, version = '4.1.2') {
  const root = mkdtempSync(join(tmpdir(), 'threadforge-domutils-test-'));
  const tempRoot = realpathSync(tmpdir());
  const realRoot = realpathSync(root);
  assert.equal(dirname(realRoot), tempRoot, 'fixture must be a direct child of the OS temp directory');
  t.after(() => rmSync(realRoot, { recursive: true, force: true }));

  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'domutils', version }));
  writeFileSync(join(root, 'dist', 'index.js'), `${barrel}\n//# sourceMappingURL=index.js.map`);
  writeFileSync(join(root, 'dist', 'index.d.ts'), `${barrel}\n//# sourceMappingURL=index.d.ts.map`);
  writeFileSync(join(root, 'src', 'index.ts'), `${barrel}\n`);
  return root;
}

test('restores the deprecated domhandler guards in runtime, types, and source; reruns are idempotent', t => {
  const root = makeFixture(t);
  const updated = patchDomutilsCompatibility(root);
  assert.deepEqual(updated, ['dist/index.js', 'dist/index.d.ts', 'src/index.ts']);

  for (const path of updated) {
    const text = readFileSync(join(root, path), 'utf8');
    assert.equal((text.match(/export \{ isTag, isCDATA, isText, isComment, isDocument, hasChildren \} from "domhandler";/g) ?? []).length, 1);
  }
  assert.deepEqual(patchDomutilsCompatibility(root), []);
});

test('rejects a different DomUtils version without modifying its files', t => {
  const root = makeFixture(t, '4.1.3');
  const before = readFileSync(join(root, 'dist', 'index.js'));
  assert.throws(() => patchDomutilsCompatibility(root), /only supports domutils@4\.1\.2/);
  assert.deepEqual(readFileSync(join(root, 'dist', 'index.js')), before);
});

test('preflights all pinned files before patching any when one source digest differs', t => {
  const root = makeFixture(t);
  const runtimePath = join(root, 'dist', 'index.js');
  const alteredTypesPath = join(root, 'dist', 'index.d.ts');
  const runtimeBefore = readFileSync(runtimePath);
  writeFileSync(alteredTypesPath, `${barrel}\n// unreviewed alteration\n//# sourceMappingURL=index.d.ts.map`);

  assert.throws(() => patchDomutilsCompatibility(root), /does not match the pinned upstream bytes: dist\/index\.d\.ts/);
  assert.deepEqual(readFileSync(runtimePath), runtimeBefore);
});

test('rejects a symlinked package root', t => {
  const root = makeFixture(t);
  const linkPath = join(dirname(root), `${root.split(/[\\/]/u).at(-1)}-link`);
  try {
    symlinkSync(root, linkPath, 'junction');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
      t.skip('Windows policy does not permit creating a test junction');
      return;
    }
    throw error;
  }
  t.after(() => rmSync(linkPath, { recursive: true, force: true }));
  assert.throws(() => patchDomutilsCompatibility(linkPath), /unsafe filesystem shape/);
});

test('rejects a symlinked package file before patching any other target', t => {
  const root = makeFixture(t);
  const runtimePath = join(root, 'dist', 'index.js');
  const sourcePath = join(root, 'dist', 'index.js.original');
  const typesPath = join(root, 'dist', 'index.d.ts');
  const typesBefore = readFileSync(typesPath);
  writeFileSync(sourcePath, readFileSync(runtimePath));
  unlinkSync(runtimePath);
  try {
    symlinkSync(sourcePath, runtimePath, 'file');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
      t.skip('Windows policy does not permit creating a test file symlink');
      return;
    }
    throw error;
  }

  assert.throws(() => patchDomutilsCompatibility(root), /unsafe filesystem shape/);
  assert.deepEqual(readFileSync(typesPath), typesBefore);
});
