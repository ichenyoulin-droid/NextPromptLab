[CmdletBinding()]
param([string]$HostPath = '')

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($HostPath)) {
    $HostPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'NextPromptLabHost.exe'
}
$testRoot = Join-Path 'D:\temp' ('NPL-package-host-' + [guid]::NewGuid().ToString('N'))
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
$utf8 = New-Object Text.UTF8Encoding($true)

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function Wait-Probe {
    param([string]$Path, [int]$TimeoutMilliseconds = 15000)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt $TimeoutMilliseconds) {
        if (Test-Path -LiteralPath $Path -PathType Leaf) {
            return Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
        }
        Start-Sleep -Milliseconds 100
    }
    throw ('Package fixture did not publish its probe: ' + $Path)
}

$probeScript = @'
[CmdletBinding()]
param([switch]$DirectPackageLaunch, [int]$Port = 0)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$fixture = Split-Path -Parent $PSScriptRoot
$env:TEMP = $env:TMP = $fixture
$utf8 = New-Object Text.UTF8Encoding($false)
$resultPath = Join-Path $fixture 'result.json'
$exitStatus = 0
try {
    if (-not $DirectPackageLaunch -or $Port -ne 49173) { throw 'Unexpected fixture command.' }
    Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PackageConsoleProbe {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    public static extern int GetCurrentPackageFullName(ref uint length, StringBuilder name);
}
"@
    $window = [PackageConsoleProbe]::GetConsoleWindow()
    [uint32]$length = 0
    $packageCode = [PackageConsoleProbe]::GetCurrentPackageFullName([ref]$length, $null)
    $packageName = ''
    if ($packageCode -eq 122 -and $length -gt 0) {
        $builder = New-Object Text.StringBuilder([int]$length)
        $packageCode = [PackageConsoleProbe]::GetCurrentPackageFullName([ref]$length, $builder)
        $packageName = $builder.ToString()
    }
    $parentId = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $PID)).ParentProcessId
    $probe = [ordered]@{
        processId = $PID
        parentProcessId = [int]$parentId
        port = $Port
        consoleAllocated = $window -ne [IntPtr]::Zero
        consoleVisible = $window -ne [IntPtr]::Zero -and [PackageConsoleProbe]::IsWindowVisible($window)
        packageCode = $packageCode
        packageFullName = $packageName
    }
    $temporary = Join-Path $fixture 'probe.tmp'
    [IO.File]::WriteAllText($temporary, ($probe | ConvertTo-Json -Compress), $utf8)
    [IO.File]::Move($temporary, (Join-Path $fixture 'probe.json'))
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path -LiteralPath (Join-Path $fixture 'release')) -and $clock.ElapsedMilliseconds -lt 15000) {
        Start-Sleep -Milliseconds 100
    }
    if ($clock.ElapsedMilliseconds -ge 15000) { throw 'Fixture release timed out.' }
} catch {
    $exitStatus = 1
    $failure = $_.Exception.Message
}
$result = [ordered]@{ exitStatus = $exitStatus }
if ($exitStatus -ne 0) { $result.message = $failure }
[IO.File]::WriteAllText($resultPath, ($result | ConvertTo-Json -Compress), $utf8)
exit $exitStatus
'@

