[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$fixtureRoot = 'D:\temp\NPL-controller-host-' + [Guid]::NewGuid().ToString('N')
$managerPath = Join-Path $PSScriptRoot 'NextPromptLab.ps1'

function Assert-Equal($Actual,$Expected,[string]$Label) {
    if ($Actual -ne $Expected) { throw "$Label expected [$Expected], got [$Actual]." }
}
function Assert-True([bool]$Condition,[string]$Label) { if (-not $Condition) { throw $Label } }

# Import the production functions without evaluating the installer's top-level
# entry point. The process host and error formatting are not duplicated here.
$tokens=$null; $errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($managerPath,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($name in @('Invoke-PredictionController','Get-ControllerFailureMessage')) {
    $functions=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true))
    Assert-Equal $functions.Count 1 ('production function '+$name)
    . ([scriptblock]::Create($functions[0].Extent.Text))
}

$childSource = @'
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public class ControllerHostFixture {
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    static string ReadLog(string path) {
        using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var reader = new StreamReader(file, Encoding.UTF8)) return reader.ReadToEnd();
    }
    static bool WaitFor(string logRoot, string stage, Func<bool> condition) {
        var clock = Stopwatch.StartNew();
        int attempts = 0;
        string lastReadError = "none";
        // Keep the child alive until the production host publishes the expected
        // state. Fixed sleeps can expire before its next disk flush or scheduling turn.
        do {
            attempts++;
            try {
                if (condition()) {
                    File.WriteAllText(Path.Combine(logRoot, stage + ".observed.txt"),
                        "elapsedMs=" + clock.ElapsedMilliseconds + "; attempts=" + attempts);
                    return true;
                }
            } catch (IOException error) { lastReadError = error.GetType().Name; }
            Thread.Sleep(25);
        } while (clock.ElapsedMilliseconds < 5000);
        File.WriteAllText(Path.Combine(logRoot, stage + ".timeout.txt"),
            "elapsedMs=" + clock.ElapsedMilliseconds + "; attempts=" + attempts + "; lastReadError=" + lastReadError);
        return false;
    }
    public static int Main(string[] args) {
        try {
            Console.OutputEncoding = new UTF8Encoding(false);
            var input = File.ReadAllLines(args[0]);
            var mode = input[0];
            var logRoot = input[1];
            var console = GetConsoleWindow().ToInt64();
            File.WriteAllText(Path.Combine(logRoot, "console.txt"), console.ToString());
            if (console != 0) return 98;
            if (mode == "empty-error") return 23;
            if (mode == "native-code") return unchecked((int)0xC0000135);
            if (mode == "empty-success") return 0;
            if (mode == "json-error") {
                Console.Error.WriteLine("{\"state\":\"error\",\"reason\":\"fixture-bootstrap-failed\",\"details\":{\"reason\":\"fixture-contract-missing\"}}");
                return 9;
            }
            if (mode != "ready" && mode != "fragmented-ready" && mode != "ready-no-status" && mode != "ready-no-log") return 97;
            if (mode == "fragmented-ready") {
                var raw = Console.OpenStandardOutput();
                var prefix = new byte[] { 0xF0, 0x9F, 0x98 };
                raw.Write(prefix, 0, prefix.Length); raw.Flush();
                var fragmentedLog = Path.Combine(logRoot, "launcher.stdout.log");
                if (!WaitFor(logRoot, "utf8-prefix", () => new FileInfo(fragmentedLog).Length >= 3)) return 94;
                var tail = new byte[4096]; tail[0] = 0x80;
                for (int i = 1; i < tail.Length; i++) tail[i] = (byte)'a';
                raw.Write(tail, 0, tail.Length); raw.Flush();
                if (!WaitFor(logRoot, "utf8-tail", () => new FileInfo(fragmentedLog).Length >= 4099)) return 94;
                Console.WriteLine();
            }
            Console.Write("partial-without-newline"); Console.Out.Flush();
            var stdoutPath = Path.Combine(logRoot, "launcher.stdout.log");
            if (mode != "ready-no-log" && !WaitFor(logRoot, "partial", () => ReadLog(stdoutPath).Contains("partial-without-newline"))) return 95;
            Console.WriteLine();
            Console.WriteLine("{\"state\":\"ready\",\"compatibility\":{\"state\":\"verified\",\"contract\":\"codex-live-v4\",\"profile\":\"codex-fixture\"}}");
            Console.Out.Flush();
            if (mode != "ready-no-status") {
                string lastStatus = "not-yet-read";
                if (!WaitFor(logRoot, "ready", () => {
                    lastStatus = ReadLog(Path.Combine(logRoot, "launcher.status.json"));
                    return Regex.IsMatch(lastStatus, "\"readyObserved\"\\s*:\\s*true") && Regex.IsMatch(lastStatus, "\"state\"\\s*:\\s*\"ready\"");
                })) {
                    File.WriteAllText(Path.Combine(logRoot, "ready-last-status.json"), lastStatus);
                    return 96;
                }
            } else if (!WaitFor(logRoot, "ready-log", () => ReadLog(stdoutPath).Contains("codex-live-v4"))) return 96;
            File.WriteAllText(Path.Combine(logRoot, "observed-live.txt"), "ready and partial stdout were visible while the child remained alive");
            Console.Error.WriteLine("{\"state\":\"error\",\"reason\":\"fixture-controller-failure\"}");
            return 17;
        } catch (Exception error) { Console.Error.WriteLine(error.GetType().Name); return 99; }
    }
}
'@

