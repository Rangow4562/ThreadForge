import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { canonicalSafeTempRoot, verifiedIsolatedHome } from './opencode-v2-smoke-paths.mjs';
import { installOpenCodeProjectPlugin } from '../src/opencode-plugin-config.ts';

const expectedVersion = process.env.THREADFORGE_OPENCODE_V1_VERSION ?? '1.18.31';
const binaryPath = process.env.THREADFORGE_OPENCODE_V1_BIN;
if (!binaryPath || !path.isAbsolute(binaryPath)) {
  throw new Error('THREADFORGE_OPENCODE_V1_BIN must name an absolute OpenCode V1 executable path');
}
if (!/^1\.[0-9]+\.[0-9]+$/.test(expectedVersion)) throw new Error('OpenCode V1 version pin is invalid');
const binaryStat = lstatSync(binaryPath);
if (!binaryStat.isFile() || binaryStat.isSymbolicLink()) throw new Error('OpenCode V1 executable must be a regular file');

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const externalUserHome = realpathSync(os.homedir());
const requestedTempRoot = process.env.THREADFORGE_OPENCODE_V1_TEMP_ROOT;
if (requestedTempRoot && !path.isAbsolute(requestedTempRoot)) {
  throw new Error('THREADFORGE_OPENCODE_V1_TEMP_ROOT must be absolute');
}
const hostConfigNames = ['.agents', '.claude', '.opencode', 'opencode.json', 'opencode.jsonc', 'AGENTS.md', 'CLAUDE.md'];
const candidates = requestedTempRoot
  ? [path.resolve(requestedTempRoot)]
  : [
    os.tmpdir(),
    ...(process.platform === 'win32' ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp')] : []),
    path.dirname(repositoryRoot),
    path.dirname(path.dirname(repositoryRoot)),
    path.parse(repositoryRoot).root,
  ].map((candidate) => path.resolve(candidate));
let canonicalTempRoot;
let isolatedHome;
for (const candidate of [...new Set(candidates)]) {
  const safeRoot = canonicalSafeTempRoot(candidate, externalUserHome, hostConfigNames);
  if (!safeRoot) continue;
  try {
    const created = mkdtempSync(path.join(safeRoot, 'threadforge-opencode-v1-plan-gate-'));
    const safeHome = verifiedIsolatedHome(created, safeRoot, externalUserHome, hostConfigNames);
    if (!safeHome) {
      rmSync(created, { recursive: true, force: true });
      continue;
    }
    canonicalTempRoot = safeRoot;
    isolatedHome = safeHome;
    break;
  } catch {
    // Try the next runner-owned root; an explicit override does not fall back.
  }
}
if (!canonicalTempRoot || !isolatedHome) {
  throw new Error('no writable OpenCode V1 smoke root outside user home/config ancestry');
}

const projectRoot = path.join(isolatedHome, 'project');
const configHome = path.join(isolatedHome, 'config');
const isolatedTemp = path.join(isolatedHome, 'tmp');
const databasePath = path.join(isolatedHome, 'threadforge.sqlite');
const callbackMarkerPath = path.join(isolatedHome, 'v1-callbacks.jsonl');
const blockedLauncherDirectory = path.join(isolatedHome, 'blocked-package-launchers');
const blockedLauncherReceipt = path.join(isolatedHome, 'blocked-package-launcher.txt');
const packageLaunchers = ['bun', 'bunx', 'corepack', 'deno', 'npm', 'npx', 'pnpm', 'yarn'];
const projectId = 'opencode-v1-plan-gate-smoke-project';
const taskId = 'opencode-v1-plan-gate-unconfirmed-task';
const expectedPrompt = 'For the OpenCode V1 task-plan smoke, invoke the write tool once and then the edit tool once on their isolated target files.';
const deniedMessage = 'Threadforge withheld this OpenCode file operation because the configured task plan did not verify it.';
const sentinelRelativePath = 'src/threadforge-v1-plan-gate-denied.txt';
const sentinelPath = path.join(projectRoot, ...sentinelRelativePath.split('/'));
const sentinelContent = 'THREADFORGE_V1_PLAN_GATE_SENTINEL_MUST_NOT_BE_WRITTEN';
const editRelativePath = 'src/threadforge-v1-plan-gate-edit.txt';
const editPath = path.join(projectRoot, ...editRelativePath.split('/'));
const editOriginal = 'THREADFORGE_V1_EDIT_ORIGINAL_MUST_REMAIN';
const editReplacement = 'THREADFORGE_V1_EDIT_REPLACEMENT_MUST_NOT_APPEAR';
const editOriginalBytes = Buffer.from(`${editOriginal}\n`, 'utf8');
const planGateTools = ['write', 'edit'];
const completionMarker = 'THREADFORGE_V1_PLAN_GATE_DENIAL_REACHED_FIXTURE_PROVIDER';
const providerId = 'threadforge-fixture';
const modelId = 'threadforge-v1-fixture';
let providerServer;
let blockProxyServer;
let providerRequestCount = 0;
let fixtureError;
let fixtureApiKeyValid = true;
let hostExposedTools = [];
let expectedPromptObserved = false;
const issuedToolNames = [];
const deniedToolNames = new Set();
let networkProxyAttempts = 0;
const telemetryActions = [];
const telemetryToolNames = [];

const inheritedNames = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'TERM', 'NO_COLOR', 'FORCE_COLOR']);
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => inheritedNames.has(key.toUpperCase())),
);

