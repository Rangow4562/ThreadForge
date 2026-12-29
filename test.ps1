$ErrorActionPreference = 'Stop'

$RepositoryRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$CheckResults = [System.Collections.Generic.List[object]]::new()

function Invoke-Check {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    if (-not (Get-Command $Executable -ErrorAction SilentlyContinue)) {
        $message = "Required test command '$Executable' is not available."
        Write-Host "BLOCKED: $Label — $message" -ForegroundColor Yellow
        $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'blocked'; Detail = $message })
        return
    }

    Write-Host "== $Label =="
    Push-Location $WorkingDirectory
    try {
        & $Executable @Arguments
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            $message = "Exited with code $exitCode."
            Write-Host "FAILED: $Label — $message" -ForegroundColor Red
            $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'failed'; Detail = $message })
        }
        else {
            Write-Host "PASSED: $Label" -ForegroundColor Green
            $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'passed'; Detail = '' })
        }
    }
    catch {
        $message = $_.Exception.Message
        Write-Host "FAILED: $Label — $message" -ForegroundColor Red
        $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'failed'; Detail = $message })
    }
    finally {
        Pop-Location
    }
}

function Invoke-PythonCheck {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    if (Get-Command 'uv' -ErrorAction SilentlyContinue) {
        $uvArguments = @(
            'run', '--project', (Join-Path $RepositoryRoot 'python'), '--locked',
            '--extra', 'test', '--extra', 'decisions', '--extra', 'workspace', 'python'
        ) + $Arguments
        Invoke-Check -Label $Label -Executable 'uv' -Arguments $uvArguments -WorkingDirectory $WorkingDirectory
        return
    }

    Invoke-Check -Label $Label -Executable 'python' -Arguments $Arguments -WorkingDirectory $WorkingDirectory
}

function Ensure-NpmDependencies {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    $nodeModulesPath = Join-Path $WorkingDirectory 'node_modules'
    if (-not (Test-Path -LiteralPath $nodeModulesPath -PathType Container)) {
        Invoke-Check -Label "Install $Label locked dependencies (npm ci)" -Executable 'npm' `
            -Arguments @('ci') -WorkingDirectory $WorkingDirectory
    }
}

function Invoke-ShellSyntaxCheck {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$RelativePath
    )

    try {
        $sourcePath = Join-Path $RepositoryRoot $RelativePath
        $contents = [System.IO.File]::ReadAllText($sourcePath)
        $normalizedContents = $contents.Replace("`r`n", "`n").Replace("`r", "`n")
        Write-Host "== $Label =="
        $normalizedContents | & 'bash' '-n'
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0) {
            $message = "Exited with code $exitCode."
            Write-Host "FAILED: $Label — $message" -ForegroundColor Red
            $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'failed'; Detail = $message })
        }
        else {
            Write-Host "PASSED: $Label" -ForegroundColor Green
            $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'passed'; Detail = '' })
        }
    }
    catch {
        $message = $_.Exception.Message
        Write-Host "FAILED: $Label — $message" -ForegroundColor Red
        $script:CheckResults.Add([pscustomobject]@{ Label = $Label; Status = 'failed'; Detail = $message })
    }
}

Invoke-Check -Label 'Go module integrity' -Executable 'go' -Arguments @('mod', 'verify') -WorkingDirectory $RepositoryRoot
Invoke-Check -Label 'Go tests' -Executable 'go' -Arguments @('test', './...') -WorkingDirectory $RepositoryRoot
Invoke-Check -Label 'Procedure graph validation and projection fuzz (15 seconds)' -Executable 'go' `
    -Arguments @('test', './pkg/proceduregraph', '-run', '^$', '-fuzz=FuzzProcedureGraphValidationAndProjection', '-fuzztime=15s', '-parallel=2') `
    -WorkingDirectory $RepositoryRoot
