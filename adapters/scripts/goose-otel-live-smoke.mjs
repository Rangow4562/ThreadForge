import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGooseOtelStatus, validateGooseOtelStatus } from '../src/goose-otel.ts';
import { scanLocalOtelEventLog } from '../src/local-otel-status.ts';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const adapterCli = path.join(repositoryRoot, 'adapters', 'src', 'cli.ts');
const smokeRoot = mkdtempSync(path.join(tmpdir(), 'threadforge-goose-otel-smoke-'));
const syntheticReply = 'THREADFORGE_GOOSE_OTEL_SMOKE_OK';
const smokeArgs = process.argv.slice(2);
const consent = smokeArgs.includes('--allow-content-capture');
const gooseBinIndex = smokeArgs.indexOf('--goose-bin');
const gooseBin = gooseBinIndex >= 0 ? smokeArgs[gooseBinIndex + 1] : process.env.THREADFORGE_GOOSE_BIN;
let phase = 'arguments';
let threadforgeProcess;
let providerServer;
let providerChatRequests = 0;
let installVerified = false;
let updateVerified = false;
let configLoadVerified = false;
let telemetryDeliveryVerified = false;
let gooseResponseVerified = false;
let uninstallVerified = false;
let gooseVersion = 'unknown';
let otlpEventCount = 0;

function failIf(condition, message) {
  if (condition) throw new Error(message);
}

function requireAbsoluteRegularFile(filePath, label) {
  failIf(typeof filePath !== 'string' || !path.isAbsolute(filePath), `${label} must be an absolute path`);
  const info = lstatSync(filePath);
  failIf(info.isSymbolicLink() || !info.isFile(), `${label} must be a regular non-symlink file`);
}

function runChild(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    const child = spawn(executable, args, {
      cwd: options.cwd ?? repositoryRoot,
      env: options.env ?? isolatedEnvironment,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (options.captureStdout && stdoutBytes <= 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (options.captureStderr && stderrBytes <= 16 * 1024) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? 30_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr, stdoutBytes, stderrBytes });
    });
  });
}

function safeInheritedEnvironment() {
  const allowed = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
    'LANG', 'LC_ALL', 'TERM', 'NO_COLOR', 'FORCE_COLOR',
  ]);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase())));
}

const isolatedEnvironment = safeInheritedEnvironment();
const goHome = process.env.USERPROFILE ?? process.env.HOME ?? smokeRoot;
const goEnvironment = {
  ...safeInheritedEnvironment(),
  HOME: goHome,
  USERPROFILE: goHome,
  LOCALAPPDATA: process.env.LOCALAPPDATA ?? path.join(goHome, 'AppData', 'Local'),
  GOPROXY: 'off',
  GOTOOLCHAIN: 'auto',
};
const appData = path.join(smokeRoot, 'AppData', 'Roaming');
const localAppData = path.join(smokeRoot, 'AppData', 'Local');
const configPath = process.platform === 'win32'
  ? path.join(appData, 'Block', 'goose', 'config', 'config.yaml')
  : path.join(smokeRoot, '.config', 'goose', 'config.yaml');
const databasePath = path.join(smokeRoot, 'threadforge.sqlite');
const tracePath = path.join(smokeRoot, 'events.jsonl');
const threadforgeBin = path.join(smokeRoot, process.platform === 'win32' ? 'threadforge.exe' : 'threadforge');
const gooseHomeEnvironment = {
  ...isolatedEnvironment,
  HOME: smokeRoot,
  USERPROFILE: smokeRoot,
  APPDATA: appData,
  LOCALAPPDATA: localAppData,
  XDG_CONFIG_HOME: path.join(smokeRoot, '.config'),
  XDG_DATA_HOME: path.join(smokeRoot, '.local', 'share'),
  XDG_CACHE_HOME: path.join(smokeRoot, '.cache'),
  GOOSE_TELEMETRY_ENABLED: 'false',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  OTEL_SERVICE_NAME: 'goose',
  OTEL_RESOURCE_ATTRIBUTES: 'service.name=goose',
  OTEL_BSP_SCHEDULE_DELAY: '100',
  GOOSE_PROVIDER: 'openai',
  GOOSE_MODEL: 'gpt-4o-mini',
  OPENAI_API_KEY: 'threadforge-synthetic-test-key',
};

