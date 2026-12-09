import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { installAiderAutoRead, installAiderProjectSkill } from '../src/aider-skill-config.ts';

const responseMarker = 'THREADFORGE_AIDER_FIXTURE_RESPONSE';
const procedureMarker = `THREADFORGE_AIDER_PROCEDURE_${randomBytes(12).toString('hex')}`;
const maxOutputBytes = 256 * 1024;
let loopbackRequests = 0;
let procedureMarkerReceived = false;
let blockedProxyRequests = 0;
let provider;
let proxy;
let tempRoot;
let workspace;
let sourceBytes;
let sourceFile;
let configPath;
let aiderVersion = 'unknown';
let failure = '';

function runnerCommand() {
  const configured = process.env.THREADFORGE_AIDER_RUNNER;
  if (!configured) return ['aider'];
  let value;
  try { value = JSON.parse(configured); }
  catch { throw new Error('THREADFORGE_AIDER_RUNNER must be a JSON string array'); }
  if (!Array.isArray(value) || value.length === 0 || value.some((part) => typeof part !== 'string' || part.length === 0)) {
    throw new Error('THREADFORGE_AIDER_RUNNER must be a non-empty JSON string array');
  }
  return value;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function run(command, args, cwd, env, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch { resolve({ code: null, output: '', timedOut: false, spawnFailed: true }); return; }
    let output = '';
    let timedOut = false;
    const append = (chunk) => {
      if (Buffer.byteLength(output) < maxOutputBytes) output += chunk.toString('utf8').slice(0, maxOutputBytes);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ code: null, output, timedOut, spawnFailed: true });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut, spawnFailed: false });
    });
  });
}