Invoke-Check -Label 'Go vet' -Executable 'go' -Arguments @('vet', './...') -WorkingDirectory $RepositoryRoot
Invoke-Check -Label 'Go vulnerability scan (govulncheck v1.11.0)' -Executable 'python' `
    -Arguments @('scripts/run_govulncheck.py') -WorkingDirectory $RepositoryRoot
if (Get-Command 'uv' -ErrorAction SilentlyContinue) {
    Invoke-Check -Label 'Python dependency lock freshness' -Executable 'uv' -Arguments @('lock', '--check') -WorkingDirectory (Join-Path $RepositoryRoot 'python')
    # Match routine CI's fix-available-only exception; release-candidate audits remain strict.
    Invoke-Check -Label 'Python dependency vulnerability audit (uv 0.11.7)' -Executable 'uv' `
        -Arguments @('audit', '--locked', '--preview-features', 'audit', '--ignore-until-fixed', 'GHSA-rr9w-vmjp-9cg9') -WorkingDirectory (Join-Path $RepositoryRoot 'python')
    $PythonProjectDirectory = Join-Path $RepositoryRoot 'python'
    foreach ($platform in @('linux', 'windows', 'macos')) {
        Invoke-Check -Label "Python serving extra resolution ($platform, Python 3.11)" -Executable 'uv' `
            -Arguments @('sync', '--quiet', '--locked', '--dry-run', '--python', '3.11', '--python-platform', $platform, '--extra', 'serving') `
            -WorkingDirectory $PythonProjectDirectory
    }
} else {
    Write-Host 'SKIPPED: Python dependency lock freshness (uv is unavailable; hosted CI enforces the lock)'
}
$PythonWorkingDirectory = Join-Path $RepositoryRoot 'python'
Invoke-PythonCheck -Label 'Python tests' -Arguments @('-m', 'pytest', '-q') -WorkingDirectory $PythonWorkingDirectory
Invoke-PythonCheck -Label 'Python compile check' -Arguments @('-m', 'compileall', '-q', 'threadforge_py', 'threadforge_domains', 'anyjev', 'rrsi', 'scripts', 'tests', 'setup.py', '..\third_party\harbor_terminus2', '..\third_party\archipelago', '..\domains\coding', '..\domains\workspace') -WorkingDirectory $PythonWorkingDirectory
Invoke-PythonCheck -Label 'Python sdist/wheel build, content audit, and installed protocol smoke' -Arguments @('scripts/verify_distribution.py') -WorkingDirectory $PythonWorkingDirectory
$DependencyInventoryOutput = Join-Path ([System.IO.Path]::GetTempPath()) ("threadforge-dependency-inventory-" + [guid]::NewGuid().ToString('N') + '.json')
Invoke-PythonCheck -Label 'Dependency manifest inventory (not legal clearance)' -Arguments @('scripts/generate_dependency_inventory.py', '--repo-root', $RepositoryRoot, '--output', $DependencyInventoryOutput) -WorkingDirectory $RepositoryRoot
if (Get-Command 'bash' -ErrorAction SilentlyContinue) {
    Invoke-ShellSyntaxCheck -Label 'Coding runner shell syntax' -RelativePath 'domains/coding/scripts/run_eval.sh'
    Invoke-ShellSyntaxCheck -Label 'Workspace runner shell syntax' -RelativePath 'domains/workspace/produce.sh'
    Invoke-ShellSyntaxCheck -Label 'Elasticsearch stack integration shell syntax' -RelativePath 'scripts/test-elasticsearch-stack.sh'
} else {
    Write-Host 'SKIPPED: Coding runner shell syntax (Bash is unavailable)'
}
if ($env:OS -eq 'Windows_NT') {
    Invoke-Check -Label 'Windows user-local release installer' -Executable 'pwsh' `
        -Arguments @('-NoProfile', '-File', (Join-Path $RepositoryRoot 'packaging/windows/test-install.ps1')) -WorkingDirectory $RepositoryRoot
}
$AdapterRoot = Join-Path $RepositoryRoot 'adapters'
$BrowserExtensionRoot = Join-Path $AdapterRoot 'browser-extension'
Ensure-NpmDependencies -Label 'TypeScript adapter' -WorkingDirectory $AdapterRoot
Ensure-NpmDependencies -Label 'browser extension' -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'TypeScript adapter dependency audit (low and above)' -Executable 'npm' `
    -Arguments @('audit', '--audit-level=low') -WorkingDirectory $AdapterRoot
Invoke-Check -Label 'TypeScript adapter type check' -Executable 'npm' -Arguments @('run', 'check') -WorkingDirectory $AdapterRoot
Invoke-Check -Label 'TypeScript adapter tests' -Executable 'npm' -Arguments @('test') -WorkingDirectory $AdapterRoot
Invoke-Check -Label 'TypeScript adapter package contents' -Executable 'npm' -Arguments @('run', 'test:package') -WorkingDirectory $AdapterRoot
if ($env:THREADFORGE_OPENCODE_V2_BIN) {
    Invoke-Check -Label 'OpenCode V2 isolated plugin smoke' -Executable 'npm' `
        -Arguments @('run', 'test:opencode-v2-plugin') -WorkingDirectory $AdapterRoot
}
else {
    Write-Host 'OPTIONAL: OpenCode V2 smoke — set THREADFORGE_OPENCODE_V2_BIN to a checksum-verified OpenCode V2 executable.'
}
$BrowserValidationRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("threadforge-browser-validation-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $BrowserValidationRoot | Out-Null
Invoke-Check -Label 'Browser extension dependency audit (low and above)' -Executable 'npm' `
    -Arguments @('audit', '--audit-level=low') -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Browser extension type check' -Executable 'npm' -Arguments @('run', 'check') -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Browser extension unit tests' -Executable 'npm' -Arguments @('run', 'test:unit') -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Chromium browser extension build' -Executable 'npm' -Arguments @('run', 'build') -WorkingDirectory $BrowserExtensionRoot
# Match Playwright CI's single retry; a retried pass remains visible as flaky.
Invoke-Check -Label 'Chromium browser extension replay tests' -Executable 'node' `
    -Arguments @(
        '.\node_modules\@playwright\test\cli.js', 'test',
        '--reporter=line', '--retries=1', '--output',
        (Join-Path $BrowserValidationRoot 'playwright')
    ) `
    -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Chromium browser extension package smoke' -Executable 'node' `
    -Arguments @('.\node_modules\web-ext\bin\web-ext.js', 'build', '--source-dir', 'dist', '--artifacts-dir', (Join-Path $BrowserValidationRoot 'chromium'), '--filename', 'threadforge-browser-chromium.zip', '--no-input', '--no-config-discovery', '--overwrite-dest') `
    -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Firefox browser extension build and lint' -Executable 'npm' -Arguments @('run', 'lint:firefox') -WorkingDirectory $BrowserExtensionRoot
Invoke-Check -Label 'Firefox browser extension package smoke' -Executable 'node' `
    -Arguments @('.\node_modules\web-ext\bin\web-ext.js', 'build', '--source-dir', 'dist-firefox', '--artifacts-dir', (Join-Path $BrowserValidationRoot 'firefox'), '--filename', 'threadforge-browser-firefox.zip', '--no-input', '--no-config-discovery', '--overwrite-dest') `
    -WorkingDirectory $BrowserExtensionRoot
$hasOpenCode = [bool](Get-Command 'opencode' -ErrorAction SilentlyContinue)
$hasGemini = [bool](Get-Command 'gemini' -ErrorAction SilentlyContinue)
$hasCodex = [bool](Get-Command 'codex' -ErrorAction SilentlyContinue)
$hasClaude = [bool](Get-Command 'claude' -ErrorAction SilentlyContinue)
if ($hasOpenCode -and $hasGemini -and $hasCodex -and $hasClaude) {
    Invoke-Check -Label 'Installed host smoke (OpenCode/Gemini/Codex/Claude/Antigravity/Command Code, deterministic local fixtures)' -Executable 'npm' `
        -Arguments @('run', 'test:installed-skills') -WorkingDirectory $AdapterRoot
}
else {
    $message = 'Install OpenCode, Gemini CLI, Codex CLI, and Claude Code to run the complete no-model host smoke.'
    Write-Host "SKIPPED: Installed skill discovery — $message" -ForegroundColor DarkYellow
    $script:CheckResults.Add([pscustomobject]@{ Label = 'Installed host smoke (OpenCode/Gemini/Codex/Claude/Antigravity/Command Code)'; Status = 'skipped'; Detail = $message })
}
if (Get-Command 'cmdc.ps1' -ErrorAction SilentlyContinue) {
    Invoke-Check -Label 'Command Code telemetry mod install/inspect/remove smoke (isolated project; no agent run)' -Executable 'npm' `
        -Arguments @('run', 'test:command-code-mod-host') -WorkingDirectory $AdapterRoot
}
else {
    $message = 'The Command Code CLI is not installed; host mod source packaging and unit tests still run.'
    Write-Host "SKIPPED: Command Code telemetry mod host smoke — $message" -ForegroundColor DarkYellow
    $script:CheckResults.Add([pscustomobject]@{ Label = 'Command Code telemetry mod host smoke'; Status = 'skipped'; Detail = $message })
}
Invoke-Check -Label 'Vendored Beacon Go tests' -Executable 'go' -Arguments @('test', './...') -WorkingDirectory (Join-Path $RepositoryRoot 'third_party/agent-beacon/pkg/asymptoteobserve')
Invoke-Check -Label 'Beacon native session-reader tests' -Executable 'go' -Arguments @('test', './...') -WorkingDirectory (Join-Path $RepositoryRoot 'third_party/beacon-sessionreaders')

$passed = @($CheckResults | Where-Object Status -eq 'passed').Count
$failed = @($CheckResults | Where-Object Status -eq 'failed').Count
$blocked = @($CheckResults | Where-Object Status -eq 'blocked').Count
 $skipped = @($CheckResults | Where-Object Status -eq 'skipped').Count
Write-Host "`nCheck summary: $passed passed, $failed failed, $blocked blocked, $skipped skipped."
foreach ($result in $CheckResults | Where-Object Status -ne 'passed') {
    Write-Host "- $($result.Status): $($result.Label) — $($result.Detail)"
}

if ($failed -gt 0 -or $blocked -gt 0) {
    Write-Host 'Threadforge validation is incomplete; all required checks must pass.' -ForegroundColor Red
    exit 1
}

Write-Host 'All configured Threadforge checks passed.' -ForegroundColor Green
