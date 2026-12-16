import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportOpenHandsAgentPlugin } from '../src/openhands-agent-plugin.ts';

const approvalNotice = '> This portable procedure is approved guidance, not authorization to execute actions.';
const omissionNotice = 'Evidence digests, trace references, validation datasets, reviewer identity, and approval rationale are intentionally omitted from this portable projection.';

async function fixture(): Promise<{ root: string; skillFile: string; sha256: string; content: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-openhands-plugin-'));
  const procedureID = 'approved-procedure';
  const revision = 2;
  const skillFile = path.join(root, '.threadforge', 'skills', procedureID, 'rev-000002', 'SKILL.md');
  const content = [
    '---',
    'name: "threadforge-approved-procedure-a1b2c3d4-r2"',
    'description: "Approved Threadforge procedure: review the change."',
    '---',
    '',
    '# Threadforge procedure',
    '',
    `> Source procedure: ${procedureID} revision ${revision}`,
    '',
    approvalNotice,
    '',
    omissionNotice,
    '',
    '## Procedure',
    '',
    '### check: inspect',
    '',
    '> Inspect the current project state and report uncertainty.',
    '',
  ].join('\n');
  await mkdir(path.dirname(skillFile), { recursive: true });
  await writeFile(skillFile, content, { encoding: 'utf8', flag: 'wx' });
  return { root, skillFile, sha256: createHash('sha256').update(content).digest('hex'), content };
}

test('exports a reviewed procedure as a versioned Agent Plugins 1.0.0 package with no executable integrations', async () => {
  const state = await fixture();
  try {
    const first = await exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: state.sha256 });
    assert.equal(first.action, 'created');
    assert.equal(first.schema_version, 'threadforge.openhands-agent-plugin-export.v1');
    assert.equal(first.procedure_id, 'approved-procedure');
    assert.equal(first.procedure_revision, 2);
    assert.equal(first.plugin_version, '1.2.0');
    assert.equal(first.skill_sha256, state.sha256);

    const pluginRoot = path.join(state.root, first.plugin_path);
    const manifest = JSON.parse(await readFile(path.join(pluginRoot, 'plugin.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(manifest).sort(), ['$schema', 'description', 'name', 'version']);
    assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    assert.equal(manifest.name, first.plugin_name);
    assert.equal(String(manifest.name).length <= 64, true);
    assert.match(String(manifest.name), /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
    assert.equal(manifest.version, first.plugin_version);
    assert.equal(manifest.description, 'Approved Threadforge procedure skill. Advisory guidance only; this plugin grants no action permissions.');
    assert.equal(await readFile(path.join(pluginRoot, 'skills', 'threadforge-approved-procedure-a1b2c3d4-r2', 'SKILL.md'), 'utf8'), state.content);
    assert.deepEqual((await readdir(pluginRoot)).sort(), ['plugin.json', 'skills']);

    const second = await exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: state.sha256 });
    assert.equal(second.action, 'unchanged');
    const { action: _firstAction, ...firstReceipt } = first;
    const { action: _secondAction, ...secondReceipt } = second;
    assert.deepEqual(secondReceipt, firstReceipt);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('rejects a changed digest and refuses to overwrite a conflicting plugin package', async () => {
  const state = await fixture();
  try {
    await assert.rejects(
      exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: '0'.repeat(64) }),
      /SHA-256 does not match/,
    );
    const result = await exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: state.sha256 });
    const manifestPath = path.join(state.root, result.plugin_path, 'plugin.json');
    await writeFile(manifestPath, '{"name":"user-owned"}\n', 'utf8');
    await assert.rejects(
      exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: state.sha256 }),
      /conflicts with existing files/,
    );
    assert.equal(await readFile(manifestPath, 'utf8'), '{"name":"user-owned"}\n');
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('rejects a symlinked plugin parent without writing through it', async (t) => {
  const state = await fixture();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'threadforge-openhands-plugin-outside-'));
  try {
    await mkdir(path.join(state.root, '.threadforge'), { recursive: true });
    try {
      await symlink(outside, path.join(state.root, '.threadforge', 'plugins'), 'dir');
    } catch (error) {
      if (process.platform === 'win32' && error instanceof Error && 'code' in error &&
          ['EPERM', 'EACCES', 'ENOTSUP'].includes(String((error as NodeJS.ErrnoException).code))) {
        t.skip('Windows symlink creation is not permitted in this environment');
        return;
      }
      throw error;
    }
    await assert.rejects(
      exportOpenHandsAgentPlugin({ projectRoot: state.root, skillFile: state.skillFile, sha256: state.sha256 }),
      /unsafe, linked, or out-of-project directory/,
    );
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await rm(state.root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
