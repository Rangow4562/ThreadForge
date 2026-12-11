import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
let sourceFile;
let configPath;
let aiderVersion = 'unknown';
let failure = '';
let threadforgeExportVerified = false;
let syntheticApprovalVerified = false;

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
      const remaining = maxOutputBytes - Buffer.byteLength(output);
      if (remaining > 0) output += Buffer.from(chunk).subarray(0, remaining).toString('utf8');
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

function isolatedEnvironment(tempRoot) {
  const inherited = new Map(Object.entries(process.env).map(([key, value]) => [key.toLowerCase(), value]));
  const env = {};
  for (const key of ['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'UV_CACHE_DIR', 'GOCACHE', 'GOMODCACHE', 'GOPATH', 'GOROOT']) {
    const value = inherited.get(key.toLowerCase());
    if (value !== undefined) env[key] = value;
  }
  const originalHome = os.homedir();
  const originalLocalAppData = inherited.get('localappdata') ?? path.join(originalHome, 'AppData', 'Local');
  const originalXdgCache = inherited.get('xdg_cache_home') ?? path.join(originalHome, '.cache');
  env.GOPATH ??= path.join(originalHome, 'go');
  env.GOMODCACHE ??= path.join(env.GOPATH, 'pkg', 'mod');
  env.GOCACHE ??= process.platform === 'win32'
    ? path.join(originalLocalAppData, 'go-build')
    : path.join(originalHome, '.cache', 'go-build');
  env.UV_CACHE_DIR ??= process.platform === 'win32'
    ? path.join(originalLocalAppData, 'uv', 'cache')
    : path.join(originalXdgCache, 'uv');
  const isolatedHome = path.join(tempRoot, 'home');
  Object.assign(env, {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(isolatedHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
    THREADFORGE_HOME: path.join(tempRoot, 'threadforge-home'),
    GOTELEMETRY: 'off',
    UV_OFFLINE: '1',
    NO_COLOR: '1',
    PYTHONNOUSERSITE: '1',
  });
  return env;
}

async function runThreadforge(binary, args, cwd, env, failureCode) {
  const result = await run(binary, args, cwd, env, 60_000);
  if (result.spawnFailed || result.timedOut || result.code !== 0) throw new Error(failureCode);
  try { return JSON.parse(result.output); }
  catch { throw new Error(failureCode); }
}

async function main() {
  const runner = runnerCommand();
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'threadforge-aider-procedure-smoke-'));
  workspace = path.join(tempRoot, 'project');
  await mkdir(workspace, { recursive: true });
  const env = isolatedEnvironment(tempRoot);
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const threadforgeBinary = path.join(tempRoot, process.platform === 'win32' ? 'threadforge.exe' : 'threadforge');
  const build = await run('go', ['build', '-trimpath', '-o', threadforgeBinary, './cmd/threadforge'], repositoryRoot, env, 180_000);
  if (build.spawnFailed || build.timedOut || build.code !== 0) {
    if (process.env.THREADFORGE_AIDER_SMOKE_DEBUG === '1') process.stderr.write(`${build.output}\n`);
    throw new Error('threadforge_build_failed');
  }

  const databasePath = path.join(tempRoot, 'threadforge.sqlite');
  const draftFile = path.join(tempRoot, 'procedure-draft.json');
  const validationFile = path.join(tempRoot, 'synthetic-validation.json');
  const graphID = 'aider-live-procedure';
  const draft = {
    schema_version: 'threadforge.procedure-graph.v1',
    id: graphID,
    project_id: 'aider-live-smoke',
    title: 'Aider isolated host smoke procedure',
    revision: 1,
    status: 'draft',
    applicability: {},
    nodes: [{ id: 'inspect', kind: 'trigger', instruction: `Use this fixture guidance as advisory context only. Fixture marker: ${procedureMarker}` }],
    edges: [],
    evidence: [],
  };
  const validation = {
    dataset_fingerprint: createHash('sha256').update(`synthetic-only:${procedureMarker}`).digest('hex'),
    held_out: true,
    baseline_runs: 2,
    baseline_score: 0.8,
    candidate_score: 0.8,
    noise_floor: 0,
    cost_unit: 'tokens',
    baseline_cost: 100,
    candidate_cost: 100,
    max_cost_increase: 0,
    status: 'passed',
  };
  await writeFile(draftFile, `${JSON.stringify(draft, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await writeFile(validationFile, `${JSON.stringify(validation, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const cli = (args, code) => runThreadforge(threadforgeBinary, [...args, '--db', databasePath], workspace, env, code);
  const proposed = await cli(['procedure', 'propose', '--file', draftFile, '--reason', 'isolated synthetic Aider host smoke', '--actor', 'smoke-fixture'], 'procedure_proposal_failed');
  if (proposed.id !== graphID || proposed.status !== 'draft' || proposed.revision !== 1) throw new Error('procedure_proposal_failed');
  const validated = await cli(['procedure', 'record-validation', '--id', graphID, '--expected-revision', '1', '--report', validationFile], 'procedure_validation_failed');
  if (validated.status !== 'validated' || validated.revision !== 2) throw new Error('procedure_validation_failed');
  const approved = await cli(['procedure', 'approve', '--id', graphID, '--expected-revision', '2', '--reviewer', 'smoke-reviewer', '--reason', 'synthetic fixture only', '--privacy-reviewed'], 'procedure_approval_fixture_failed');
  if (approved.status !== 'approved' || approved.revision !== 3 || approved.approval?.privacy_reviewed !== true) {
    throw new Error('procedure_approval_fixture_failed');
  }
  syntheticApprovalVerified = true;
  const exported = await cli(['procedure', 'export-skill', '--project-root', workspace, '--id', graphID, '--privacy-reviewed', '--allow-unverified-freshness'], 'procedure_export_failed');
  sourceFile = path.resolve(workspace, exported.path ?? '');
  const relativeArtifact = path.relative(workspace, sourceFile);
  const sourceBytes = await readFile(sourceFile);
  const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
  if (exported.schema_version !== 'threadforge.skill-export.v2' || exported.graph_id !== graphID ||
      exported.graph_revision !== 3 || exported.sha256 !== sha256 || exported.freshness !== 'unverified' ||
      !relativeArtifact || relativeArtifact === '..' || relativeArtifact.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeArtifact) || !exported.path.startsWith('.threadforge/skills/') ||
      !sourceBytes.toString('utf8').includes(procedureMarker)) throw new Error('procedure_export_failed');
  threadforgeExportVerified = true;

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
    syntheticApprovalVerified && threadforgeExportVerified && loopbackRequests === 1 && procedureMarkerReceived && execution.output.includes(responseMarker) &&
    sourceUnchanged && !execution.output.includes(procedureMarker);
  if (!passed) failure = execution.spawnFailed ? 'aider_start_failed' : execution.timedOut ? 'aider_timeout' : 'host_context_assertion_failed';
  return {
    schema_version: 'threadforge.aider-procedure-host-smoke.v1',
    status: passed ? 'passed' : 'failed',
    aider_version: aiderVersion,
    threadforge_export_verified: threadforgeExportVerified,
    approval_is_synthetic: syntheticApprovalVerified,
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
    threadforge_export_verified: threadforgeExportVerified,
    approval_is_synthetic: syntheticApprovalVerified,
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
    const generatedLeaf = /^threadforge-aider-procedure-smoke-[A-Za-z0-9]+$/.test(path.basename(resolvedRoot));
    const isWithinTemp = relativeRoot.length > 0 && relativeRoot !== '..' &&
      !relativeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRoot);
    if (generatedLeaf && isWithinTemp) {
      try { await rm(resolvedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }); }
      catch {
        receipt = { ...receipt, status: 'failed', failure_code: 'temp_cleanup_failed' };
      }
    }
  }
}

process.stdout.write(`${JSON.stringify(receipt)}\n`);
if (receipt.status !== 'passed') process.exitCode = 1;