async function allocateLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function readJsonRequest(request, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function openAIProvider(port) {
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model', owned_by: 'threadforge-smoke' }] }));
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        request.resume();
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"error":{"message":"unsupported local smoke route"}}');
        return;
      }
      const body = await readJsonRequest(request);
      providerChatRequests += 1;
      const model = typeof body.model === 'string' ? body.model : 'gpt-4o-mini';
      response.writeHead(200, {
        'content-type': body.stream === true ? 'text/event-stream' : 'application/json',
        'cache-control': 'no-cache',
        'connection': 'close',
      });
      if (body.stream === true) {
        const base = { id: 'chatcmpl-threadforge-smoke', object: 'chat.completion.chunk', created: 1_800_000_000, model };
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: syntheticReply }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        response.end('data: [DONE]\n\n');
      } else {
        response.end(JSON.stringify({
          id: 'chatcmpl-threadforge-smoke', object: 'chat.completion', created: 1_800_000_000, model,
          choices: [{ index: 0, message: { role: 'assistant', content: syntheticReply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
    } catch {
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"invalid local smoke request"}}');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function runAdapter(action, endpoint, timeoutMs) {
  const args = [adapterCli, 'goose', 'otel', action, '--config-path', configPath];
  if (action !== 'uninstall') {
    args.push('--endpoint', endpoint, '--allow-content-capture');
    if (timeoutMs !== undefined) args.push('--timeout-ms', String(timeoutMs));
  }
  const result = await runChild(process.execPath, ['--experimental-strip-types', ...args], {
    env: gooseHomeEnvironment,
    timeoutMs: 30_000,
    captureStdout: true,
  });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  return JSON.parse(result.stdout.trim());
}

async function waitForHealth(url, processHandle) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) throw new Error('collector exited before health check');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // Retry until the local listener starts or the bounded deadline expires.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('collector health timeout');
}

async function waitForGooseEvent(url, processHandle) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (!response.ok) throw new Error('health unavailable');
      const scan = await scanLocalOtelEventLog(tracePath, 'goose');
      if (scan.observed_events > 0 && scan.last_event_observed) return scan.observed_events;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A partial final JSONL write is expected while the collector is appending.
      }
    }
    if (processHandle.exitCode !== null && providerChatRequests === 0) throw new Error('Goose did not call local provider');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('no normalized Goose OTLP event observed');
}

