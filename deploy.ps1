<#
.SYNOPSIS
  Data-Analysis-Agent deployment entrypoint for Windows 11 x64 (Docker Desktop WSL2 backend).
  Performs environment preflight checks, invokes the shared deploy/docker/compose.yaml stack,
  and reports service readiness and the local access/login URL.

.EXAMPLE
  .\deploy.ps1
  .\deploy.ps1 up -Build
  .\deploy.ps1 status
  .\deploy.ps1 url
  .\deploy.ps1 logs dsh-web
  .\deploy.ps1 stop
  .\deploy.ps1 down
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('up', 'status', 'url', 'logs', 'stop', 'down', 'help')]
    [string]$Action = 'up',

    [Parameter(Position = 1)]
    [string]$Service = '',

    [switch]$Build,
    [switch]$Pull,
    [string]$EnvFile = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = $utf8NoBom
    $OutputEncoding = $utf8NoBom
} catch {
    # Non-interactive host without console handle.
}

function Show-Usage {
    $usage = @'
Data-Analysis-Agent deployment entrypoint for Windows 11 x64 (Docker Desktop WSL2 backend).
Calls the shared full-stack Compose definition in deploy/docker/compose.yaml.

Usage:
  .\deploy.ps1 [Action] [Service] [Options]

Actions:
  up                Start or update the full stack and wait for readiness (default)
  status            Show container status and health
  url               Print the website address and private login link
  logs [Service]    Follow logs for all services or a single service
  stop              Stop running containers without removing containers or volumes
  down              Stop and remove containers without deleting persistent volumes
  help              Show this help message

Options:
  -Build            Build versioned images locally from source using compose.build.yaml before starting
  -Pull             Pull configured versioned images before starting
  -EnvFile <path>   Use a custom Compose env file (defaults to deploy/docker/.env if present)
'@
    Write-Output $usage
}

if ($Action -eq 'help') {
    Show-Usage
    exit 0
}

$scriptDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($scriptDir)) {
    $scriptDir = (Get-Location).Path
}

$repoComposeDir = Join-Path (Join-Path $scriptDir 'deploy') 'docker'
if (Test-Path -LiteralPath (Join-Path $repoComposeDir 'compose.yaml')) {
    $composeDir = $repoComposeDir
} elseif (Test-Path -LiteralPath (Join-Path $scriptDir 'compose.yaml')) {
    $composeDir = $scriptDir
} else {
    Write-Error 'Could not find deploy\docker\compose.yaml or compose.yaml next to deploy.ps1.'
    exit 1
}

$composeFile = Join-Path $composeDir 'compose.yaml'
$buildComposeFile = Join-Path $composeDir 'compose.build.yaml'
$defaultEnvFile = Join-Path $composeDir '.env'

$resolvedEnvFile = ''
if (-not [string]::IsNullOrWhiteSpace($EnvFile)) {
    if (-not (Test-Path -LiteralPath $EnvFile)) {
        Write-Error "Specified env file not found: $EnvFile"
        exit 1
    }
    $resolvedEnvFile = (Resolve-Path -LiteralPath $EnvFile).Path
} elseif (Test-Path -LiteralPath $defaultEnvFile) {
    $resolvedEnvFile = $defaultEnvFile
}

function Invoke-NativeCapture {
    param(
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    $prevPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $Command @Arguments 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPreference
    }
    $text = ($output | ForEach-Object { if ($null -ne $_) { $_.ToString() } }) -join "`n"
    return [PSCustomObject]@{
        ExitCode = $code
        Output   = $text
    }
}

