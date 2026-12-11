import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'run the package smoke through npm so npm_execpath is available');

const pack = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], {
  cwd: packageRoot,
  encoding: 'utf8',
  timeout: 120_000,
  maxBuffer: 8 << 20,
  env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
});
if (pack.error) throw new Error('npm pack dry run could not be started');
if (pack.status !== 0) throw new Error(`npm pack dry run failed: ${(pack.stderr || pack.stdout).trim().slice(0, 2000)}`);

let packed;
try {
  packed = JSON.parse(pack.stdout);
} catch {
  throw new Error('npm pack dry run returned malformed JSON');
}
assert.ok(Array.isArray(packed) && packed.length === 1, 'expected one adapter package dry-run result');

const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(path.join(packageRoot, 'package-lock.json'), 'utf8'));
assert.equal(lock.name, manifest.name, 'adapter package lock name is stale');
assert.equal(lock.version, manifest.version, 'adapter package lock version is stale');
assert.equal(lock.packages?.['']?.name, manifest.name, 'adapter package lock root name is stale');
assert.equal(lock.packages?.['']?.version, manifest.version, 'adapter package lock root version is stale');
assert.equal(lock.packages?.['']?.license, manifest.license, 'adapter package lock license is stale');
const files = packed[0].files;
assert.ok(Array.isArray(files), 'npm did not return package file inventory');
const paths = new Set(files.map((file) => file.path));
const repositoryRoot = path.resolve(packageRoot, '..');
const legalNoticeFiles = ['LICENSE', 'NOTICE', 'THIRD_PARTY.md'];
const nestedPackages = [
  { directory: 'openclaw-plugin', name: '@threadforge/openclaw-observer' },
  { directory: 'command-code-mod', name: 'threadforge-command-code-telemetry' },
];
function normalizedText(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '') + '\n';
}
function collectCommands(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectCommands(item, output);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'command' && typeof item === 'string') output.push(item);
      else collectCommands(item, output);
    }
  }
  return output;
}
function quoteShellArgument(value) {
  return process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}
