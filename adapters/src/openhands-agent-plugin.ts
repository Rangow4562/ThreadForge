import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isSameRealPathWithoutLinks, isWithinRealPaths, resolveRealPathWithoutLinks } from './path-safety.ts';
import { loadReviewedPortableSkillExport } from './cline-skill-config.ts';

const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const maxManifestBytes = 16 << 10;
const maxSkillBytes = 256 << 10;

export interface OpenHandsAgentPluginOptions {
  projectRoot: string;
  skillFile: string;
  sha256: string;
}

export interface OpenHandsAgentPluginResult {
  schema_version: 'threadforge.openhands-agent-plugin-export.v1';
  action: 'created' | 'unchanged';
  plugin_name: string;
  plugin_version: string;
  procedure_id: string;
  procedure_revision: number;
  skill_sha256: string;
  plugin_path: string;
}

/**
 * Export one digest-verified, approved Threadforge procedure as an
 * Agent Plugins 1.0.0 package. The package contains only plugin.json and a
 * SKILL.md; it never adds executable commands, MCP servers, or hooks.
 */
export async function exportOpenHandsAgentPlugin(options: OpenHandsAgentPluginOptions): Promise<OpenHandsAgentPluginResult> {
  const skill = await loadReviewedPortableSkillExport(options);
  const idDigest = createHash('sha256').update(skill.procedureID).digest('hex').slice(0, 16);
  const idPrefix = skill.procedureID.slice(0, 24).replace(/-+/g, '-').replace(/-+$/, '') || 'procedure';
  const pluginName = `threadforge-procedure-${idPrefix}-${idDigest}`;
  const pluginVersion = `1.${skill.revision}.0`;
  const manifest = Buffer.from(`${JSON.stringify({
    $schema: pluginSchema,
    name: pluginName,
    version: pluginVersion,
    description: 'Approved Threadforge procedure skill. Advisory guidance only; this plugin grants no action permissions.',
  }, null, 2)}\n`, 'utf8');
  const skillBytes = Buffer.from(skill.content, 'utf8');
  if (createHash('sha256').update(skillBytes).digest('hex') !== skill.sha256) {
    throw new Error('verified procedure export changed while preparing the OpenHands plugin');
  }

  const root = skill.projectRoot;
  const pluginDirectoryName = `${pluginName}-v${skill.revision}`;
  const pluginSegments = ['.threadforge', 'plugins', pluginDirectoryName];
  const pluginRoot = path.join(root, ...pluginSegments);
  const pluginPath = path.join(...pluginSegments).split(path.sep).join('/');
  const skillDirectorySegments = [...pluginSegments, 'skills', skill.name];
  const manifestPath = path.join(pluginRoot, 'plugin.json');
  const packagedSkillPath = path.join(root, ...skillDirectorySegments, 'SKILL.md');

  await ensureDirectories(root, ['.threadforge', 'plugins']);
  const existing = await lstat(pluginRoot).catch((error: unknown) => isCode(error, 'ENOENT') ? undefined : Promise.reject(error));
  if (existing) {
    const matches = await existingPackageMatches(root, pluginRoot, skillDirectorySegments, manifestPath, packagedSkillPath, manifest, skillBytes);
    if (!matches) throw new Error('OpenHands plugin output conflicts with existing files; refusing to overwrite it');
    return result('unchanged');
  }

  try {
    await mkdir(pluginRoot, { mode: 0o755 });
  } catch (error) {
    if (isCode(error, 'EEXIST')) throw new Error('OpenHands plugin output appeared concurrently; refusing to overwrite it');
    throw new Error('unable to create the OpenHands plugin output directory');
  }
  await assertSafeDirectory(root, pluginRoot);
  await ensureDirectories(root, skillDirectorySegments.slice(pluginSegments.length, -1), pluginRoot);
  const skillDirectory = path.dirname(packagedSkillPath);
  await ensureDirectory(root, skillDirectory);

  // Publish the manifest last so OpenHands cannot discover a partially written package.
  await writeExclusive(packagedSkillPath, skillBytes, maxSkillBytes);
  await writeExclusive(manifestPath, manifest, maxManifestBytes);
  return result('created');

  function result(action: OpenHandsAgentPluginResult['action']): OpenHandsAgentPluginResult {
    return {
      schema_version: 'threadforge.openhands-agent-plugin-export.v1',
      action,
      plugin_name: pluginName,
      plugin_version: pluginVersion,
      procedure_id: skill.procedureID,
      procedure_revision: skill.revision,
      skill_sha256: skill.sha256,
      plugin_path: pluginPath,
    };
  }
}

