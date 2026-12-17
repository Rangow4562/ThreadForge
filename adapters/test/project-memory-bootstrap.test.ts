import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runProjectMemoryBootstrap } from '../src/project-memory-bootstrap.ts';

const mcpCommand = 'threadforge-adapter';

function mcpArgs(root: string): string[] {
  return ['mcp', 'serve', '--project-root', root];
}

test('integrated project-memory plan is read-only and identifies hosts that need a manual fallback', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-project-memory-plan-'));
  try {
    const plan = await runProjectMemoryBootstrap(
      'plan', root, ['qoder', 'deepseek-harness'], mcpCommand, mcpArgs(root),
    );
    assert.equal(plan.schema_version, 'threadforge.project-memory-bootstrap-plan.v1');
    assert.equal(plan.status, 'planned');
    assert.equal(plan.mutates_files, false);
    assert.equal(plan.execution_authorized, false);
    assert.equal(plan.host_discovery_verified, false);
    assert.equal(plan.context_retrieved, false);
    assert.deepEqual(plan.manual_mcp_or_portable_skill_fallback_hosts, ['deepseek-harness']);
    assert.deepEqual(JSON.parse(JSON.stringify(plan.hosts)).map((host: { host: string; mcp_result: string }) => [host.host, host.mcp_result]), [
      ['qoder', 'planned'],
      ['deepseek-harness', 'manual_mcp_or_portable_skill_fallback'],
    ]);
    await assert.rejects(readFile(path.join(root, 'AGENTS.md')));
    await assert.rejects(readFile(path.join(root, '.mcp.json')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('integrated project-memory bootstrap preserves user content and removes only Threadforge-owned config', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-project-memory-install-'));
  const instructionsFile = path.join(root, 'AGENTS.md');
  const mcpFile = path.join(root, '.mcp.json');
  const originalInstructions = '# User-owned guidance\nKeep this line.\n';
  const originalMcp = `${JSON.stringify({ mcpServers: { unrelated: { command: 'user-tool', args: ['serve'] } } }, null, 2)}\n`;
  try {
    await writeFile(instructionsFile, originalInstructions);
    await writeFile(mcpFile, originalMcp);

    const installed = await runProjectMemoryBootstrap('install', root, ['qoder'], mcpCommand, mcpArgs(root));
    assert.equal(installed.status, 'complete');
    assert.equal(installed.atomic, false);
    assert.equal(installed.partial_changes_possible, false);
    assert.equal(installed.automatic_context_injection_enabled, false);
    assert.equal(installed.execution_authorized, false);
    const host = (installed.hosts as Array<{ instruction_result: string; mcp_result: string }>)[0];
    assert.equal(host.instruction_result, 'installed');
    assert.equal(host.mcp_result, 'installed');

    const instructions = await readFile(instructionsFile, 'utf8');
    assert.ok(instructions.startsWith(originalInstructions));
    assert.match(instructions, /Threadforge project continuity \(advisory only\)/);
    const configured = JSON.parse(await readFile(mcpFile, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(configured.mcpServers.unrelated, { command: 'user-tool', args: ['serve'] });
    assert.equal(configured.mcpServers.threadforge.command, mcpCommand);
    assert.deepEqual(configured.mcpServers.threadforge.args, [...mcpArgs(await realpath(root)), '--threadforge-managed-mcp=v1']);
    assert.doesNotMatch(await readFile(mcpFile, 'utf8'), /autoApprove|trust(ed)?\s*[:=]\s*true/i);

    const removed = await runProjectMemoryBootstrap('uninstall', root, ['qoder']);
    assert.equal(removed.status, 'complete');
    assert.equal(await readFile(instructionsFile, 'utf8'), originalInstructions);
    const afterRemove = JSON.parse(await readFile(mcpFile, 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(afterRemove.mcpServers, { unrelated: { command: 'user-tool', args: ['serve'] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('integrated bootstrap reports a later MCP conflict as partial and does not conceal prior instruction changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-project-memory-conflict-'));
  const mcpFile = path.join(root, '.mcp.json');
  const unmanaged = `${JSON.stringify({ mcpServers: { threadforge: { command: 'user-owned', args: [] } } }, null, 2)}\n`;
  try {
    await writeFile(mcpFile, unmanaged);
    const result = await runProjectMemoryBootstrap('install', root, ['qoder'], mcpCommand, mcpArgs(root));
    assert.equal(result.status, 'partial');
    assert.equal(result.atomic, false);
    assert.equal(result.partial_changes_possible, true);
    assert.equal((result.instruction_bootstrap as { status: string }).status, 'complete');
    assert.equal((result.project_mcp_bootstrap as { status: string }).status, 'partial');
    assert.match(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), /Threadforge project continuity/);
    assert.equal(await readFile(mcpFile, 'utf8'), unmanaged);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('instruction-only hosts are configured without fabricating project MCP support', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'threadforge-project-memory-fallback-'));
  try {
    const result = await runProjectMemoryBootstrap('install', root, ['deepseek-harness']);
    assert.equal(result.status, 'complete');
    assert.deepEqual(result.manual_mcp_or_portable_skill_fallback_hosts, ['deepseek-harness']);
    const host = (result.hosts as Array<{ mcp_path: string | null; mcp_result: string }>)[0];
    assert.equal(host.mcp_path, null);
    assert.equal(host.mcp_result, 'manual_mcp_or_portable_skill_fallback');
    assert.equal(result.retrieval_verified, false);
    await assert.rejects(readFile(path.join(root, '.dsh', 'settings.json')));
    assert.match(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), /Threadforge project continuity/);
    await assert.rejects(
      runProjectMemoryBootstrap('plan', root, ['deepseek-harness,goose']),
      /separate IDs/,
    );
    await assert.rejects(
      runProjectMemoryBootstrap('plan', root, ['deepseek-harness'], 'unexpected-command', []),
      /not valid for this host selection/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