function assertPackagedCLICommand(command, label, cliPath) {
  assert.ok(command.includes(cliPath), `${label} command does not use the packaged CLI entry point`);
  assert.ok(command.includes(quoteShellArgument(process.execPath)), `${label} command does not quote the Node executable`);
  assert.ok(command.includes(quoteShellArgument(cliPath)), `${label} command does not quote the packaged CLI path`);
  assert.equal(command.includes('cli.ts'), false, `${label} command refers to an omitted TypeScript file`);
  assert.equal(command.includes('--experimental-strip-types'), false, `${label} command keeps the source-only Node flag`);
}
function assertPackagedModuleCommand(command, label, modulePath) {
  assert.ok(command.includes(modulePath), `${label} command does not use its packaged hook module`);
  assert.ok(command.includes(quoteShellArgument(process.execPath)), `${label} command does not quote the Node executable`);
  assert.ok(command.includes(quoteShellArgument(modulePath)), `${label} command does not quote the packaged hook module`);
  assert.equal(command.includes('.ts'), false, `${label} command refers to a TypeScript source file`);
  assert.equal(command.includes('--experimental-strip-types'), false, `${label} command keeps a source-only Node flag`);
}
async function createTelemetryReceiver() {
  const events = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      if (request.method !== 'POST' || request.url !== '/v1/events') {
        response.writeHead(404).end();
        return;
      }
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        events.push(...(Array.isArray(payload) ? payload : [payload]));
        response.writeHead(202, { 'content-type': 'application/json' }).end('{}');
      } catch {
        response.writeHead(400).end('{}');
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('package smoke receiver has no TCP address');
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1/events`,
    events,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
async function runPackagedHookCommand(command, payload, endpoint, label, expectedStdout = '') {
  const child = spawn(command, {
    shell: true,
    windowsHide: true,
    timeout: 10_000,
    env: { ...process.env, THREADFORGE_EVENT_ENDPOINT: endpoint },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
  assert.equal(result.code, 0, `${label} packaged hook command failed: ${String(result.stderr).slice(0, 1000)}`);
  assert.equal(result.stdout, expectedStdout, `${label} packaged hook wrote unexpected stdout`);
  assert.equal(result.stderr, '', `${label} packaged hook reported an unexpected error: ${String(result.stderr).slice(0, 1000)}`);
}
async function verifyPackagedHookEvent(receiver, command, payload, label, harness, action, expectedStdout = '') {
  const previousEventCount = receiver.events.length;
  await runPackagedHookCommand(command, payload, receiver.endpoint, label, expectedStdout);
  assert.equal(receiver.events.length, previousEventCount + 1, `${label} packaged hook did not emit exactly one event`);
  const event = receiver.events.at(-1);
  assert.equal(event?.harness?.name, harness, `${label} packaged hook emitted an unexpected harness`);
  assert.equal(event?.event?.action, action, `${label} packaged hook emitted an unexpected action`);
}
assert.equal(manifest.license, 'Apache-2.0', 'adapter package license metadata must match the project license');
for (const filePath of legalNoticeFiles) {
  assert.ok(paths.has(filePath), `project license/notice file is missing from the adapter package: ${filePath}`);
  assert.equal(
    normalizedText(path.join(packageRoot, filePath)),
    normalizedText(path.join(repositoryRoot, filePath)),
    `adapter package legal notice drifted from the repository root: ${filePath}`,
  );
}
for (const nested of nestedPackages) {
  const nestedManifest = JSON.parse(readFileSync(path.join(packageRoot, nested.directory, 'package.json'), 'utf8'));
  assert.equal(nestedManifest.name, nested.name, `nested package identity changed: ${nested.directory}`);
  assert.equal(nestedManifest.version, manifest.version, `nested package version drifted: ${nested.directory}`);
  assert.equal(nestedManifest.license, 'Apache-2.0', `nested package license is missing: ${nested.directory}`);
  for (const filePath of legalNoticeFiles) {
    const packagePath = `${nested.directory}/${filePath}`;
    assert.ok(paths.has(packagePath), `nested package legal file is missing: ${packagePath}`);
    assert.equal(
      normalizedText(path.join(packageRoot, nested.directory, filePath)),
      normalizedText(path.join(repositoryRoot, filePath)),
      `nested package legal file drifted: ${packagePath}`,
    );
  }
}
for (const modFile of [
  'command-code-mod/package.json',
  'command-code-mod/index.ts',
  'command-code-mod/telemetry.ts',
]) {
  assert.ok(paths.has(modFile), `packaged Command Code mod file is missing: ${modFile}`);
}
const bundledDependencies = new Set(manifest.bundleDependencies ?? []);
for (const dependency of bundledDependencies) {
  assert.ok(manifest.dependencies?.[dependency], `bundled dependency is not declared as a runtime dependency: ${dependency}`);
  assert.ok(paths.has(`node_modules/${dependency}/package.json`), `bundled dependency manifest is missing: ${dependency}`);
  assert.ok(paths.has(`node_modules/${dependency}/LICENSE`), `bundled dependency license is missing: ${dependency}`);
}
for (const target of Object.values(manifest.exports)) {
  const packagePath = target.replace(/^\.\//, '');
  assert.ok(paths.has(packagePath), `package export target is missing: ${target}`);
  if (packagePath.startsWith('dist/') && packagePath.endsWith('.js')) {
    assert.ok(paths.has(packagePath.slice(0, -3) + '.d.ts'), `package export declaration is missing: ${target}`);
  }
}
for (const filePath of paths) {
  const isBundledDependency = [...bundledDependencies].some((dependency) => filePath.startsWith(`node_modules/${dependency}/`));
  assert.equal(/(^|\/)(browser-extension|test|scripts)(\/|$)/.test(filePath) ||
      (/(^|\/)node_modules(\/|$)/.test(filePath) && !isBundledDependency), false,
    `development or build output leaked into adapter package: ${filePath}`);
}
assert.ok(files.length <= 600, `adapter package unexpectedly contains ${files.length} files`);

assert.deepEqual(manifest.bin, { 'threadforge-adapter': './dist/bin.js' },
  'the portable adapter command must have one explicit package entry point');
assert.ok(paths.has('dist/bin.js'), 'compiled bin entry point is missing from the package');
for (const runtimeTemplate of ['omp-extension.ts', 'senpi-extension.ts']) {
  assert.ok(paths.has(`dist/${runtimeTemplate}`), `runtime extension template is missing from the package: ${runtimeTemplate}`);
  assert.equal(
    normalizedText(path.join(packageRoot, 'dist', runtimeTemplate)),
    normalizedText(path.join(packageRoot, 'src', runtimeTemplate)),
    `packaged runtime extension template differs from maintained source: ${runtimeTemplate}`,
  );
}
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'threadforge adapter package smoke-'));
let launcherVerified = false;
let senpiInstalledTemplateVerified = false;
let ompInstalledTemplateVerified = false;
let clineInstalledPluginTargetVerified = false;
let hostHookCommandsResolvePackagedCLI = false;
let hostHookCommandsExecutePackagedCLI = false;
let hostHookModulesExecutePackagedJS = false;
let openCodePackagedModuleVerified = false;
try {
  const archive = spawnSync(process.execPath, [npmCli, 'pack', '--json', '--pack-destination', tempRoot], {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 << 20,
    env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
  });
  if (archive.error || archive.status !== 0) {
    throw new Error(`npm pack failed: ${(archive.stderr || archive.stdout).trim().slice(0, 2000)}`);
  }
  const archiveInfo = JSON.parse(archive.stdout);
  assert.ok(Array.isArray(archiveInfo) && archiveInfo.length === 1, 'expected one packed adapter archive');
  const archivePath = path.join(tempRoot, archiveInfo[0].filename);
  const installRoot = path.join(tempRoot, 'install');
  mkdirSync(installRoot);
  const install = spawnSync(process.execPath, [
    npmCli, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save',
    '--package-lock=false', '--prefix', installRoot, archivePath,
  ], {
    cwd: tempRoot,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 << 20,
    env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
  });
  if (install.error || install.status !== 0) {
    throw new Error(`offline package install failed: ${(install.stderr || install.stdout).trim().slice(0, 2000)}`);
  }

  const installedRoot = path.join(installRoot, 'node_modules', '@threadforge', 'adapter-contracts');
  const installedManifest = JSON.parse(readFileSync(path.join(installedRoot, 'package.json'), 'utf8'));
  assert.deepEqual(installedManifest.bin, manifest.bin, 'installed package lost its command mapping');
  assert.equal(installedManifest.license, 'Apache-2.0', 'installed adapter lost its Apache-2.0 license metadata');
  for (const filePath of legalNoticeFiles) {
    assert.equal(
      normalizedText(path.join(installedRoot, filePath)),
      normalizedText(path.join(repositoryRoot, filePath)),
      `installed adapter package lost or changed its legal notice: ${filePath}`,
    );
  }
  for (const nested of nestedPackages) {
    const installedNested = path.join(installedRoot, nested.directory);
    const nestedManifest = JSON.parse(readFileSync(path.join(installedNested, 'package.json'), 'utf8'));
    assert.equal(nestedManifest.version, manifest.version, `installed nested package version drifted: ${nested.directory}`);
    assert.equal(nestedManifest.license, 'Apache-2.0', `installed nested package license is missing: ${nested.directory}`);
    for (const filePath of legalNoticeFiles) {
      assert.equal(
        normalizedText(path.join(installedNested, filePath)),
        normalizedText(path.join(repositoryRoot, filePath)),
        `installed nested package legal file drifted: ${nested.directory}/${filePath}`,
      );
    }
  }
  for (const modFile of [
    'command-code-mod/package.json',
    'command-code-mod/index.ts',
    'command-code-mod/telemetry.ts',
  ]) {
    assert.ok(readFileSync(path.join(installedRoot, modFile), 'utf8').length > 0,
      `installed Command Code mod file is empty: ${modFile}`);
  }
  const exportedSpecifiers = Object.keys(manifest.exports).map((subpath) => `${manifest.name}/${subpath.slice(2)}`);
  const importAllExports = spawnSync(process.execPath, [
    '--input-type=module', '--eval',
    `await Promise.all(${JSON.stringify(exportedSpecifiers)}.map((specifier) => import(specifier)));`,
  ], {
    cwd: installRoot,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 2 << 20,
  });
  assert.equal(importAllExports.status, 0,
    `installed package exports failed to import: ${(importAllExports.stderr || importAllExports.stdout).trim().slice(0, 2000)}`);

  const packagedCliPath = path.join(installedRoot, 'dist', 'bin.js');
  assert.ok(existsSync(packagedCliPath), 'installed package is missing its CLI bin');
  const cliEntrypoint = await import(pathToFileURL(path.join(installedRoot, 'dist', 'adapter-cli-entry.js')).href);
  for (const moduleFile of ['devin-hooks-config.js', 'devin-desktop-hooks-config.js', 'hermes-hook.js', 'openhands-hooks-config.js']) {
    const entry = cliEntrypoint.resolveAdapterCLIEntry(pathToFileURL(path.join(installedRoot, 'dist', moduleFile)).href);
    assert.equal(path.resolve(entry.scriptPath), path.resolve(packagedCliPath), `${moduleFile} did not resolve the installed package bin`);
    assert.deepEqual(entry.nodeArguments, [], `${moduleFile} retained source-only Node arguments`);
  }

  const openCodeProject = path.join(installRoot, 'opencode-project');
  mkdirSync(openCodeProject);
  const openCodeInstall = spawnSync(process.execPath, [
    packagedCliPath, 'opencode', 'install', '--project-root', openCodeProject,
    '--module', `${manifest.name}/opencode-plugin`,
  ], { cwd: openCodeProject, encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20 });
  assert.equal(openCodeInstall.status, 0,
    `installed CLI could not install the OpenCode package module: ${(openCodeInstall.stderr || openCodeInstall.stdout).trim().slice(0, 1000)}`);
  const openCodeV1Path = path.join(openCodeProject, '.opencode', 'plugins', 'threadforge.ts');
  const openCodeV2Path = path.join(openCodeProject, '.opencode', 'plugins', 'threadforge-v2', 'index.ts');
  const openCodeV1Source = readFileSync(openCodeV1Path, 'utf8');
  const openCodeV2Source = readFileSync(openCodeV2Path, 'utf8');
  assert.match(openCodeV1Source, /@threadforge\/adapter-contracts\/opencode-plugin/);
  assert.match(openCodeV2Source, /@threadforge\/adapter-contracts\/opencode-plugin/);
  assert.doesNotMatch(openCodeV1Source, /memory:/, 'OpenCode package installation enabled memory injection by default');
  assert.doesNotMatch(openCodeV2Source, /memory:/, 'OpenCode V2 package installation enabled memory injection by default');
  assert.equal(existsSync(path.join(openCodeProject, 'opencode.json')), false,
    'OpenCode plugin installation unexpectedly changed MCP or trust configuration');
  const openCodeLoad = spawnSync(process.execPath, [
    '--experimental-strip-types', '--input-type=module', '--eval',
    `const v1 = await import(${JSON.stringify(pathToFileURL(openCodeV1Path).href)});` +
      `const v2 = await import(${JSON.stringify(pathToFileURL(openCodeV2Path).href)});` +
      `if (typeof v1.default?.server !== 'function' || typeof v2.default?.setup !== 'function') throw new Error('wrong OpenCode plugin shape');`,
  ], { cwd: openCodeProject, encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20 });
  assert.equal(openCodeLoad.status, 0,
    `installed OpenCode V1/V2 shims could not resolve the packaged module: ${(openCodeLoad.stderr || openCodeLoad.stdout).trim().slice(0, 1000)}`);
  const openCodeUninstall = spawnSync(process.execPath, [packagedCliPath, 'opencode', 'uninstall', '--project-root', openCodeProject], {
    cwd: openCodeProject, encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20,
  });
  assert.equal(openCodeUninstall.status, 0,
    `installed CLI could not remove OpenCode package shims: ${(openCodeUninstall.stderr || openCodeUninstall.stdout).trim().slice(0, 1000)}`);
  assert.equal(existsSync(openCodeV1Path), false, 'OpenCode uninstall left the V1 packaged shim behind');
  assert.equal(existsSync(openCodeV2Path), false, 'OpenCode uninstall left the V2 packaged shim behind');
  openCodePackagedModuleVerified = true;

  const clineConfig = await import(pathToFileURL(path.join(installedRoot, 'dist', 'cline-plugin-config.js')).href);
  const clineProject = path.join(tempRoot, 'cline-project');
  mkdirSync(clineProject);
  const clineResult = await clineConfig.installClinePlugin({ scope: 'project', projectRoot: clineProject });
  assert.equal(clineResult.result, 'installed', 'installed package could not create its Cline wrapper');
  const clineWrapperPath = clineConfig.clinePluginPath('project', clineProject);
  const clineWrapper = readFileSync(clineWrapperPath, 'utf8');
  const clineImport = clineWrapper.split(/\r?\n/).find((line) => line.startsWith('import plugin from '));
  assert.ok(clineImport, 'installed Cline wrapper has no plugin module import');
  const clineModuleUrl = JSON.parse(clineImport.slice('import plugin from '.length, -1));
  const clineModulePath = fileURLToPath(new URL(clineModuleUrl));
  assert.ok(existsSync(clineModulePath), 'installed Cline wrapper points to a missing plugin module');
  const expectedClineModulePath = path.join(installedRoot, 'dist', 'cline-plugin.js');
  const clinePathsMatch = process.platform === 'win32'
    ? await (await import(pathToFileURL(path.join(installedRoot, 'dist', 'path-safety.js')).href))
      .isSameRealPathWithoutLinks(clineModulePath, expectedClineModulePath)
    : path.resolve(clineModulePath) === path.resolve(expectedClineModulePath);
  assert.equal(clinePathsMatch, true,
    'installed Cline wrapper does not point to the compiled packaged plugin');
  assert.equal((await clineConfig.uninstallClinePlugin({ scope: 'project', projectRoot: clineProject })).result, 'removed');
  clineInstalledPluginTargetVerified = true;

  const ompConfig = await import(pathToFileURL(path.join(installedRoot, 'dist', 'omp-hooks-config.js')).href);
  const ompProject = path.join(tempRoot, 'omp-project');
  mkdirSync(ompProject);
  const ompOptions = { scope: 'project', projectRoot: ompProject };
  assert.equal(await ompConfig.installOmpExtension(ompOptions), 'installed', 'installed package could not install the OMP template');
  const ompExtensionPath = ompConfig.ompExtensionPath('project', ompProject);
  const ompExtension = readFileSync(ompExtensionPath, 'utf8');
  assert.match(ompExtension, /^\/\/ threadforge-managed-omp-extension:v1 sha256=[a-f0-9]{64}\n/,
    'installed OMP extension omitted its ownership digest');
  assert.equal(await ompConfig.installOmpExtension(ompOptions), 'unchanged', 'installed OMP install was not idempotent');
  assert.equal(await ompConfig.removeOmpExtension(ompOptions), 'removed', 'installed OMP extension could not be removed');
  ompInstalledTemplateVerified = true;

  const hookReceiver = await createTelemetryReceiver();
  try {
    const devinHooks = await import(pathToFileURL(path.join(installedRoot, 'dist', 'devin-hooks-config.js')).href);
    const devinProject = path.join(tempRoot, 'devin-project');
    mkdirSync(devinProject);
    assert.equal(await devinHooks.installDevinHooks({ scope: 'project', projectRoot: devinProject }), 'installed');
    const devinConfig = JSON.parse(readFileSync(devinHooks.devinHooksConfigPath('project', devinProject), 'utf8'));
    const devinCommands = collectCommands(devinConfig);
    assert.ok(devinCommands.length > 0, 'installed Devin config contains no generated hook commands');
    for (const command of devinCommands) assertPackagedCLICommand(command, 'Devin', packagedCliPath);
    const devinSessionCommand = devinCommands.find((command) => command.includes('devin hook SessionStart '));
    assert.ok(devinSessionCommand, 'installed Devin config has no SessionStart command');
    await verifyPackagedHookEvent(hookReceiver, devinSessionCommand,
      { hook_event_name: 'SessionStart', session_id: 'package-smoke-private-session', cwd: 'C:/private/package-smoke' },
      'Devin', 'devin_cli', 'session.started');
    await devinHooks.removeDevinHooks({ scope: 'project', projectRoot: devinProject });

    const desktopHooks = await import(pathToFileURL(path.join(installedRoot, 'dist', 'devin-desktop-hooks-config.js')).href);
    const desktopProject = path.join(tempRoot, 'devin-desktop-project');
    mkdirSync(desktopProject);
    assert.equal(await desktopHooks.installDevinDesktopHooks({ scope: 'project', projectRoot: desktopProject }), 'installed');
    const desktopConfig = JSON.parse(readFileSync(desktopHooks.devinDesktopHooksConfigPath('project', desktopProject), 'utf8'));
    const desktopCommands = collectCommands(desktopConfig);
    assert.ok(desktopCommands.length > 0, 'installed Devin Desktop config contains no generated hook commands');
    for (const command of desktopCommands) assertPackagedCLICommand(command, 'Devin Desktop', packagedCliPath);
    const desktopReadCommand = desktopCommands.find((command) => command.includes('devin-desktop hook post_read_code '));
    assert.ok(desktopReadCommand, 'installed Devin Desktop config has no post_read_code command');
    await verifyPackagedHookEvent(hookReceiver, desktopReadCommand,
      { trajectory_id: 'package-smoke-private-session', tool_info: { file_path: 'C:/private/package-smoke/file.ts' } },
      'Devin Desktop', 'devin_desktop', 'file.read');
    await desktopHooks.removeDevinDesktopHooks({ scope: 'project', projectRoot: desktopProject });

    const openHandsHooks = await import(pathToFileURL(path.join(installedRoot, 'dist', 'openhands-hooks-config.js')).href);
    const openHandsProject = path.join(tempRoot, 'openhands-project');
    mkdirSync(openHandsProject);
    assert.equal(await openHandsHooks.installOpenHandsProjectHooks(openHandsProject), 'installed');
    const openHandsConfig = JSON.parse(readFileSync(path.join(openHandsProject, '.openhands', 'hooks.json'), 'utf8'));
    const openHandsCommands = collectCommands(openHandsConfig);
    assert.ok(openHandsCommands.length > 0, 'installed OpenHands config contains no generated hook commands');
    for (const command of openHandsCommands) assertPackagedCLICommand(command, 'OpenHands', packagedCliPath);
    const openHandsSessionCommand = openHandsCommands.find((command) => command.includes('openhands hook session_start '));
    assert.ok(openHandsSessionCommand, 'installed OpenHands config has no session_start command');
    await verifyPackagedHookEvent(hookReceiver, openHandsSessionCommand,
      { session_id: 'package-smoke-private-session', working_dir: 'C:/private/package-smoke' },
      'OpenHands', 'openhands', 'session.started');
    await openHandsHooks.removeOpenHandsProjectHooks(openHandsProject);

    const hermesHook = await import(pathToFileURL(path.join(installedRoot, 'dist', 'hermes-hook.js')).href);
    const hermesCommands = collectCommands(parseYaml(hermesHook.renderHermesHookConfig()));
    assert.ok(hermesCommands.length > 0, 'installed Hermes config contains no generated hook commands');
    for (const command of hermesCommands) assertPackagedCLICommand(command, 'Hermes', packagedCliPath);
    hostHookCommandsResolvePackagedCLI = true;
    const hermesSessionCommand = hermesCommands.find((command) => command.includes('hermes hook on_session_start '));
    assert.ok(hermesSessionCommand, 'installed Hermes config has no on_session_start command');
    await verifyPackagedHookEvent(hookReceiver, hermesSessionCommand,
      { session_id: 'package-smoke-private-session' }, 'Hermes', 'hermes', 'session.started');

    const kiroHooks = await import(pathToFileURL(path.join(installedRoot, 'dist', 'kiro-hooks-config.js')).href);
    const kiroProject = path.join(tempRoot, 'kiro-project');
    mkdirSync(kiroProject);
    const kiroModule = path.join(installedRoot, 'dist', 'kiro-hook.js');
    const kiroBaseCommand = [quoteShellArgument(process.execPath), quoteShellArgument(kiroModule), '--threadforge-hook=kiro'].join(' ');
    assert.equal(await kiroHooks.installKiroHooks({ command: kiroBaseCommand, scope: 'project', projectRoot: kiroProject }), 'installed');
    const kiroConfig = JSON.parse(readFileSync(kiroHooks.kiroHooksConfigPath('project', kiroProject), 'utf8'));
    const kiroCommands = collectCommands(kiroConfig);
    assert.ok(kiroCommands.length > 0, 'installed Kiro config contains no generated hook commands');
    for (const command of kiroCommands) assertPackagedModuleCommand(command, 'Kiro', kiroModule);
    const kiroSessionCommand = kiroCommands.find((command) => command.includes('--hook-event=SessionStart'));
    assert.ok(kiroSessionCommand, 'installed Kiro config has no SessionStart command');
    await verifyPackagedHookEvent(hookReceiver, kiroSessionCommand,
      { session_id: 'package-smoke-private-session', cwd: 'C:/private/package-smoke' },
      'Kiro', 'kiro', 'session.started');
    assert.equal(await kiroHooks.removeKiroHooks({ scope: 'project', projectRoot: kiroProject }), 'removed');

    const antigravityProject = path.join(tempRoot, 'antigravity-project');
    mkdirSync(antigravityProject);
    const antigravityInstall = spawnSync(process.execPath, [
      packagedCliPath, 'antigravity', 'install', '--scope', 'project', '--project-root', antigravityProject,
    ], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20 });
    assert.equal(antigravityInstall.status, 0,
      `installed CLI could not install default Antigravity hooks: ${(antigravityInstall.stderr || antigravityInstall.stdout).trim().slice(0, 1000)}`);
    const antigravityConfigPath = path.join(antigravityProject, '.agents', 'hooks.json');
    const antigravityConfig = JSON.parse(readFileSync(antigravityConfigPath, 'utf8'));
    const antigravityHookCommands = collectCommands(antigravityConfig);
    assert.equal(antigravityHookCommands.length, 4, 'installed Antigravity config does not contain exactly four observational hooks');
    const antigravityHookModule = path.join(installedRoot, 'dist', 'antigravity-hook.js');
    assert.ok(existsSync(antigravityHookModule), 'installed package is missing its compiled Antigravity hook');
    for (const command of antigravityHookCommands) assertPackagedModuleCommand(command, 'Antigravity', antigravityHookModule);
    const antigravityPostToolCommand = antigravityHookCommands.find((command) => command.includes('--hook-event=PostToolUse'));
    assert.ok(antigravityPostToolCommand, 'installed Antigravity config has no PostToolUse command');
    await verifyPackagedHookEvent(hookReceiver, antigravityPostToolCommand, {
      conversationId: 'package-smoke-private-session',
      workspacePaths: ['C:/private/package-smoke'],
      prompt: 'package-smoke-private-prompt',
      toolCall: {
        id: 'package-smoke-antigravity-call',
        name: 'view_file',
        args: { path: 'C:/private/package-smoke/file.ts', token: 'package-smoke-antigravity-secret' },
      },
    }, 'Antigravity', 'antigravity_cli', 'file.read');
    const antigravityUninstall = spawnSync(process.execPath, [
      packagedCliPath, 'antigravity', 'uninstall', '--scope', 'project', '--project-root', antigravityProject,
    ], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1 << 20 });
    assert.equal(antigravityUninstall.status, 0,
      `installed CLI could not remove Antigravity hooks: ${(antigravityUninstall.stderr || antigravityUninstall.stdout).trim().slice(0, 1000)}`);
    assert.equal(JSON.parse(readFileSync(antigravityConfigPath, 'utf8'))['threadforge-endpoint'], undefined,
      'Antigravity uninstall retained the default Threadforge hook block');

    const museHooks = await import(pathToFileURL(path.join(installedRoot, 'dist', 'muse-hooks-config.js')).href);
    const museProject = path.join(tempRoot, 'muse-project');
    mkdirSync(museProject);
    const museModule = path.join(installedRoot, 'dist', 'muse-hook.js');
    const museBaseCommand = [quoteShellArgument(process.execPath), quoteShellArgument(museModule), '--threadforge-hook=muse'].join(' ');
    assert.equal(await museHooks.installMuseHooks({ command: museBaseCommand, scope: 'project', projectRoot: museProject }), 'installed');
    const museConfig = JSON.parse(readFileSync(museHooks.museHooksConfigPath('project', museProject), 'utf8'));
    const museCommands = collectCommands(museConfig);
    assert.ok(museCommands.length > 0, 'installed Muse config contains no generated hook commands');
    for (const command of museCommands) assertPackagedModuleCommand(command, 'Muse', museModule);
    const musePromptCommand = museCommands.find((command) => command.includes('--hook-event=UserPromptSubmit'));
    assert.ok(musePromptCommand, 'installed Muse config has no UserPromptSubmit command');
    await verifyPackagedHookEvent(hookReceiver, musePromptCommand,
      { prompt: 'package-smoke-private-prompt', session_id: 'package-smoke-private-session', cwd: 'C:/private/package-smoke' },
      'Muse', 'muse_code', 'prompt.submitted', '{}\n');
    assert.equal(await museHooks.removeMuseHooks({ scope: 'project', projectRoot: museProject }), 'removed');

    assert.equal(JSON.stringify(hookReceiver.events).includes('package-smoke-private-session'), false,
      'installed packaged hook events retained a synthetic session identifier');
    assert.equal(JSON.stringify(hookReceiver.events).includes('C:/private/package-smoke'), false,
      'installed packaged hook events retained a synthetic workspace path');
    assert.equal(JSON.stringify(hookReceiver.events).includes('package-smoke-private-prompt'), false,
      'installed Muse hook event retained synthetic prompt text');
    assert.equal(JSON.stringify(hookReceiver.events).includes('package-smoke-antigravity-secret'), false,
      'installed Antigravity hook event retained synthetic tool content');
    assert.equal(hookReceiver.events.length, 7, 'expected one sanitized package event per generated host command');
    hostHookCommandsExecutePackagedCLI = true;
    hostHookModulesExecutePackagedJS = true;
  } finally {
    await hookReceiver.close();
  }

  const senpiConfig = await import(pathToFileURL(path.join(installedRoot, 'dist', 'senpi-extension-config.js')).href);
  const senpiProject = path.join(tempRoot, 'senpi-project');
  mkdirSync(senpiProject);
  const senpiOptions = { scope: 'project', projectRoot: senpiProject };
  assert.equal(await senpiConfig.installSenpiExtension(senpiOptions), 'installed',
    'installed adapter package could not install the Senpi extension template');
  const senpiExtensionPath = path.join(senpiProject, '.senpi', 'extensions', 'threadforge.ts');
  const senpiExtension = readFileSync(senpiExtensionPath, 'utf8');
  assert.match(senpiExtension, /^\/\/ threadforge-managed-senpi-extension:v1 sha256=[a-f0-9]{64}\n/,
    'installed Senpi extension omitted its ownership digest');
  assert.equal(await senpiConfig.installSenpiExtension(senpiOptions), 'unchanged',
    'installed Senpi extension install was not idempotent');
  assert.equal(await senpiConfig.removeSenpiExtension(senpiOptions), 'removed',
    'installed Senpi extension could not be removed from the disposable project');
  assert.equal(await senpiConfig.getSenpiExtensionState(senpiOptions), 'missing',
    'Senpi extension remained after removal from the disposable project');
  senpiInstalledTemplateVerified = true;

  const launch = spawnSync(process.execPath, [npmCli, 'exec', '--offline', '--prefix', installRoot, '--', 'threadforge-adapter'], {
    cwd: tempRoot,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 2 << 20,
    env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
  });
  assert.equal(launch.status, 2, `packaged CLI should print usage without args, got ${launch.status}: ${launch.stderr}`);
  assert.match(launch.stderr, /Usage:/, 'installed threadforge-adapter did not reach the CLI');
  assert.match(launch.stderr, /openhands hook/, 'installed CLI usage omitted the documented OpenHands command');
  launcherVerified = true;
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(JSON.stringify({
  schema_version: 'threadforge.adapter-package-smoke.v1',
  package_name: packed[0].name,
  file_count: files.length,
  export_targets_verified: Object.keys(manifest.exports).length,
  unpacked_bytes: packed[0].unpackedSize,
  private: manifest.private === true,
  portable_bin_verified: launcherVerified,
  senpi_installed_template_verified: senpiInstalledTemplateVerified,
  omp_installed_template_verified: ompInstalledTemplateVerified,
  cline_installed_plugin_target_verified: clineInstalledPluginTargetVerified,
  host_hook_commands_resolve_packaged_cli: hostHookCommandsResolvePackagedCLI,
  host_hook_commands_execute_packaged_cli: hostHookCommandsExecutePackagedCLI,
  host_hook_modules_execute_packaged_js: hostHookModulesExecutePackagedJS,
  opencode_packaged_module_verified: openCodePackagedModuleVerified,
  importable_exports_verified: Object.keys(manifest.exports).length,
}));