try {
    [void][IO.Directory]::CreateDirectory($fixtureRoot)
    $childPath = Join-Path $fixtureRoot 'controller-fixture.exe'
    $sourcePath = Join-Path $fixtureRoot 'controller-fixture.cs'
    [IO.File]::WriteAllText($sourcePath,$childSource,(New-Object Text.UTF8Encoding($true)))
    $compile = New-Object Diagnostics.ProcessStartInfo
    $compile.FileName = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $compile.Arguments = '/nologo /target:exe /out:"'+$childPath+'" "'+$sourcePath+'"'
    $compile.UseShellExecute=$false; $compile.CreateNoWindow=$true
    $compile.RedirectStandardOutput=$true; $compile.RedirectStandardError=$true
    $compiler = [Diagnostics.Process]::Start($compile)
    try {
        $compilerOut=$compiler.StandardOutput.ReadToEndAsync(); $compilerErr=$compiler.StandardError.ReadToEndAsync()
        if (-not $compiler.WaitForExit(10000)) { $compiler.Kill(); throw 'Fixture compiler timed out.' }
        if ($compiler.ExitCode -ne 0) { throw ($compilerOut.Result+$compilerErr.Result) }
    } finally { $compiler.Dispose() }
    $node = [pscustomobject]@{Source=$childPath;Version='isolated-fixture'}
    foreach ($mode in @('empty-error','native-code','empty-success','json-error','ready','fragmented-ready')) {
        $logRoot = Join-Path $fixtureRoot $mode
        [void][IO.Directory]::CreateDirectory($logRoot)
        $inputPath = Join-Path $logRoot 'input.txt'
        [IO.File]::WriteAllText($inputPath,($mode+"`r`n"+$logRoot),(New-Object Text.UTF8Encoding($false)))
        $status = Invoke-PredictionController -Node $node -ControllerPath $inputPath -WorkingDirectory $fixtureRoot -LaunchPort 49173 -LogRoot $logRoot
        $stored = Get-Content -LiteralPath (Join-Path $logRoot 'launcher.status.json') -Raw | ConvertFrom-Json
        Assert-Equal $status.exitCode $stored.exitCode ($mode+' persisted exit')
        Assert-Equal $stored.state 'exited' ($mode+' final state')
        Assert-Equal $stored.nodePath $childPath ($mode+' executable metadata')
        Assert-Equal $stored.port 49173 ($mode+' port metadata')
        Assert-True ($stored.pid -gt 0 -and $stored.startedUtc -and $stored.endedUtc) ($mode+' durable process identity')
        Assert-Equal (Get-Content -LiteralPath (Join-Path $logRoot 'console.txt') -Raw) '0' ($mode+' no console allocated')
        Assert-True ($null -eq (Get-Process -Id $stored.pid -ErrorAction SilentlyContinue)) ($mode+' child exited')
        foreach ($file in @('launcher.stdout.log','launcher.stderr.log','launcher.status.json')) {
            $handle = [IO.File]::Open((Join-Path $logRoot $file),[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
            $handle.Dispose()
        }
        $message = Get-ControllerFailureMessage $status $logRoot
        Assert-True ($message.Contains([string]$stored.exitCode) -and $message.Contains($stored.exitHex) -and $message.Contains($logRoot)) ($mode+' error dialog contains exit and log path')
        switch ($mode) {
            'empty-error' {
                Assert-Equal $stored.exitCode 23 'empty native exit'
                Assert-Equal $stored.reason 'controller-exited-without-output' 'empty output diagnosis'
                Assert-Equal $stored.stdoutBytes 0 'empty stdout count'
                Assert-Equal $stored.stderrBytes 0 'empty stderr count'
            }
            'native-code' {
                Assert-Equal $stored.exitCode -1073741515 'signed native exit'
                Assert-Equal $stored.exitHex '0xC0000135' 'native exit hex'
            }
            'empty-success' {
                Assert-Equal $stored.exitCode 0 'zero exit'
                Assert-Equal $stored.readyObserved $false 'zero exit is not readiness'
                Assert-Equal $stored.reason 'controller-ended-before-ready' 'zero exit before readiness diagnosis'
            }
            'json-error' {
                Assert-Equal $stored.exitCode 9 'JSON error exit'
                Assert-Equal $stored.reason 'fixture-bootstrap-failed' 'JSON reason retained'
                Assert-Equal $stored.detailReason 'fixture-contract-missing' 'JSON detail retained'
                Assert-True ($message.Contains('fixture-bootstrap-failed') -and $message.Contains('fixture-contract-missing')) 'error dialog contains both JSON reasons'
            }
            { $_ -eq 'ready' -or $_ -eq 'fragmented-ready' } {
                Assert-Equal $stored.exitCode 17 'ready fixture completed all live observations'
                Assert-Equal $stored.readyObserved $true 'ready persists after exit'
                Assert-True (Test-Path -LiteralPath (Join-Path $logRoot 'observed-live.txt')) 'ready and partial log visible before child exit'
                Assert-True ($stored.stdoutBytes -gt 0 -and $stored.stderrBytes -gt 0) 'both streams recorded'
                Assert-Equal $stored.reason 'fixture-controller-failure' 'later JSON failure retained'
                Assert-Equal $stored.loggingError $null 'stream decoder and logger stayed healthy'
            }
        }
        Write-Output ("PASS $mode`: exit="+$stored.exitCode+'; hex='+$stored.exitHex+'; ready='+$stored.readyObserved+'; console=0; logsReleased=true; reason='+$stored.reason)
    }
    foreach ($mode in @('ready-no-status','ready-no-log')) {
        $logRoot = Join-Path $fixtureRoot $mode
        [void][IO.Directory]::CreateDirectory($logRoot)
        $blocked = if ($mode -eq 'ready-no-status') { 'launcher.status.json' } else { 'launcher.stdout.log' }
        [void][IO.Directory]::CreateDirectory((Join-Path $logRoot $blocked))
        $inputPath = Join-Path $logRoot 'input.txt'
        [IO.File]::WriteAllText($inputPath,($mode+"`r`n"+$logRoot),(New-Object Text.UTF8Encoding($false)))
        $status = Invoke-PredictionController -Node $node -ControllerPath $inputPath -WorkingDirectory $fixtureRoot -LaunchPort 49173 -LogRoot $logRoot
        Assert-Equal $status.exitCode 17 ($mode+' child still completes')
        Assert-Equal $status.readyObserved $true ($mode+' readiness still parsed')
        Assert-True (-not [string]::IsNullOrEmpty($status.loggingError)) ($mode+' persistence failure retained')
        Assert-True ($status.stdoutReadBytes -gt 0 -and $status.stderrReadBytes -gt 0) ($mode+' both pipes still drained')
        Assert-True ($null -eq (Get-Process -Id $status.pid -ErrorAction SilentlyContinue)) ($mode+' child was awaited')
        Assert-True (Test-Path -LiteralPath (Join-Path $logRoot 'observed-live.txt')) ($mode+' child stayed alive through ready')
        if ($mode -eq 'ready-no-log') {
            Assert-Equal $status.stdoutBytes 0 'unwritten stdout is not counted as persisted'
            $stored=Get-Content -LiteralPath (Join-Path $logRoot 'launcher.status.json') -Raw | ConvertFrom-Json
            Assert-True (-not [string]::IsNullOrEmpty($stored.loggingError)) 'logging error persisted in available status file'
        }
        Write-Output ("PASS $mode`: exit=17; ready=True; loggingError=recorded; pipesDrained=true; childAwaited=true")
    }
    foreach ($observation in @(Get-ChildItem -LiteralPath $fixtureRoot -Filter '*.observed.txt' -File -Recurse)) {
        $label = $observation.FullName.Substring($fixtureRoot.Length + 1)
        Write-Output ('OBSERVED ' + $label + ': ' + [IO.File]::ReadAllText($observation.FullName))
    }
    Remove-Item -LiteralPath $childPath -Force
    Write-Output 'PASS: production controller host persists empty/native exits, streams partial logs and ready before exit, formats JSON reasons, creates no console, and releases files and child executable.'
} catch {
    $failure = $_
    Write-Output ('TEST FAILURE: ' + $failure.Exception.Message)
    # Preserve generated fixture logs before removing temporary executables.
    # The evidence contains only this isolated fixture's status/output, never
    # the user's actual controller logs or application process environment.
    try {
        $evidenceRoot = Join-Path (Split-Path -Parent $PSScriptRoot) ('verification\controller-host-failures\' + [IO.Path]::GetFileName($fixtureRoot))
        [void][IO.Directory]::CreateDirectory($evidenceRoot)
        foreach ($file in @(Get-ChildItem -LiteralPath $fixtureRoot -Recurse -File -ErrorAction SilentlyContinue)) {
            if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected evidence reparse point.' }
            if ($file.Extension -notin @('.txt','.json','.log','.cs')) { continue }
            $relative = $file.FullName.Substring($fixtureRoot.Length + 1)
            $destination = Join-Path $evidenceRoot $relative
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $destination))
            [IO.File]::Copy($file.FullName,$destination,$false)
        }
        [IO.File]::WriteAllText((Join-Path $evidenceRoot 'failure.txt'),($failure | Out-String),(New-Object Text.UTF8Encoding($true)))
        Write-Output ('FAILURE EVIDENCE: ' + $evidenceRoot)
    } catch { Write-Output ('FAILURE EVIDENCE ERROR: ' + $_.Exception.Message) }
    throw $failure
} finally {
    $full = [IO.Path]::GetFullPath($fixtureRoot)
    if ($full -notmatch '^D:\\temp\\NPL-controller-host-[a-f0-9]{32}$') { throw 'Unexpected fixture cleanup target.' }
    foreach ($owned in @(Get-Process -Name controller-fixture -ErrorAction SilentlyContinue)) {
        if ($owned.Path -ieq (Join-Path $full 'controller-fixture.exe')) {
            if (-not $owned.WaitForExit(3000)) { $owned.Kill(); [void]$owned.WaitForExit(1000) }
            $owned.Dispose()
        }
    }
    if (Test-Path -LiteralPath $full) {
        foreach ($item in @(Get-ChildItem -LiteralPath $full -Recurse -Force)) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected fixture reparse point.' }
        }
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}
