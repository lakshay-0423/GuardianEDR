param([Parameter(Mandatory)][string]$Directory, [switch]$Elevated, [string]$FixtureRoot = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
if (-not $Elevated) {
    $worker = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @(
        '-NoProfile', '-File', ('"' + $PSCommandPath + '"'), '-Elevated', '-Directory', ('"' + $Directory + '"')
    )
    $worker.WaitForExit()
    exit $worker.ExitCode
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Fixture launcher did not receive an elevated Windows token'
}
$state = (Resolve-Path -LiteralPath $Directory).Path
$configuration = Get-Content -Raw -LiteralPath (Join-Path $state 'environment.json') | ConvertFrom-Json
$backend = [uri]$configuration.GUARDIAN_AGENT_Registration__BackendBaseUrl
if ($backend.Scheme -ne 'http' -or -not $backend.IsLoopback -or $backend.UserInfo) { throw 'Fixture backend must be loopback HTTP' }
$executable = (Resolve-Path -LiteralPath (Join-Path $FixtureRoot '../../agent/bin/Debug/net8.0-windows/Guardian.Agent.exe')).Path
$allowed = @(
    'DOTNET_ENVIRONMENT','GUARDIAN_AGENT_Agent__StopOnInputClosed',
    'GUARDIAN_AGENT_Registration__BackendBaseUrl','GUARDIAN_AGENT_Registration__AllowLoopbackHttp',
    'GUARDIAN_AGENT_Registration__CredentialDirectory',
    'GUARDIAN_AGENT_ProcessMonitoring__Enabled','GUARDIAN_AGENT_ProcessMonitoring__ProcessNameFilter',
    'GUARDIAN_AGENT_FileMonitoring__Enabled','GUARDIAN_AGENT_FileMonitoring__MonitorDesktop',
    'GUARDIAN_AGENT_FileMonitoring__MonitorDownloads','GUARDIAN_AGENT_FileMonitoring__MonitorTemporaryDirectory',
    'GUARDIAN_AGENT_FileMonitoring__IncludeSubdirectories','GUARDIAN_AGENT_FileMonitoring__AdditionalPaths__0',
    'GUARDIAN_AGENT_NetworkMonitoring__Enabled','GUARDIAN_AGENT_NetworkMonitoring__IntervalSeconds',
    'GUARDIAN_AGENT_NetworkMonitoring__LoopbackFixtureProcessId',
    'GUARDIAN_AGENT_SecurityMonitoring__Enabled','GUARDIAN_AGENT_SecurityMonitoring__FixtureProcessName'
)
$start = [Diagnostics.ProcessStartInfo]::new($executable)
$start.WorkingDirectory = Split-Path $executable
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
foreach ($key in @($start.EnvironmentVariables.Keys)) {
    if ($key -like 'GUARDIAN_AGENT_*') { $start.EnvironmentVariables.Remove($key) }
}
foreach ($property in $configuration.PSObject.Properties) {
    if ($property.Name -in $allowed) { $start.EnvironmentVariables[$property.Name] = [string]$property.Value }
}
$log = [IO.FileStream]::new((Join-Path $state 'stdout.log'), 'CreateNew', 'Write', 'Read', 1)
$agent = $null
try {
    $agent = [Diagnostics.Process]::Start($start)
    $copy = $agent.StandardOutput.BaseStream.CopyToAsync($log)
    Set-Content -LiteralPath (Join-Path $state 'pid') -Value $agent.Id
    $deadline = [DateTime]::UtcNow.AddMinutes(7)
    while (-not $agent.HasExited -and -not (Test-Path -LiteralPath (Join-Path $state 'stop')) -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
    $agent.StandardInput.Close()
    if (-not $agent.WaitForExit(5000)) { $agent.Kill(); $agent.WaitForExit(); throw 'Fixture agent did not stop gracefully' }
    $copy.GetAwaiter().GetResult()
    exit $agent.ExitCode
} finally {
    if ($null -ne $agent) { $agent.Dispose() }
    $log.Dispose()
}