function Invoke-Fixture {
    param([string]$Name, [bool]$UseNativeHost, $Package)
    $fixture = Join-Path $testRoot $Name
    $windows = Join-Path $fixture 'windows'
    [void][IO.Directory]::CreateDirectory($windows)
    $stub = Join-Path $windows 'NextPromptLab.ps1'
    [IO.File]::WriteAllText($stub, $probeScript, $utf8)
    $child = $null
    $parent = $null
    try {
        if ($UseNativeHost) {
            $command = Join-Path $fixture 'NextPromptLabHost.exe'
            [IO.File]::Copy($HostPath, $command, $false)
            $arguments = '--package-bootstrap 49173'
        } else {
            $command = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $arguments = '-ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $stub + '" -DirectPackageLaunch -Port 49173'
        }
        Write-Output ('COMMAND ' + $Name + ': Invoke-CommandInDesktopPackage -PackageFamilyName ' +
            $Package.PackageFamilyName + ' -AppId App -Command "' + $command + '" -Args "' + $arguments + '" -PreventBreakaway')
        Invoke-CommandInDesktopPackage -PackageFamilyName $Package.PackageFamilyName -AppId App `
            -Command $command -Args $arguments -PreventBreakaway
        $probe = Wait-Probe -Path (Join-Path $fixture 'probe.json')
        $child = [Diagnostics.Process]::GetProcessById([int]$probe.processId)
        $null = $child.Handle # Hold a process handle before allowing the fixture to exit.
        if ($UseNativeHost) {
            $parent = [Diagnostics.Process]::GetProcessById([int]$probe.parentProcessId)
            $null = $parent.Handle
            Assert-True ($parent.ProcessName -eq 'NextPromptLabHost') 'Probe was not started by the native GUI host.'
        }
        [IO.File]::WriteAllText((Join-Path $fixture 'release'), '', $utf8)
        Assert-True ($child.WaitForExit(5000)) 'Fixture PowerShell did not exit.'
        $childCode = $child.ExitCode
        if ($UseNativeHost) {
            Assert-True ($parent.WaitForExit(5000)) 'Native host did not exit after its child.'
            Assert-True ($parent.ExitCode -eq $childCode) 'Native host did not propagate its child exit code.'
        }
        $result = Wait-Probe -Path (Join-Path $fixture 'result.json') -TimeoutMilliseconds 1000
        Assert-True ($childCode -eq 0 -and $result.exitStatus -eq 0) 'Package fixture returned a failure.'
        Assert-True ($probe.port -eq 49173) 'The port was not forwarded intact.'
        Assert-True ($probe.packageCode -eq 0 -and $probe.packageFullName -eq $Package.PackageFullName) 'Child lost the expected package identity.'
        if ($UseNativeHost) {
            Assert-True (-not $probe.consoleAllocated -and -not $probe.consoleVisible) 'Native host allocated a console for its PowerShell child.'
        }
        Write-Output ('RESULT ' + $Name + ': consoleAllocated=' + $probe.consoleAllocated +
            '; consoleVisible=' + $probe.consoleVisible + '; packageIdentity=match; port=49173; childExit=' + $childCode +
            $(if ($UseNativeHost) { '; hostExit=' + $parent.ExitCode } else { '' }))
    } finally {
        # Release only this fixture. Never close or start the real Codex application.
        [IO.File]::WriteAllText((Join-Path $fixture 'release'), '', $utf8)
        if ($null -ne $child) {
            if (-not $child.HasExited) { [void]$child.WaitForExit(5000) }
            $child.Dispose()
        }
        if ($null -ne $parent) { $parent.Dispose() }
    }
}

try {
    Assert-True (Test-Path -LiteralPath $HostPath -PathType Leaf) 'Build NextPromptLabHost.exe before running this test.'
    $HostPath = [IO.Path]::GetFullPath($HostPath)
    $package = Get-AppxPackage -Name 'OpenAI.Codex' |
        Where-Object { $_.Name -eq 'OpenAI.Codex' } |
        Sort-Object Version -Descending | Select-Object -First 1
    Assert-True ($null -ne $package) 'The package-identity fixture requires an installed OpenAI.Codex package.'
    $manifest = Get-AppxPackageManifest -Package $package
    Assert-True (@($manifest.Package.Applications.Application | Where-Object { $_.Id -eq 'App' }).Count -eq 1) 'Expected package App entry is missing.'
    [void][IO.Directory]::CreateDirectory($testRoot)
    $env:TEMP = $env:TMP = $testRoot
    Invoke-Fixture -Name 'BASELINE' -UseNativeHost $false -Package $package
    Invoke-Fixture -Name 'MODIFIED' -UseNativeHost $true -Package $package
    Write-Output 'PASS: GUI package host preserves package identity and creates no console; only isolated PowerShell probes ran.'
} finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
    $resolved = [IO.Path]::GetFullPath($testRoot)
    if ($resolved -match '^D:\\temp\\NPL-package-host-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $resolved)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