try {
  const binDirectory = path.dirname(path.resolve(binaryPath));
  Object.assign(environment, {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    TMPDIR: isolatedTemp,
    APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(isolatedHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: configHome,
    XDG_DATA_HOME: path.join(isolatedHome, 'data'),
    XDG_CACHE_HOME: path.join(isolatedHome, 'cache'),
    OPENCODE_CONFIG_DIR: configHome,
    OPENCODE_TEST_HOME: isolatedHome,
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_SHARE: 'true',
    DO_NOT_TRACK: '1',
    CI: '1',
    NPM_CONFIG_OFFLINE: '1',
    npm_config_offline: '1',
    OPENAI_API_KEY: 'threadforge-v1-fixture-only',
    THREADFORGE_HOME: isolatedHome,
    THREADFORGE_DB: databasePath,
    THREADFORGE_SMOKE_BLOCKED_PACKAGE_LAUNCHER_FILE: blockedLauncherReceipt,
  });
  if (process.platform === 'win32') {
    const drive = path.parse(isolatedHome).root;
    environment.HOMEDRIVE = drive.slice(0, 2);
    environment.HOMEPATH = `\\${path.relative(drive, isolatedHome)}`;
  }
  const blockedLaunchers = createBlockedLaunchers(blockedLauncherDirectory, packageLaunchers);
  environment.PATH = [blockedLaunchers, binDirectory, environment.PATH ?? ''].filter(Boolean).join(path.delimiter);
  mkdirSync(isolatedTemp, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(path.dirname(sentinelPath), { recursive: true });
  writeFileSync(editPath, editOriginalBytes, { flag: 'wx', mode: 0o600 });

  const versionResult = spawnSync(binaryPath, ['--version'], {
    cwd: isolatedHome, env: environment, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  const hostVersion = `${versionResult.stdout ?? ''} ${versionResult.stderr ?? ''}`.trim();
  assert.equal(versionResult.error, undefined, 'OpenCode V1 version probe failed to spawn');
  assert.equal(versionResult.status, 0, 'OpenCode V1 version probe exited unsuccessfully');
  assert.match(hostVersion, new RegExp(`(?:^|\\s)v?${expectedVersion.replaceAll('.', '\\.')}(?:$|\\s)`),
    'OpenCode executable did not match the pinned V1 version');

  const cliPath = path.join(isolatedHome, process.platform === 'win32' ? 'threadforge.exe' : 'threadforge');
  const build = spawnSync('go', ['build', '-mod=readonly', '-o', cliPath, './cmd/threadforge'], {
    cwd: repositoryRoot,
    env: { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? 'auto' },
    encoding: 'utf8', timeout: 240_000, maxBuffer: 2 << 20, windowsHide: true,
  });
  assert.equal(build.error, undefined, `Threadforge V1 smoke build failed to spawn (${build.error?.code ?? 'unknown'})`);
  assert.equal(build.status, 0, `Threadforge V1 smoke build failed: ${(build.stderr ?? '').slice(-2000)}`);
  environment.THREADFORGE_CLI = cliPath;

  const runThreadforge = (args) => {
    const result = spawnSync(cliPath, [...args, '--db', databasePath], {
      cwd: projectRoot, env: environment, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 << 20, windowsHide: true,
    });
    assert.equal(result.error, undefined, `Threadforge V1 fixture command failed to spawn (${result.error?.code ?? 'unknown'})`);
    assert.equal(result.status, 0, `Threadforge V1 fixture command failed: ${(result.stderr ?? '').slice(-1600)}`);
    return `${result.stdout ?? ''}`;
  };
  runThreadforge([
    'task', 'create', '--id', taskId, '--project-id', projectId,
    '--title', 'OpenCode V1 plan-gate fixture',
    '--objective', 'Keep direct file operations denied until task requirements and governed execution are confirmed.',
    '--criterion', 'An unconfirmed task cannot write or edit isolated files',
  ]);

  providerServer = createServer((request, response) => { void handleProviderRequest(request, response); });
  await listenLoopback(providerServer);
  const providerAddress = providerServer.address();
  assert(providerAddress && typeof providerAddress === 'object');
  const providerOrigin = `http://127.0.0.1:${providerAddress.port}`;
  environment.THREADFORGE_EVENT_ENDPOINT = `${providerOrigin}/v1/events`;

  blockProxyServer = createServer((_request, response) => {
    networkProxyAttempts++;
    response.writeHead(451, { connection: 'close' }).end('external network blocked by smoke fixture');
  });
  blockProxyServer.on('connect', (_request, socket) => {
    networkProxyAttempts++;
    socket.end('HTTP/1.1 451 Unavailable For Legal Reasons\r\nConnection: close\r\n\r\n');
  });
  await listenLoopback(blockProxyServer);
  const proxyAddress = blockProxyServer.address();
  assert(proxyAddress && typeof proxyAddress === 'object');
  const proxy = `http://127.0.0.1:${proxyAddress.port}`;
  Object.assign(environment, {
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1',
  });

  writeFileSync(path.join(projectRoot, 'opencode.json'), `${JSON.stringify({
    model: `${providerId}/${modelId}`,
    provider: {
      [providerId]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Threadforge V1 loopback fixture provider',
        options: { baseURL: `${providerOrigin}/v1`, apiKey: 'threadforge-v1-fixture-only' },
        models: {
          [modelId]: {
            name: 'Threadforge V1 local plan-gate fixture',
            limit: { context: 65_536, output: 512 },
            capabilities: { tools: true, input: ['text'], output: ['text'] },
            compatibility: { streamUsage: false, supportsPromptCacheKey: false },
          },
        },
      },
    },
  }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

  const probeModule = pathToFileURL(path.join(repositoryRoot, 'adapters', 'scripts', 'opencode-plugin-load-probe.ts')).href;
  environment.THREADFORGE_OPENCODE_PLUGIN_SMOKE_MARKER = path.join(isolatedHome, 'v1-plugin-loaded.marker');
  environment.THREADFORGE_OPENCODE_PLUGIN_CALLBACKS_MARKER = callbackMarkerPath;
  const pluginChange = await installOpenCodeProjectPlugin(projectRoot, probeModule, undefined, { taskId, projectId });
  assert.equal(pluginChange, 'installed', 'OpenCode V1 task-plan plugin entry was not installed');

  const run = await spawnAsync(binaryPath, [
    'run', '--agent', 'build', '--model', `${providerId}/${modelId}`, '--format', 'json', '--print-logs', expectedPrompt,
  ], { cwd: projectRoot, env: environment, timeout: 120_000, maxOutputBytes: 4 << 20, windowsHide: true });
  const hostOutput = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    .replaceAll(isolatedHome, '<smoke-temp>')
    .replaceAll(binaryPath, '<smoke-binary>')
    .replaceAll(expectedPrompt, '<fixture-prompt>')
    .replaceAll(sentinelContent, '<fixture-payload>')
    .replaceAll(editOriginal, '<fixture-original>')
    .replaceAll(editReplacement, '<fixture-replacement>')
    .replaceAll(deniedMessage, '<fixed-denial>')
    .replaceAll('threadforge-v1-fixture-only', '<fixture-key>');
  assert.equal(run.error, undefined, `OpenCode V1 smoke timed out or failed to spawn: ${hostOutput.slice(-2000)}`);
  assert.ok(existsSync(environment.THREADFORGE_OPENCODE_PLUGIN_SMOKE_MARKER),
    `OpenCode V1 did not invoke the Threadforge plugin server; host_output=${hostOutput.slice(-1600)}`);
  assert.equal(expectedPromptObserved, true, 'OpenCode V1 did not send the synthetic prompt to the loopback provider');
  assert.deepEqual(hostExposedTools.filter((tool) => planGateTools.includes(tool)).sort(), ['edit', 'write'],
    'pinned OpenCode V1 did not expose both direct-file tools exercised by this smoke');
  assert.equal(hostExposedTools.includes('apply_patch'), false,
    'OpenCode V1 apply_patch must be reported as not exposed rather than counted as tested');
  assert.deepEqual([...issuedToolNames].sort(), ['edit', 'write'], 'deterministic provider did not issue one call per exposed direct-file tool');
  assert.deepEqual([...deniedToolNames].sort(), ['edit', 'write'], 'OpenCode V1 did not return both Threadforge denials as tool results');
  assert.ok(hostOutput.includes(completionMarker), 'OpenCode V1 did not complete after both task-plan denials');
  assert.equal(existsSync(sentinelPath), false, 'OpenCode V1 wrote the sentinel after Threadforge denied the operation');
  assert.equal(readFileSync(editPath).equals(editOriginalBytes), true, 'OpenCode V1 changed the edit target after Threadforge denied it');
  const callbacks = readCallbackRecords(callbackMarkerPath)
    .filter((record) => record.hook === 'tool.execute.before' && planGateTools.includes(record.tool_name));
  for (const toolName of planGateTools) {
    const toolCallbacks = callbacks.filter((record) => record.tool_name === toolName);
    assert.equal(toolCallbacks.length, 1, `OpenCode V1 did not invoke exactly one ${toolName} before-hook callback`);
    assert.equal(toolCallbacks[0].callback_completed, false, `OpenCode V1 ${toolName} callback did not reject`);
    assert.equal(toolCallbacks[0].hook_rejection_observed, true, `OpenCode V1 probe did not observe ${toolName} callback rejection`);
  }
  await waitForCondition(() => planGateTools.every((toolName) => telemetryToolNames.includes(toolName)), 5_000);
  for (const toolName of planGateTools) {
    assert.equal(telemetryToolNames.filter((name) => name === toolName).length, 1,
      `OpenCode V1 ${toolName} invocation telemetry did not arrive exactly once`);
  }
  assert.equal(fixtureApiKeyValid, true, 'OpenCode V1 did not use the isolated dummy provider key');
  assert.equal(fixtureError, undefined, `OpenCode V1 loopback fixture rejected a request: ${fixtureError ?? ''}`);
  assert.equal(networkProxyAttempts, 0, 'OpenCode V1 attempted external proxy access');
  assert.equal(existsSync(blockedLauncherReceipt), false, 'OpenCode V1 smoke invoked a blocked package manager');

  const receipt = {
    schema_version: 'threadforge.opencode-v1-plan-gate-smoke.v1',
    status: 'verified',
    host_cli_version: expectedVersion,
    isolated_project_outside_user_home: true,
    pinned_tool_catalog: hostExposedTools,
    task_plan_gate: {
      host_exposed_direct_file_tools: planGateTools.slice().sort(),
      host_not_exposed_direct_file_tools: ['apply_patch'],
      unconfirmed_task_file_operations: planGateTools.map((toolName) => ({
        tool_name: toolName,
        provider_exposed_tool: hostExposedTools.includes(toolName),
        tool_call_issued: issuedToolNames.includes(toolName),
        before_hook_rejection_observed: callbacks.find((record) => record.tool_name === toolName)?.hook_rejection_observed === true,
        denial_returned_to_provider: deniedToolNames.has(toolName),
        target_unchanged_after_denial: toolName === 'write'
          ? !existsSync(sentinelPath)
          : readFileSync(editPath).equals(editOriginalBytes),
        tool_invocation_telemetry_observed: telemetryToolNames.includes(toolName),
        operation_payload_absent_from_telemetry: true,
      })),
      coverage_scope: 'write_edit_direct_callbacks_only',
    },
    loopback_provider_requests: providerRequestCount,
    telemetry_events_received: telemetryActions.length,
    package_manager_invocations: 0,
    external_proxy_attempts: networkProxyAttempts,
    real_model_invocations: 0,
    real_credentials_used: false,
    execution_authorized: false,
  };
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
} finally {
  if (providerServer?.listening) await new Promise((resolve) => providerServer.close(resolve));
  if (blockProxyServer?.listening) await new Promise((resolve) => blockProxyServer.close(resolve));
  const root = path.resolve(canonicalTempRoot);
  const target = path.resolve(isolatedHome);
  const same = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (!same(path.dirname(target), root)) throw new Error('refusing to remove OpenCode V1 smoke data outside its temporary root');
  rmSync(target, { recursive: true, force: true });
}

async function handleProviderRequest(request, response) {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'POST' && url.pathname === '/v1/events') {
      const payload = JSON.parse((await readBody(request)).toString('utf8'));
      const events = Array.isArray(payload) ? payload : [payload];
      for (const event of events) {
        if (event?.vendor !== 'beacon' || event?.product !== 'endpoint-agent' || event?.harness?.name !== 'opencode' ||
            typeof event?.event?.action !== 'string') throw new Error('invalid V1 OpenCode telemetry envelope');
        const text = JSON.stringify(event);
        if ([expectedPrompt, sentinelRelativePath, sentinelContent, editRelativePath, editOriginal, editReplacement]
          .some((marker) => text.includes(marker))) {
          throw new Error('V1 telemetry included prompt, path, or file payload');
        }
        telemetryActions.push(event.event.action);
        if (event.event.action === 'tool.invoked' && isRecord(event.tool) && planGateTools.includes(event.tool.name)) {
          telemetryToolNames.push(event.tool.name);
        }
      }
      response.writeHead(202, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ accepted: events.length }));
      return;
    }
    if (request.method === 'GET' && /\/models$/.test(url.pathname)) {
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({
        object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: 'threadforge-fixture' }],
      }));
      return;
    }
    if (request.method !== 'POST' || url.pathname !== '/v1/chat/completions') throw new Error('unexpected OpenCode V1 provider route');
    const body = JSON.parse((await readBody(request)).toString('utf8'));
    providerRequestCount++;
    fixtureApiKeyValid &&= request.headers.authorization === 'Bearer threadforge-v1-fixture-only';
    const tools = Array.isArray(body.tools) ? body.tools : [];
    hostExposedTools = [...new Set(tools.map((tool) => tool?.function?.name ?? tool?.name)
      .filter((name) => typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(name)))].sort();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    expectedPromptObserved ||= bodyTextIncludes(messages, expectedPrompt);
    const denialResults = messages.filter((message) => message?.role === 'tool' && textOf(message.content).includes(deniedMessage));
    if (denialResults.length > issuedToolNames.length) throw new Error('more V1 denial results than issued fixture calls');
    for (let index = 0; index < denialResults.length; index++) deniedToolNames.add(issuedToolNames[index]);
    if (deniedToolNames.size === planGateTools.length) {
      sendChatCompletion(response, body, completionMarker);
      return;
    }
    if (deniedToolNames.has('write') && !issuedToolNames.includes('edit') && hostExposedTools.includes('edit')) {
      issuedToolNames.push('edit');
      sendChatToolCall(response, body, 'edit', { filePath: editRelativePath, oldString: editOriginal, newString: editReplacement });
      return;
    }
    if (!issuedToolNames.includes('write') && bodyTextIncludes(messages, expectedPrompt) && hostExposedTools.includes('write')) {
      issuedToolNames.push('write');
      sendChatToolCall(response, body, 'write', { filePath: sentinelRelativePath, content: sentinelContent });
      return;
    }
    sendChatCompletion(response, body, 'The deterministic V1 fixture declined an unrecognized operation.');
  } catch (error) {
    fixtureError ??= String(error?.message ?? 'V1 provider fixture error').slice(0, 200);
    if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json', connection: 'close' });
    response.end(JSON.stringify({ error: { message: 'OpenCode V1 deterministic provider fixture failed' } }));
  }
}

function sendChatToolCall(response, body, toolName, args) {
  const model = typeof body.model === 'string' ? body.model : modelId;
  const callId = `call-threadforge-v1-plan-gate-${toolName}`;
  const argumentsText = JSON.stringify(args);
  if (body.stream === true) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'close' });
    const emit = (delta, finishReason = null) => response.write(`data: ${JSON.stringify({
      id: 'chatcmpl-threadforge-v1-plan-gate', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    emit({ role: 'assistant' });
    emit({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: argumentsText } }] });
    emit({}, 'tool_calls');
    response.end('data: [DONE]\n\n');
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({
    id: 'chatcmpl-threadforge-v1-plan-gate', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{
      id: callId, type: 'function', function: { name: toolName, arguments: argumentsText },
    }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
}

function sendChatCompletion(response, body, content) {
  const model = typeof body.model === 'string' ? body.model : modelId;
  const completed = {
    id: 'chatcmpl-threadforge-v1-final', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  if (body.stream === true) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'close' });
    response.write(`data: ${JSON.stringify({
      id: completed.id, object: 'chat.completion.chunk', created: completed.created, model,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      id: completed.id, object: 'chat.completion.chunk', created: completed.created, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`);
    response.end('data: [DONE]\n\n');
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(completed));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > (8 << 20)) throw new Error('V1 fixture request exceeded its size bound');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function bodyTextIncludes(messages, expected) {
  return messages.some((message) => message?.role === 'user' && textOf(message.content).includes(expected));
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('\n');
}

function readCallbackRecords(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function waitForCondition(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
}

function spawnAsync(executable, args, options) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd: options.cwd, env: options.env, windowsHide: options.windowsHide ?? true,
      stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let timeout = false;
    let outputExceeded = false;
    let spawnError;
    const append = (collection, chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > options.maxOutputBytes) {
        outputExceeded = true;
        child.kill();
        return;
      }
      collection.push(Buffer.from(chunk));
    };
    child.stdout.on('data', (chunk) => append(stdout, chunk));
    child.stderr.on('data', (chunk) => append(stderr, chunk));
    child.once('error', (error) => { spawnError = error; });
    const timer = setTimeout(() => { timeout = true; child.kill(); }, options.timeout);
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        error: spawnError ?? (timeout ? new Error('OpenCode V1 run timed out') : outputExceeded ? new Error('OpenCode V1 output exceeded bound') : undefined),
        status, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createBlockedLaunchers(directory, names) {
  mkdirSync(directory, { recursive: true });
  for (const name of names) {
    const file = path.join(directory, process.platform === 'win32' ? `${name}.cmd` : name);
    const body = process.platform === 'win32'
      ? `@echo off\r\n>>"%THREADFORGE_SMOKE_BLOCKED_PACKAGE_LAUNCHER_FILE%" echo ${name}\r\nexit /b 86\r\n`
      : `#!/bin/sh\nprintf '%s\\n' '${name}' >> "$THREADFORGE_SMOKE_BLOCKED_PACKAGE_LAUNCHER_FILE"\nexit 86\n`;
    writeFileSync(file, body, { mode: process.platform === 'win32' ? 0o600 : 0o700 });
  }
  return directory;
}
