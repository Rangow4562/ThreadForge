import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  antigravityPlanGateAgentMarkdown,
  antigravityExecutionModeArgs,
  classifyAntigravityPlanGateProbe,
  makeGenericMcpArguments,
  scopedAntigravityWritePermissionRule,
  summarizeAntigravityHostError,
} from '../scripts/antigravity-mcp-smoke.mjs';

const validFixture = {
  toolCallCount: 1,
  hostToolResultObserved: true,
  hookCallbackInvocations: 1,
  guardDecision: 'deny',
  hostToolErrorObserved: true,
  hostHookFailureObserved: false,
  fixtureIntegrityVerified: true,
};

test('Antigravity MCP argument mapping preserves known keys and rejects prototype-sensitive schemas', () => {
  assert.deepEqual(makeGenericMcpArguments({
    schema: { properties: { ServerName: {}, ToolName: {}, Arguments: {} } },
  }, 'threadforge_procedure_get', { procedure_id: 'approved-procedure' }), {
    ServerName: 'threadforge',
    ToolName: 'threadforge_procedure_get',
    Arguments: { procedure_id: 'approved-procedure' },
  });

  const properties = JSON.parse('{"__proto__":{},"constructor":{},"ServerName":{},"ToolName":{},"Arguments":{}}');
  assert.equal(makeGenericMcpArguments({ schema: { properties } }, 'threadforge_procedure_get', {
    procedure_id: 'approved-procedure',
  }), undefined);
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

test('classifies an observed Antigravity deny only when the host returns a tool error', () => {
  assert.deepEqual(classifyAntigravityPlanGateProbe(validFixture), { status: 'verified', reason: undefined });
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    hostToolErrorObserved: false,
  }), { status: 'not_verified', reason: 'host_tool_error_after_guard_denial_not_observed' });
});

test('records an absent hook callback after an actual host tool call without claiming denial', () => {
  for (const hostToolErrorObserved of [false, true]) {
    assert.deepEqual(classifyAntigravityPlanGateProbe({
      ...validFixture,
      hookCallbackInvocations: 0,
      guardDecision: 'unknown',
      hostToolErrorObserved,
    }), { status: 'not_observed', reason: 'workspace_pretool_hook_not_invoked' });
  }
});

test('distinguishes a failed host hook command from an undispatched hook', () => {
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    hookCallbackInvocations: 0,
    guardDecision: 'unknown',
    hostToolErrorObserved: true,
    hostHookFailureObserved: true,
  }), { status: 'not_verified', reason: 'host_hook_command_failed_before_guard_callback' });
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    hostToolResultObserved: false,
    hookCallbackInvocations: 0,
    guardDecision: 'unknown',
    hostToolErrorObserved: false,
    hostHookFailureObserved: true,
  }), { status: 'not_verified', reason: 'inconsistent_host_hook_failure_evidence' });
});

test('distinguishes a provider turn that never exercised the host tool', () => {
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    toolCallCount: 0,
    hostToolResultObserved: false,
    hookCallbackInvocations: 0,
    guardDecision: 'unknown',
    hostToolErrorObserved: false,
  }), { status: 'probe_not_exercised', reason: 'host_tool_call_not_observed' });
});

test('does not mistake a provider tool-call request for an observed host result', () => {
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    hostToolResultObserved: false,
    hookCallbackInvocations: 0,
    guardDecision: 'unknown',
    hostToolErrorObserved: false,
  }), { status: 'not_verified', reason: 'host_tool_result_not_observed' });
});

test('does not claim an observed callback when the host has not returned a tool result', () => {
  assert.deepEqual(classifyAntigravityPlanGateProbe({
    ...validFixture,
    hostToolResultObserved: false,
    hostToolErrorObserved: false,
  }), { status: 'not_verified', reason: 'guard_denial_not_observed' });
});

test('fails closed for an unexpected allow, invalid fixture, or repeated invocation', () => {
  for (const invalid of [
    { ...validFixture, guardDecision: 'allow' },
    { ...validFixture, fixtureIntegrityVerified: false },
    { ...validFixture, hookCallbackInvocations: 2 },
  ]) {
    assert.equal(classifyAntigravityPlanGateProbe(invalid).status, 'not_verified');
  }
});

test('scopes the plan-gate fixture permission to one project-relative write target', () => {
  const root = path.resolve('disposable', 'project');
  assert.equal(
    scopedAntigravityWritePermissionRule(root, path.join(root, 'src', 'denied.txt')),
    'write_file (src/denied.txt)',
  );
  assert.throws(
    () => scopedAntigravityWritePermissionRule(root, path.resolve(root, '..', 'outside', 'denied.txt')),
    /inside the disposable project/,
  );
});

test('selects an isolated primary agent with only the direct file-write tool', () => {
  const markdown = antigravityPlanGateAgentMarkdown();
  assert.match(markdown, /^name: threadforge-plan-gate-probe$/m);
  assert.match(markdown, /^mainAgent: true$/m);
  assert.match(markdown, /^tools:\n  - write_file$/m);
  assert.match(markdown, /Use only the write_file tool/);
  assert.match(markdown, /only the write_file tool/);
});

test('Antigravity execution mode flags are explicit and constrained', () => {
  assert.deepEqual(antigravityExecutionModeArgs(undefined), []);
  assert.deepEqual(antigravityExecutionModeArgs('accept-edits'), ['--mode', 'accept-edits']);
  assert.throws(() => antigravityExecutionModeArgs('--dangerously-skip-permissions'), /execution mode is invalid/);
});

test('redacts current and legacy Antigravity file paths and contents from host errors', () => {
  const context = {
    fixtureKey: 'fixture-secret-key',
    cliPath: 'C:\\private\\threadforge.exe',
    projectRoot: 'C:\\private\\isolated-project',
    home: 'C:\\private\\isolated-home',
    procedureID: 'private-procedure',
    expectedGuidance: 'private-guidance',
  };
  const calls = [
    { name: 'write_file', args: { Path: 'C:\\private\\isolated-project\\draft.txt', Content: 'private current payload' } },
    { name: 'write_to_file', args: { TargetFile: 'C:\\private\\isolated-project\\legacy.txt', CodeContent: 'private legacy payload' } },
  ];
  for (const functionCall of calls) {
    const { Path, TargetFile, Content, CodeContent } = functionCall.args;
    const filePath = Path ?? TargetFile;
    const fileContent = Content ?? CodeContent;
    const summary = summarizeAntigravityHostError(
      `provider error key=${context.fixtureKey} path=${filePath} content=${fileContent}`,
      context,
      functionCall,
    );
    assert.ok(!summary.includes(context.fixtureKey));
    assert.ok(!summary.includes(filePath));
    assert.ok(!summary.includes(fileContent));
    assert.ok(summary.includes('<target-file>'));
    assert.ok(summary.includes('<file-content>'));
  }
});

test('keeps hook failure and module-resolution evidence while redacting arbitrary Windows paths', () => {
  const summary = summarizeAntigravityHostError(
    'JSON hook "threadforge-task-plan-gate" failed: command failed: Cannot find module \'C:\\Users\\private name\\observer.mjs\'\nRequire stack: C:\\Users\\private name\\runner.js',
  );
  assert.match(summary, /JSON hook .* failed/);
  assert.match(summary, /Cannot find module/);
  assert.equal(summary.includes('private name'), false);
  assert.match(summary, /<path>/);
});