function Get-EffectiveSetting {
    param(
        [Parameter(Mandatory = $true)][string]$Key,
        [Parameter(Mandatory = $true)][string]$DefaultValue
    )
    $envVal = [Environment]::GetEnvironmentVariable($Key)
    if (-not [string]::IsNullOrWhiteSpace($envVal)) {
        return $envVal.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($resolvedEnvFile) -and (Test-Path -LiteralPath $resolvedEnvFile)) {
        $lines = [System.IO.File]::ReadAllLines($resolvedEnvFile, [System.Text.UTF8Encoding]::new($false))
        $matched = $null
        foreach ($line in $lines) {
            if ($line -match ("^\s*" + [regex]::Escape($Key) + "=(.*)$")) {
                $matched = $Matches[1].Trim()
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($matched)) {
            if (($matched.StartsWith('"') -and $matched.EndsWith('"')) -or ($matched.StartsWith("'") -and $matched.EndsWith("'"))) {
                $matched = $matched.Substring(1, $matched.Length - 2)
            }
            if (-not [string]::IsNullOrWhiteSpace($matched)) {
                return $matched
            }
        }
    }
    return $DefaultValue
}

function Invoke-PreflightCheck {
    if ($env:OS -ne 'Windows_NT') {
        Write-Error 'deploy.ps1 is for Windows 11 x64 with Docker Desktop (WSL2 backend). On Ubuntu 24.04 x64, use ./deploy.sh.'
        exit 1
    }

    if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        Write-Error "v1 supports Windows 11 x64 (AMD64) only; detected architecture '$($env:PROCESSOR_ARCHITECTURE)' (ARM64 is not supported in v1)."
        exit 1
    }

    try {
        $osInfo = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
        if ($osInfo.ProductType -ne 1) {
            Write-Error 'Windows Server is not supported in v1. Use Windows 11 x64 with Docker Desktop (WSL2 backend) or Ubuntu 24.04 x64.'
            exit 1
        }
        if ([int]$osInfo.BuildNumber -lt 22000) {
            Write-Warning "v1 targets Windows 11 x64 (build 22000+); detected Windows build $($osInfo.BuildNumber). Continuing with Docker WSL2 checks."
        }
    } catch {
        Write-Warning 'Could not query Win32_OperatingSystem via CIM; continuing with WSL2 and Docker checks.'
    }

    $wslCmd = Get-Command wsl.exe -ErrorAction SilentlyContinue
    if (-not $wslCmd) {
        Write-Error 'wsl.exe was not found. Enable WSL2 and configure Docker Desktop to use the WSL2 backend.'
        exit 1
    }
    $wslCheck = Invoke-NativeCapture -Command $wslCmd.Source -Arguments @('--status')
    if ($wslCheck.ExitCode -ne 0) {
        $wslMessage = ($wslCheck.Output -replace "`0", '').Trim()
        Write-Error "WSL2 does not appear ready ('wsl --status' failed). Enable WSL2 before running Docker Desktop.`n$wslMessage"
        exit 1
    }

    $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
    if (-not $dockerCmd) {
        Write-Error 'docker CLI was not found on PATH. Install Docker Desktop for Windows with the WSL2 backend.'
        exit 1
    }

    $info = Invoke-NativeCapture -Command 'docker' -Arguments @('info', '--format', '{{.OSType}}|{{.Architecture}}|{{.OperatingSystem}}|{{.KernelVersion}}')
    if ($info.ExitCode -ne 0) {
        Write-Error "Cannot connect to Docker Desktop. Start Docker Desktop and wait for the Linux/WSL2 engine to be ready.`n$($info.Output)"
        exit 1
    }

    $parts = $info.Output.Trim().Split('|')
    $dockerOs = if ($parts.Length -ge 1) { $parts[0].Trim() } else { '' }
    $dockerArch = if ($parts.Length -ge 2) { $parts[1].Trim() } else { '' }
    $dockerEngineOs = if ($parts.Length -ge 3) { $parts[2].Trim() } else { '' }
    $dockerKernel = if ($parts.Length -ge 4) { $parts[3].Trim() } else { '' }

    if ($dockerOs -ne 'linux') {
        Write-Error "Docker Desktop must run Linux containers (WSL2 backend); detected OSType '$dockerOs'. Switch to Linux containers in Docker Desktop."
        exit 1
    }

    if ($dockerArch -ne 'x86_64' -and $dockerArch -ne 'amd64') {
        Write-Error "Docker engine must target x86_64/amd64; detected '$dockerArch' (ARM64 is not supported in v1)."
        exit 1
    }

    if ($dockerKernel -notmatch 'WSL2|microsoft-standard' -and $dockerEngineOs -notmatch 'Docker Desktop') {
        Write-Warning "v1 targets Docker Desktop's WSL2 backend; detected engine OS '$dockerEngineOs', kernel '$dockerKernel'."
    }

    $composeVer = Invoke-NativeCapture -Command 'docker' -Arguments @('compose', 'version')
    if ($composeVer.ExitCode -ne 0) {
        Write-Error "Docker Compose v2 ('docker compose') is unavailable.`n$($composeVer.Output)"
        exit 1
    }
}

function Get-ComposeBaseArgs {
    param([switch]$IncludeBuild)
    $argsList = @('compose', '--project-directory', $composeDir, '-f', $composeFile)
    if ($IncludeBuild) {
        $argsList += @('-f', $buildComposeFile)
    }
    if (-not [string]::IsNullOrWhiteSpace($resolvedEnvFile)) {
        $argsList += @('--env-file', $resolvedEnvFile)
    }
    return $argsList
}

