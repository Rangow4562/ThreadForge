import assert from 'node:assert/strict';
import test from 'node:test';
import { makeProcedureCall } from '../scripts/command-code-mcp-smoke.mjs';

test('Command Code procedure call includes applicability paths for direct MCP tools', () => {
  const tools = [{
    name: 'threadforge_procedure_get',
    schema: { properties: { procedure_id: {}, paths: {} } },
  }];

  assert.deepEqual(makeProcedureCall(tools, 'approved-procedure', ['src/app.ts']), {
    functionName: 'threadforge_procedure_get',
    arguments: { procedure_id: 'approved-procedure', paths: ['src/app.ts'] },
  });
});

test('Command Code generic MCP wrapper nests applicability paths in tool arguments', () => {
  const tools = [{
    name: 'call_mcp_tool',
    schema: { properties: { ServerName: {}, ToolName: {}, Arguments: {} } },
  }];

  assert.deepEqual(makeProcedureCall(tools, 'approved-procedure', ['src/app.ts']), {
    functionName: 'call_mcp_tool',
    arguments: {
      ServerName: 'threadforge',
      ToolName: 'threadforge_procedure_get',
      Arguments: { procedure_id: 'approved-procedure', paths: ['src/app.ts'] },
    },
  });
});

test('Command Code generic MCP schema property names stay data and cannot alter object prototypes', () => {
  const properties = Object.fromEntries([
    ['__proto__', {}],
    ['constructor', {}],
    ['ServerName', {}],
    ['ToolName', {}],
    ['Arguments', {}],
  ]);
  const tools = [{
    name: 'call_mcp_tool',
    schema: { properties },
  }];

  const result = makeProcedureCall(tools, 'approved-procedure');

  assert.deepEqual(result, {
    functionName: 'call_mcp_tool',
    arguments: {
      ServerName: 'threadforge',
      ToolName: 'threadforge_procedure_get',
      Arguments: { procedure_id: 'approved-procedure' },
    },
  });
  assert.equal(Object.getPrototypeOf(result.arguments), Object.prototype);
  assert.equal(Object.hasOwn(result.arguments, '__proto__'), false);
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

test('Command Code procedure call leaves unscoped paths absent when no context is supplied', () => {
  const tools = [{
    name: 'threadforge_procedure_get',
    schema: { properties: { procedure_id: {}, paths: {} } },
  }];

  assert.deepEqual(makeProcedureCall(tools, 'approved-procedure'), {
    functionName: 'threadforge_procedure_get',
    arguments: { procedure_id: 'approved-procedure' },
  });
});