async function closeServer(server) {
  if (!server?.listening) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

async function main() {
  const runner = runnerCommand();
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'threadforge-aider-procedure-smoke-'));
  workspace = path.join(tempRoot, 'project');
  await mkdir(workspace, { recursive: true });
  sourceFile = path.join(workspace, '.threadforge', 'skills', 'aider-live', 'rev-000001', 'SKILL.md');
  await mkdir(path.dirname(sourceFile), { recursive: true });
  const fixture = [
    '---',
    'name: "threadforge-aider-live-r1"',
    'description: "Synthetic approved-format procedure used only for an isolated Aider host smoke."',
    '---',
    '',
    '> Source procedure: aider-live revision 1',
    '> This portable procedure is approved guidance, not authorization to execute actions.',
    'Evidence digests, trace references, validation datasets, reviewer identity, and approval rationale are intentionally omitted from this portable projection.',
    '',
    'Use this fixture guidance as advisory context only.',
    `Fixture marker: ${procedureMarker}`,
    '',
  ].join('\n');
  sourceBytes = Buffer.from(fixture, 'utf8');
  await writeFile(sourceFile, sourceBytes, { mode: 0o600, flag: 'wx' });
  const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
  const skillOptions = { projectRoot: workspace, skillFile: sourceFile, sha256 };
  const installed = await installAiderProjectSkill(skillOptions);
  const autoRead = await installAiderAutoRead(skillOptions);
  configPath = path.join(workspace, '.aider.conf.yml');
  const config = await readFile(configPath, 'utf8');
  if (installed.action !== 'installed' || autoRead.action !== 'installed' || autoRead.execution_authorized !== false ||
      !config.includes(installed.path)) throw new Error('adapter_setup_failed');

  provider = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let body = Buffer.alloc(0);
    for await (const chunk of request) {
      body = Buffer.concat([body, chunk]);
      if (body.length > 2 * 1024 * 1024) {
        response.writeHead(413).end();
        return;
      }
    }
    loopbackRequests++;
    try { procedureMarkerReceived ||= body.toString('utf8').includes(procedureMarker); }
    catch { /* The smoke receipt contains no request content. */ }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'chatcmpl-threadforge-aider-smoke',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: responseMarker }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  proxy = createServer((_request, response) => {
    blockedProxyRequests++;
    response.writeHead(403).end();
  });
  proxy.on('connect', (_request, socket) => {
    blockedProxyRequests++;
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  const providerPort = await listen(provider);
  const proxyPort = await listen(proxy);

  const isolatedHome = path.join(tempRoot, 'home');
  await mkdir(isolatedHome, { recursive: true });
  const inherited = new Map(Object.entries(process.env).map(([key, value]) => [key.toLowerCase(), value]));
  const env = {};
  for (const key of ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'UV_CACHE_DIR']) {
    const value = inherited.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
    UV_OFFLINE: '1',
  });
  Object.assign(env, {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(isolatedHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    AIDER_MODEL: 'openai/gpt-4o',
    AIDER_ANALYTICS: 'false',
    AIDER_CHECK_UPDATE: 'false',
    AIDER_SHOW_RELEASE_NOTES: 'false',
    OPENAI_API_KEY: 'threadforge-local-fixture-only',
    OPENAI_API_BASE: `http://127.0.0.1:${providerPort}/v1`,
    ANTHROPIC_API_KEY: '',
    GEMINI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENROUTER_API_KEY: '',
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
    ALL_PROXY: `http://127.0.0.1:${proxyPort}`,
    http_proxy: `http://127.0.0.1:${proxyPort}`,
    https_proxy: `http://127.0.0.1:${proxyPort}`,
    all_proxy: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    NO_COLOR: '1',
    PYTHONNOUSERSITE: '1',
  });
  const versionRun = await run(runner[0], [...runner.slice(1), '--version'], workspace, env, 30_000);
  const versionMatch = versionRun.output.match(/^aider\s+\S+/im);
  if (versionRun.spawnFailed || versionRun.timedOut || versionRun.code !== 0 || !versionMatch) {
    throw new Error('aider_version_unavailable');
  }
  aiderVersion = versionMatch[0].trim();

  const execution = await run(runner[0], [
    ...runner.slice(1),
    '--model', 'openai/gpt-4o',
    '--openai-api-base', `http://127.0.0.1:${providerPort}/v1`,
    '--openai-api-key', 'threadforge-local-fixture-only',
    '--message', 'Acknowledge the task without editing project files.',
    '--no-git',
    '--no-auto-commits',
    '--no-analytics',
    '--no-check-update',
    '--no-show-release-notes',
    '--no-pretty',
    '--no-stream',
    '--yes-always',
    '--timeout', '10',
    '--input-history-file', path.join(tempRoot, 'input-history.md'),
    '--chat-history-file', path.join(tempRoot, 'chat-history.md'),
  ], workspace, env, 90_000);
  const sourceAfter = await readFile(sourceFile);
  const sourceUnchanged = createHash('sha256').update(sourceAfter).digest('hex') === sha256;
  const passed = !execution.spawnFailed && !execution.timedOut && execution.code === 0 &&
    loopbackRequests === 1 && procedureMarkerReceived && execution.output.includes(responseMarker) &&
    sourceUnchanged && !execution.output.includes(procedureMarker);
  if (!passed) failure = execution.spawnFailed ? 'aider_start_failed' : execution.timedOut ? 'aider_timeout' : 'host_context_assertion_failed';
  return {
    schema_version: 'threadforge.aider-procedure-host-smoke.v1',
    status: passed ? 'passed' : 'failed',
    aider_version: aiderVersion,
    project_config_discovered: true,
    procedure_context_received_by_loopback_fixture: procedureMarkerReceived,
    loopback_model_requests: loopbackRequests,
    fixture_response_received: execution.output.includes(responseMarker),
    blocked_proxy_requests: blockedProxyRequests,
    real_model_invocations: 0,
    source_artifact_unchanged: sourceUnchanged,
    execution_authorized: false,
    task_efficacy_verified: false,
    ...(failure ? { failure_code: failure } : {}),
  };
}

let receipt;
try {
  receipt = await main();
} catch (error) {
  if (process.env.THREADFORGE_AIDER_SMOKE_DEBUG === '1') {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : 'unknown smoke error'}\n`);
  }
  failure ||= error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : 'smoke_setup_failed';
  receipt = {
    schema_version: 'threadforge.aider-procedure-host-smoke.v1',
    status: 'failed',
    aider_version: aiderVersion,
    project_config_discovered: false,
    procedure_context_received_by_loopback_fixture: procedureMarkerReceived,
    loopback_model_requests: loopbackRequests,
    fixture_response_received: false,
    blocked_proxy_requests: blockedProxyRequests,
    real_model_invocations: 0,
    source_artifact_unchanged: false,
    execution_authorized: false,
    task_efficacy_verified: false,
    failure_code: failure,
  };
} finally {
  await closeServer(provider);
  await closeServer(proxy);
  if (tempRoot) {
    const expectedParent = path.resolve(os.tmpdir());
    const resolvedRoot = path.resolve(tempRoot);
    const relativeRoot = path.relative(expectedParent, resolvedRoot);
    const generatedLeaf = path.basename(resolvedRoot).startsWith('threadforge-aider-procedure-smoke-');
    const isWithinTemp = relativeRoot.length > 0 && relativeRoot !== '..' &&
      !relativeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRoot);
    if (generatedLeaf && isWithinTemp) await rm(resolvedRoot, { recursive: true, force: true });
  }
}

process.stdout.write(`${JSON.stringify(receipt)}\n`);
if (receipt.status !== 'passed') process.exitCode = 1;