function Get-LoginUrl {
    param(
        [Parameter(Mandatory = $true)][string[]]$ComposeArgs,
        [Parameter(Mandatory = $true)][string]$EffectivePort
    )
    $logArgs = $ComposeArgs + @('logs', '--no-color', '--tail=200', 'dsh-web')
    $res = Invoke-NativeCapture -Command 'docker' -Arguments $logArgs
    if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Output)) {
        return ''
    }
    $matchesList = [regex]::Matches($res.Output, 'dsh web:\s+(http://127\.0\.0\.1:3081/[^\s\)]+)')
    if ($matchesList.Count -eq 0) {
        return ''
    }
    $url = $matchesList[$matchesList.Count - 1].Groups[1].Value
    if ($EffectivePort -ne '3081') {
        $url = $url -replace '^http://127\.0\.0\.1:3081/', "http://127.0.0.1:$EffectivePort/"
    }
    return $url
}

function Show-AccessInfo {
    param(
        [Parameter(Mandatory = $true)][string[]]$ComposeArgs,
        [switch]$WaitForUrl
    )
    $effectivePort = Get-EffectiveSetting -Key 'DSH_PORT' -DefaultValue '3081'

    $url = ''
    $attempts = if ($WaitForUrl) { 15 } else { 1 }
    for ($i = 1; $i -le $attempts; $i++) {
        $url = Get-LoginUrl -ComposeArgs $ComposeArgs -EffectivePort $effectivePort
        if (-not [string]::IsNullOrWhiteSpace($url)) {
            break
        }
        if ($i -lt $attempts) {
            Start-Sleep -Seconds 1
        }
    }

    Write-Output ''
    Write-Output "Website entry (host loopback): http://127.0.0.1:${effectivePort}"
    if (-not [string]::IsNullOrWhiteSpace($url)) {
        Write-Output 'Private login link (contains credentials; do not share or commit):'
        Write-Output "  $url"
    } else {
        Write-Output 'Login link is not yet present in dsh-web logs. Run .\deploy.ps1 url or:'
        Write-Output "  docker compose -f `"$composeFile`" logs dsh-web"
    }
}

Invoke-PreflightCheck

$composeArgs = @(Get-ComposeBaseArgs)

switch ($Action) {
    'up' {
        if ($Build) {
            if (-not (Test-Path -LiteralPath $buildComposeFile)) {
                Write-Error "-Build requires $buildComposeFile and the repository source tree."
                exit 1
            }
            Write-Output 'Building versioned images locally from source...'
            $buildArgs = (Get-ComposeBaseArgs -IncludeBuild) + @('build')
            & docker @buildArgs
            if ($LASTEXITCODE -ne 0) {
                Write-Error 'Image build failed.'
                exit $LASTEXITCODE
            }
        }

        if ($Pull) {
            Write-Output 'Pulling versioned images...'
            $pullArgs = $composeArgs + @('pull')
            & docker @pullArgs
            if ($LASTEXITCODE -ne 0) {
                Write-Error 'Image pull failed.'
                exit $LASTEXITCODE
            }
        }

        Write-Output "Starting full-stack services via $composeFile..."
        $upArgs = $composeArgs + @('up', '-d', '--wait')
        & docker @upArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Output ''
            Write-Error (@(
                'Failed to start services.',
                'If prebuilt images are not published yet for your DAA_IMAGE_PREFIX/DAA_IMAGE_TAG, build locally with:',
                '  .\deploy.ps1 up -Build',
                'Inspect logs with: .\deploy.ps1 logs'
            ) -join "`n")
            exit $LASTEXITCODE
        }

        Write-Output ''
        Write-Output 'All services are healthy and ready:'
        $psArgs = $composeArgs + @('ps')
        & docker @psArgs
        Show-AccessInfo -ComposeArgs $composeArgs -WaitForUrl
    }
    'status' {
        $psArgs = $composeArgs + @('ps')
        & docker @psArgs
        exit $LASTEXITCODE
    }
    'url' {
        Show-AccessInfo -ComposeArgs $composeArgs
    }
    'logs' {
        $logArgs = $composeArgs + @('logs', '-f')
        if (-not [string]::IsNullOrWhiteSpace($Service)) {
            $logArgs += $Service
        }
        & docker @logArgs
        exit $LASTEXITCODE
    }
    'stop' {
        $stopArgs = $composeArgs + @('stop')
        & docker @stopArgs
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Write-Output 'Services stopped. Persistent volumes were preserved.'
    }
    'down' {
        $downArgs = $composeArgs + @('down')
        & docker @downArgs
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Write-Output 'Containers removed. Persistent volumes were preserved (no -v flag used).'
    }
}
