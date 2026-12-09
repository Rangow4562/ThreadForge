import assert from 'node:assert/strict';
import test from 'node:test';

import { buildCodexPlanGateHookCommand } from '../scripts/codex-mcp-smoke.mjs';

test('Windows Codex hook command uses PowerShell call operator and safely quoted argv', () => {
  const command = buildCodexPlanGateHookCommand({
    cliPath: "C:\\Smoke Folder\\threadforge's.exe",
    taskArgs: ['task', 'plan', 'guard', '--task-id', 'synthetic-task'],
    platform: 'win32',
  });
  assert.equal(command, "& 'C:\\Smoke Folder\\threadforge''s.exe' 'task' 'plan' 'guard' '--task-id' 'synthetic-task'");
  assert.match(command, /--task-id/);
});

test('Windows Codex hook command preserves the managed marker arguments in plain text', () => {
  const command = buildCodexPlanGateHookCommand({
    cliPath: 'C:\\Smoke\\threadforge.exe',
    taskArgs: ['--threadforge-managed-codex-plan-gate=v1', '--threadforge-plan-gate=codex-v1'],
    platform: 'win32',
  });
  assert.match(command, /--threadforge-managed-codex-plan-gate=v1/u);
  assert.match(command, /--threadforge-plan-gate=codex-v1/u);
});

test('non-Windows Codex hook commands retain POSIX argument escaping', () => {
  assert.equal(buildCodexPlanGateHookCommand({
    cliPath: "/tmp/threadforge's",
    taskArgs: ['task', 'plan', 'guard'],
    platform: 'linux',
  }), "'/tmp/threadforge'\\''s' 'task' 'plan' 'guard'");
});