async function existingPackageMatches(
  root: string,
  pluginRoot: string,
  skillDirectorySegments: string[],
  manifestPath: string,
  packagedSkillPath: string,
  expectedManifest: Buffer,
  expectedSkill: Buffer,
): Promise<boolean> {
  await assertSafeDirectory(root, pluginRoot);
  const pluginEntries = await readdir(pluginRoot).catch(() => []);
  if (!sameNames(pluginEntries, ['plugin.json', 'skills'])) return false;
  const skillsRoot = path.join(pluginRoot, 'skills');
  await assertSafeDirectory(root, skillsRoot);
  const skillEntries = await readdir(skillsRoot).catch(() => []);
  const skillName = skillDirectorySegments.at(-1)!;
  if (!sameNames(skillEntries, [skillName])) return false;
  const skillDirectory = path.dirname(packagedSkillPath);
  await assertSafeDirectory(root, skillDirectory);
  const files = await readdir(skillDirectory).catch(() => []);
  if (!sameNames(files, ['SKILL.md'])) return false;
  const [actualManifest, actualSkill] = await Promise.all([
    readRegularFile(root, manifestPath, maxManifestBytes),
    readRegularFile(root, packagedSkillPath, maxSkillBytes),
  ]);
  return actualManifest.equals(expectedManifest) && actualSkill.equals(expectedSkill);
}

async function ensureDirectories(root: string, segments: string[], start = root): Promise<void> {
  let current = start;
  for (const segment of segments) {
    current = path.join(current, segment);
    await ensureDirectory(root, current);
  }
}

async function ensureDirectory(root: string, directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o755 });
  } catch (error) {
    if (!isCode(error, 'EEXIST')) throw new Error('unable to create the OpenHands plugin directory');
  }
  await assertSafeDirectory(root, directory);
}

async function assertSafeDirectory(root: string, directory: string): Promise<void> {
  const info = await lstat(directory).catch(() => null);
  const canonical = await realpath(directory).catch(() => '');
  if (!info?.isDirectory() || info.isSymbolicLink() || !canonical ||
      !await isSameRealPathWithoutLinks(canonical, directory) || await isWithinRealPaths(root, directory) !== true) {
    throw new Error('OpenHands plugin path contains an unsafe, linked, or out-of-project directory');
  }
}

async function writeExclusive(filePath: string, data: Buffer, maxBytes: number): Promise<void> {
  if (data.length > maxBytes) throw new Error('OpenHands plugin file exceeds its size limit');
  let handle;
  try {
    handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    if (isCode(error, 'EEXIST')) throw new Error('OpenHands plugin output file already exists; refusing to overwrite it');
    throw new Error('unable to write the OpenHands plugin package');
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readRegularFile(root: string, filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    const pathInfo = await lstat(filePath).catch(() => null);
    if (!opened.isFile() || opened.size > maxBytes || !pathInfo?.isFile() || pathInfo.isSymbolicLink() ||
        !sameIdentity(pathInfo, opened) || await isWithinRealPaths(root, filePath) !== true) {
      throw new Error('existing OpenHands plugin changed while being checked');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    const pathAfter = await lstat(filePath).catch(() => null);
    if (size > maxBytes || size !== opened.size || !sameIdentity(opened, after) || opened.mtimeMs !== after.mtimeMs ||
        !pathAfter?.isFile() || pathAfter.isSymbolicLink() || !sameIdentity(after, pathAfter) ||
        await isWithinRealPaths(root, filePath) !== true) {
      throw new Error('existing OpenHands plugin changed while being checked');
    }
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

function sameIdentity(left: Awaited<ReturnType<typeof lstat>>, right: Awaited<ReturnType<typeof lstat>>): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

function sameNames(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && [...actual].sort().every((name, index) => name === [...expected].sort()[index]);
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}
