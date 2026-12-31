import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const expectedPackage = Object.freeze({ name: 'domutils', version: '4.1.2' });
const compatibilityExport = 'export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from "domhandler";';
const sourceMapMarker = '\n//# sourceMappingURL=';

const targetFiles = Object.freeze([
  {
    path: 'dist/index.js',
    sha256: '8833c2c735d646f1e60989bad8a9fb7fcfc482bafd0333a44b19763b112bc8fa',
    sourceMap: true,
  },
  {
    path: 'dist/index.d.ts',
    sha256: '4fab05caaea7e6cad9a2a9eeed49f38be2dcd0eca8a92a72f340413234e253fc',
    sourceMap: true,
  },
  {
    path: 'src/index.ts',
    sha256: '2a9ea11bdcac32fee6209d5496c582333550b9952381ec371fd05cf5b1a57320',
    sourceMap: false,
  },
]);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function assertPathKind(path, kind) {
  let info;
  try {
    info = lstatSync(path);
  } catch {
    throw new Error(`domutils compatibility target is missing: ${path}`);
  }
  if (info.isSymbolicLink() || (kind === 'directory' ? !info.isDirectory() : !info.isFile())) {
    throw new Error(`domutils compatibility target has an unsafe filesystem shape: ${path}`);
  }
  return info;
}

function resolveTarget(root, relativePath) {
  const target = resolve(root, relativePath);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== target) {
    throw new Error('domutils compatibility target escapes its package root');
  }
  return target;
}

function patchedContent(original, sourceMap) {
  const text = original.toString('utf8');
  if (sourceMap) {
    const marker = text.lastIndexOf(sourceMapMarker);
    if (marker < 0 || text.indexOf(sourceMapMarker) !== marker) {
      throw new Error('domutils compatibility barrel has an unexpected source-map layout');
    }
    return Buffer.from(`${text.slice(0, marker)}\n${compatibilityExport}${text.slice(marker)}`);
  }
  return Buffer.from(`${text}${compatibilityExport}\n`);
}

function removeCompatibilityExport(content, sourceMap) {
  const text = content.toString('utf8');
  if (sourceMap) {
    const marker = text.lastIndexOf(sourceMapMarker);
    const expected = `\n${compatibilityExport}${sourceMapMarker}`;
    const exportIndex = marker - compatibilityExport.length - 1;
    if (marker < 0 || text.slice(exportIndex, marker + sourceMapMarker.length) !== expected) return undefined;
    return Buffer.from(`${text.slice(0, exportIndex)}${text.slice(marker)}`);
  }
  const suffix = `${compatibilityExport}\n`;
  if (!text.endsWith(suffix)) return undefined;
  return Buffer.from(text.slice(0, -suffix.length));
}

function replaceAtomically(path, contents, mode) {
  const tempPath = `${path}.threadforge-${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(tempPath, 'wx', mode & 0o777);
    writeFileSync(fd, contents);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, path);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(tempPath); } catch { /* No temp file was created or it was already renamed. */ }
    throw error;
  }
}

export function patchDomutilsCompatibility(packageRoot) {
  const root = resolve(packageRoot);
  assertPathKind(root, 'directory');
  const rootReal = realpathSync(root);
  if (rootReal !== root) throw new Error('domutils compatibility package root is not canonical');

  const packageJsonPath = resolveTarget(root, 'package.json');
  assertPathKind(packageJsonPath, 'file');
  const packageJsonBytes = readFileSync(packageJsonPath);
  if (packageJsonBytes.length > 64 * 1024) throw new Error('domutils package metadata exceeds its bound');
  let manifest;
  try {
    manifest = JSON.parse(packageJsonBytes.toString('utf8'));
  } catch {
    throw new Error('domutils package metadata is invalid');
  }
  if (manifest.name !== expectedPackage.name || manifest.version !== expectedPackage.version) {
    throw new Error(`domutils compatibility patch only supports ${expectedPackage.name}@${expectedPackage.version}`);
  }

  const pending = [];
  for (const targetFile of targetFiles) {
    let parent = root;
    for (const segment of targetFile.path.split('/').slice(0, -1)) {
      parent = join(parent, segment);
      assertPathKind(parent, 'directory');
    }
    const path = resolveTarget(root, targetFile.path);
    const stat = assertPathKind(path, 'file');
    if (stat.size > 64 * 1024) throw new Error(`domutils compatibility file exceeds its bound: ${targetFile.path}`);
    const current = readFileSync(path);
    if (sha256(current) === targetFile.sha256) {
      pending.push({ path, contents: patchedContent(current, targetFile.sourceMap), mode: stat.mode });
      continue;
    }
    const unpatched = removeCompatibilityExport(current, targetFile.sourceMap);
    if (unpatched && sha256(unpatched) === targetFile.sha256) continue;
    throw new Error(`domutils compatibility file does not match the pinned upstream bytes: ${targetFile.path}`);
  }

  for (const file of pending) replaceAtomically(file.path, file.contents, file.mode);
  return pending.map(file => relative(root, file.path).split(sep).join('/'));
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === thisFile) {
  const packageRoot = resolve(dirname(thisFile), '..', 'node_modules', 'domutils');
  const updated = patchDomutilsCompatibility(packageRoot);
  console.log(updated.length
    ? `Restored ${updated.length} legacy DomUtils exports for pinned domutils@4.1.2 consumers.`
    : 'Pinned domutils@4.1.2 compatibility exports are already restored.');
}
