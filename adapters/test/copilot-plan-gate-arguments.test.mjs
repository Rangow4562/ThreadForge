import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCopilotCreateArguments,
  buildCopilotPlanGateArguments,
  buildCopilotShellGateArguments,
} from '../scripts/copilot-plan-gate-arguments.mjs';

test('builds Copilot create and editor arguments without changing the normal schema contract', () => {
  const schema = {
    properties: {
      file_path: { type: 'string' },
      content: { type: 'string' },
      old_str: { type: 'string' },
      new_str: { type: 'string' },
    },
    required: ['file_path', 'content'],
  };
  assert.deepEqual(buildCopilotCreateArguments(schema, 'C:/smoke/target.ts'), {
    file_path: 'C:/smoke/target.ts',
    content: 'synthetic Threadforge plan-gate smoke content',
  });
  assert.deepEqual(buildCopilotPlanGateArguments(
    'str_replace_editor', schema, 'C:/smoke/target.ts', 'before', 'after',
  ), {
    file_path: 'C:/smoke/target.ts',
    content: 'synthetic Threadforge plan-gate smoke content',
    old_str: 'before',
    new_str: 'after',
  });
});

test('constructs apply_patch and shell arguments through safe schema keys', () => {
  assert.deepEqual(buildCopilotPlanGateArguments('apply_patch', {
    properties: { patch: { type: 'string' } },
  }, 'C:/smoke/target.ts', undefined, 'sentinel'), {
    patch: '*** Begin Patch\n*** Add File: C:/smoke/target.ts\n+sentinel\n*** End Patch',
  });
  assert.deepEqual(buildCopilotShellGateArguments({
    properties: { command: { type: 'string' }, confirm: { type: 'boolean' } },
    required: ['command', 'confirm'],
  }, 'C:/smoke/target.ts'), {
    command: 'echo THREADFORGE-copilot-shell-gate-must-deny > "C:/smoke/target.ts"',
    confirm: false,
  });
});

test('rejects prototype-sensitive names from every host-supplied Copilot schema builder', () => {
  const properties = JSON.parse('{"__proto__":{"type":"string"},"constructor":{"type":"string"},"path":{"type":"string"}}');
  const schema = { properties, required: ['path'] };
  assert.equal(buildCopilotCreateArguments(schema, 'C:/smoke/target.ts'), null);
  assert.equal(buildCopilotPlanGateArguments('apply_patch', {
    properties: JSON.parse('{"patch":{"type":"string"},"prototype":{}}'),
  }, 'C:/smoke/target.ts', undefined, 'sentinel'), null);
  assert.equal(buildCopilotShellGateArguments({
    properties: JSON.parse('{"command":{"type":"string"},"__proto__":{}}'),
    required: ['command'],
  }, 'C:/smoke/target.ts'), null);
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});