async function closeServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function main() {
  for (let index = 0; index < smokeArgs.length; index += 1) {
    if (smokeArgs[index] === '--allow-content-capture') continue;
    if (smokeArgs[index] === '--goose-bin' && index + 1 < smokeArgs.length) {
      index += 1;
      continue;
    }
    throw new Error('unsupported smoke argument');
  }
  assert(consent, 'explicit --allow-content-capture acknowledgement is required');
  assert(gooseBin, 'pass --goose-bin <absolute-path> or THREADFORGE_GOOSE_BIN');
  requireAbsoluteRegularFile(gooseBin, 'Goose binary');

  phase = 'goose_version';
  const versionResult = await runChild(gooseBin, ['--version'], { env: gooseHomeEnvironment, timeoutMs: 20_000, captureStdout: true });
  assert.equal(versionResult.code, 0);
  gooseVersion = versionResult.stdout.trim().slice(0, 80);
  assert.match(gooseVersion, /\b\d+\.\d+\.\d+\b/u);

  phase = 'build';
  const build = await runChild(process.env.GO_EXE ?? 'go', ['build', '-o', threadforgeBin, './cmd/threadforge'], {
    env: goEnvironment,
    timeoutMs: 180_000,
    captureStderr: true,
  });
  if (build.code !== 0) {
    const details = build.stderr.trim().split(/\r?\n/u).filter(Boolean).slice(0, 4).join(' | ')
      .replaceAll(repositoryRoot, '<repo>')
      .replaceAll(smokeRoot, '<temp>')
      .replaceAll(goHome, '<home>')
      .slice(0, 2_000);
    throw Object.assign(new Error('Go build failed'), { safeDetails: details || `exit=${build.code}; stderr_bytes=${build.stderrBytes}` });
  }
  assert.equal(build.timedOut, false);
  assert(existsSync(threadforgeBin));

  phase = 'listeners';
  const providerPort = await allocateLoopbackPort();
  const receiverPort = await allocateLoopbackPort();
  providerServer = await openAIProvider(providerPort);
  const receiverEndpoint = `http://127.0.0.1:${receiverPort}`;
  const threadforgeArgs = [
    'serve', '-listen', `127.0.0.1:${receiverPort}`, '-grpc-listen', '',
    '-db', databasePath, '-traces', tracePath, '-project-root', smokeRoot,
  ];
  threadforgeProcess = spawn(threadforgeBin, threadforgeArgs, {
    cwd: repositoryRoot,
    env: { ...gooseHomeEnvironment, THREADFORGE_HOME: smokeRoot },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  threadforgeProcess.stdout?.resume();
  threadforgeProcess.stderr?.resume();
  await waitForHealth(`${receiverEndpoint}/healthz`, threadforgeProcess);

  phase = 'install';
  const installed = await runAdapter('install', receiverEndpoint, 10_000);
  assert.equal(installed.result, 'installed');
  installVerified = true;

  phase = 'update';
  const updated = await runAdapter('update', receiverEndpoint, 20_000);
  assert.equal(updated.result, 'updated');
  updateVerified = true;

  phase = 'config_load';
  const info = await runChild(gooseBin, ['info', '--verbose'], {
    env: gooseHomeEnvironment,
    timeoutMs: 30_000,
    captureStdout: true,
  });
  if (info.code !== 0) {
    throw Object.assign(new Error('Goose config inspection failed'), {
      safeDetails: `goose_info_exit=${info.code}; stdout_bytes=${info.stdoutBytes}; stderr_bytes=${info.stderrBytes}`,
    });
  }
  const endpointLoaded = info.stdout.includes(receiverEndpoint);
  const timeoutLoaded = /otel_exporter_otlp_timeout:\s*20000/u.test(info.stdout);
  if (!endpointLoaded || !timeoutLoaded) {
    throw Object.assign(new Error('Goose did not report managed OTLP settings'), {
      safeDetails: `endpoint_loaded=${endpointLoaded}; timeout_loaded=${timeoutLoaded}; stdout_bytes=${info.stdoutBytes}`,
    });
  }
  configLoadVerified = true;

  phase = 'provider';
  const baseUrl = `http://127.0.0.1:${providerPort}/v1`;
  const gooseEnvironment = {
    ...gooseHomeEnvironment,
    OPENAI_BASE_URL: baseUrl,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  };
  phase = 'goose_run';
  const gooseRun = await runChild(gooseBin, [
    'run', '--text', 'Reply with the exact marker THREADFORGE_GOOSE_OTEL_SMOKE_OK. Do not use tools.',
    '--provider', 'openai', '--model', 'gpt-4o-mini', '--max-turns', '1', '--no-profile', '--no-session', '--quiet',
  ], { env: gooseEnvironment, timeoutMs: 90_000, captureStdout: true });
  if (gooseRun.code !== 0 || gooseRun.timedOut) {
    throw Object.assign(new Error('Goose local provider run failed'), {
      safeDetails: `goose_exit=${gooseRun.code}; timed_out=${gooseRun.timedOut}; provider_requests=${providerChatRequests}; stdout_bytes=${gooseRun.stdoutBytes}; stderr_bytes=${gooseRun.stderrBytes}`,
    });
  }
  assert(providerChatRequests >= 1);
  gooseResponseVerified = gooseRun.stdoutBytes <= 256 * 1024 && gooseRun.stdout.trim() === syntheticReply;
  if (!gooseResponseVerified) {
    throw Object.assign(new Error('Goose did not return the deterministic local provider reply'), {
      safeDetails: `response_verified=${gooseResponseVerified}; stdout_bytes=${gooseRun.stdoutBytes}; provider_requests=${providerChatRequests}`,
    });
  }

  phase = 'telemetry_wait';
  otlpEventCount = await waitForGooseEvent(`${receiverEndpoint}/healthz`, threadforgeProcess);

  phase = 'validation';
  const status = await getGooseOtelStatus({
    configPath,
    logPath: tracePath,
    homeDir: smokeRoot,
    platform: process.platform,
    env: gooseHomeEnvironment,
  });
  const validation = validateGooseOtelStatus(status, 2 * 60_000);
  assert.equal(validation.valid, true);
  assert(status.telemetry.observed_events >= 1);
  telemetryDeliveryVerified = true;

  phase = 'uninstall';
  const uninstalled = await runAdapter('uninstall', receiverEndpoint);
  assert.equal(uninstalled.result, 'removed');
  assert.equal(existsSync(configPath), false);
  uninstallVerified = true;

  return {
    schema_version: 'threadforge.goose-otel-live-smoke.v1',
    goose_version: gooseVersion,
    provider: 'loopback-only-fixture',
    provider_chat_requests: providerChatRequests,
    goose_response_verified: gooseResponseVerified,
    normalized_goose_otlp_events: otlpEventCount,
    config_install_verified: installVerified,
    config_update_verified: updateVerified,
    goose_config_load_verified: configLoadVerified,
    telemetry_delivery_verified: telemetryDeliveryVerified,
    config_uninstall_verified: uninstallVerified,
    real_model_invocations: 0,
    prompt_or_trace_content_in_report: false,
    execution_authorized: false,
    cutover_evidence_eligible: false,
  };
}

let report;
let temporaryWorkspaceRemoved = false;
try {
  mkdirSync(path.dirname(configPath), { recursive: true });
  report = await main();
} catch (error) {
  const safeDetails = typeof error?.safeDetails === 'string' ? `: ${error.safeDetails}` : '';
  process.stderr.write(`Goose OTLP live smoke failed during ${phase}${safeDetails}.\n`);
  process.exitCode = 1;
} finally {
  if (threadforgeProcess && threadforgeProcess.exitCode === null) {
    threadforgeProcess.kill();
    await new Promise((resolve) => threadforgeProcess.once('close', resolve));
  }
  await closeServer(providerServer);
  try {
    const rootInfo = lstatSync(smokeRoot);
    if (!rootInfo.isSymbolicLink() && rootInfo.isDirectory()) rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 2 });
    temporaryWorkspaceRemoved = !existsSync(smokeRoot);
    if (!temporaryWorkspaceRemoved) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
}
if (report && process.exitCode !== 1 && temporaryWorkspaceRemoved) {
  process.stdout.write(`${JSON.stringify({ ...report, temporary_workspace_removed: true })}\n`);
}
