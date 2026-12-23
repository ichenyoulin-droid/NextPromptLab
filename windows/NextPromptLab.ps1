[CmdletBinding()]
param(
    [switch]$Status,
    [switch]$Install,
    [switch]$Restore,
    [switch]$Launch,
    [switch]$LaunchOriginal,
    [switch]$PackageLaunch,
    [switch]$DirectPackageLaunch,
    [switch]$EntranceStatus,
    [switch]$CreateDesktop,
    [switch]$OpenPinEntry,
    [switch]$Compatibility,
    [int]$Port = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:ShortcutMutex = $null
$script:ShortcutLock = $false
$script:CodeInstalled = 0
$script:CodeOriginal = 10
$script:CodePending = 11
$script:CodeConflict = 12
$script:CodeNoApp = 14
$script:CodeIoError = 15
$script:CodePrerequisite = 16
$script:CodeRunning = 20
$script:CodeUnsupportedVersion = 21
$script:CompatibilityAdapter = 'nextpromptlab-live-v4'
$script:CodeInvalid = 64
$script:ManagedDescription = 'NextPromptLab · Codex 预测入口'
$script:ManagedArguments = '--launch-codex'
$script:ProductRoot = Split-Path -Parent $PSScriptRoot
$script:LauncherPath = Join-Path $script:ProductRoot 'NextPromptLab.exe'

function Complete-Result {
    param([int]$Code, [string]$State, [string]$Message, $Details)
    $payload = [ordered]@{ state = $State; code = $Code; message = $Message }
    if ($null -ne $Details) { $payload.details = $Details }
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Write-Output ($payload | ConvertTo-Json -Depth 8 -Compress)
    Exit-ShortcutTransaction
    exit $Code
}

function Test-CodexRunning {
    if ($env:NPL_TEST_MODE -eq '1') { return $env:NPL_TEST_CODEX_RUNNING -eq '1' }
    return $null -ne (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Get-CodexCompatibility {
    param($Package)
    # This is a fresh file-contract inspection, not an allowlist or cached grant.
    $node=Get-LaunchPrerequisites
    $resources=if($env:NPL_TEST_MODE -eq '1'){
        if(-not $env:NPL_TEST_RESOURCES_DIR){throw 'Test mode requires NPL_TEST_RESOURCES_DIR.'}
        [IO.Path]::GetFullPath($env:NPL_TEST_RESOURCES_DIR)
    }else{Join-Path $Package.InstallLocation 'app\resources'}
    $checker=Join-Path $script:ProductRoot 'bin\check-compatibility.mjs'
    $version=[string]$Package.Version
    $report=[pscustomobject]@{schema=1;state='incompatible';compatible=$false;version=$version;reason='compatibility-check-failed';checks=@();fingerprint=$null;adapter=$script:CompatibilityAdapter}
    $probe=$null
    try{
        if($version -notmatch '^\d+\.\d+\.\d+\.\d+$'){$report.reason='package-version-invalid';throw 'Invalid package version metadata.'}
        if($resources.Contains('"') -or $checker.Contains('"')){$report.reason='package-path-invalid';throw 'Invalid package path metadata.'}
        $start=New-Object Diagnostics.ProcessStartInfo
        $start.FileName=$node.Source
        $start.Arguments='"'+$checker+'" --resources "'+$resources.TrimEnd('\')+'" --version '+$version
        $start.UseShellExecute=$false;$start.CreateNoWindow=$true
        $start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
        $probe=[Diagnostics.Process]::Start($start)
        if($null -eq $probe){throw 'Compatibility inspection did not start.'}
        $outTask=$probe.StandardOutput.ReadToEndAsync();$errTask=$probe.StandardError.ReadToEndAsync()
        if(-not $probe.WaitForExit(20000)){
            $probe.Kill();[void]$probe.WaitForExit(3000)
            $report.reason='compatibility-check-timeout'
            throw 'Compatibility inspection timed out.'
        }
        $text=$outTask.Result.Trim();$null=$errTask.Result
        if($text.Length -eq 0 -or $text.Length -gt 1048576){throw 'Invalid compatibility response length.'}
        $candidate=$text | ConvertFrom-Json
        if($candidate.schema -ne 1 -or $candidate.version -cne $version -or $candidate.adapter -cne $script:CompatibilityAdapter -or
            $candidate.compatible -isnot [bool] -or $candidate.reason -isnot [string] -or $candidate.reason.Length -gt 256 -or
            -not $candidate.PSObject.Properties['checks'] -or -not $candidate.PSObject.Properties['fingerprint']){throw 'Invalid compatibility response.'}
        if($probe.ExitCode -eq 0 -and $candidate.compatible -eq $true -and $candidate.state -eq 'candidate' -and $candidate.fingerprint -match '^[A-Fa-f0-9]{64}$'){
            $report=$candidate
        }elseif($probe.ExitCode -eq 21 -and $candidate.compatible -eq $false -and $candidate.state -eq 'incompatible'){
            $report=$candidate
        }else{throw 'Compatibility result and process status do not agree.'}
    }catch{
        # A failed or malformed inspection never permits prediction startup.
        $report.compatible=$false;$report.state='incompatible'
        $diagnostic=[string]$_.Exception.Message
        if($diagnostic.Length -gt 2048){$diagnostic=$diagnostic.Substring(0,2048)}
        $report | Add-Member -NotePropertyName diagnostic -NotePropertyValue $diagnostic -Force
    }finally{if($probe){$probe.Dispose()}}
    if($env:NPL_TEST_MODE -ne '1'){
        try{
            $directory=Join-Path $env:LOCALAPPDATA 'NextPromptLab\compatibility'
            Assert-RegularDirectory $directory -Create
            $temporary=Join-Path $directory ('.latest-'+[guid]::NewGuid().ToString('N')+'.json')
            $latest=Join-Path $directory 'latest.json'
            try{
                [IO.File]::WriteAllText($temporary,($report | ConvertTo-Json -Depth 10),(New-Object Text.UTF8Encoding($false)))
                if(Test-Path -LiteralPath $latest){Replace-FileAtomic $temporary $latest}else{[IO.File]::Move($temporary,$latest)}
            }finally{if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
        }catch{ # Reporting is optional; it is never used to authorize a launch.
        }
    }
    return $report
}

function Assert-CodexCompatible {
    param($Package)
    $report=Get-CodexCompatibility $Package
    if(-not $report.compatible){
        $error=New-Object InvalidOperationException(('当前 Codex 的接口结构检查未通过，预测服务没有启动。请更新 NextPromptLab。原因：'+$report.reason))
        $error.Data['NplCode']=$script:CodeUnsupportedVersion
        $error.Data['Compatibility']=$report
        throw $error
    }
}

function Get-LaunchPrerequisites {
    # Run before any shortcut/state mutation, and again before every launch.
    try {
        foreach ($relative in @('NextPromptLab.exe', 'NextPromptLabHost.exe', 'windows\NextPromptLab.ps1',
            'bin\nextpromptlab.mjs', 'live-controller.mjs', 'bin\check-compatibility.mjs', 'compatibility.mjs',
            'runtime\cockpit\predictions.js', 'runtime\cockpit\predictions_rspack.js',
            'runtime\cockpit\predictions_live.js', 'runtime\cockpit\service_rspack.js',
            'runtime\cockpit\prediction-contracts.json', 'vendor\acorn.mjs')) {
            $path = Join-Path $script:ProductRoot $relative
            if (-not (Test-RegularFile -LiteralPath $path) -or (Get-Item -LiteralPath $path).Length -eq 0) {
                throw "NextPromptLab runtime file is missing or empty: $relative"
            }
        }
        $nodePath = $null
        if ($env:NPL_TEST_MODE -eq '1' -and $env:NPL_TEST_NODE_PATH) {
            $nodePath = $env:NPL_TEST_NODE_PATH
        } else {
            $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $node) { $nodePath = $node.Source }
        }
        if (-not $nodePath -or -not (Test-RegularFile -LiteralPath $nodePath)) {
            throw 'Node.js 24 or later is required. Install Node.js and reopen NextPromptLab.'
        }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $nodePath
        $start.Arguments = '--version'
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $probe = [Diagnostics.Process]::Start($start)
        if ($null -eq $probe) { throw 'Node.js version check did not start.' }
        try {
            $outTask = $probe.StandardOutput.ReadToEndAsync()
            $errTask = $probe.StandardError.ReadToEndAsync()
            if (-not $probe.WaitForExit(5000)) {
                $probe.Kill()
                throw 'Node.js version check timed out.'
            }
            $versionText = $outTask.Result.Trim()
            if ($probe.ExitCode -ne 0 -or $versionText -notmatch '^v(\d+)\.\d+\.\d+$' -or
                [int]$Matches[1] -lt 24) {
                throw "Node.js 24 or later is required; detected [$versionText]."
            }
            return [pscustomobject]@{ Source = $nodePath; Version = $versionText }
        } finally { $probe.Dispose() }
    } catch {
        $_.Exception.Data['NplCode'] = $script:CodePrerequisite
        throw
    }
}

function Report-LaunchFailure {
    param([string]$Message, [switch]$Silent)
    try {
        $logRoot = if ($env:NPL_TEST_MODE -eq '1') {
            Join-Path (Get-Layout).StateRoot 'logs'
        } else { Join-Path $env:LOCALAPPDATA 'NextPromptLab\logs' }
        Assert-RegularDirectory -LiteralPath $logRoot -Create
        [IO.File]::WriteAllText((Join-Path $logRoot 'launcher.error.log'),
            ([DateTime]::UtcNow.ToString('o') + ' ' + $Message), (New-Object Text.UTF8Encoding($false)))
    } catch { # The visible error remains available if logging itself fails.
    }
    if (-not $Silent -and $env:NPL_TEST_MODE -ne '1') {
        try {
            Add-Type -AssemblyName PresentationFramework
            [void][Windows.MessageBox]::Show(('Codex 启动失败：' + $Message),
                'NextPromptLab', [Windows.MessageBoxButton]::OK, [Windows.MessageBoxImage]::Warning)
        } catch { }
    }
}

function Test-RegularFile {
    param([string]$LiteralPath)
    if (-not (Test-Path -LiteralPath $LiteralPath)) { return $false }
    $item = Get-Item -LiteralPath $LiteralPath -Force
    if ($item.PSIsContainer) { throw "Expected a file: $LiteralPath" }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Refusing a reparse-point file: $LiteralPath"
    }
    return $true
}

function Assert-RegularDirectory {
    param([string]$LiteralPath, [switch]$Create)
    if (-not (Test-Path -LiteralPath $LiteralPath)) {
        if (-not $Create) { throw "Directory is missing: $LiteralPath" }
        [void][IO.Directory]::CreateDirectory($LiteralPath)
    }
    $item = Get-Item -LiteralPath $LiteralPath -Force
    if (-not $item.PSIsContainer -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Unsafe directory: $LiteralPath"
    }
}

function Replace-FileAtomic {
    param([string]$Source, [string]$Destination)
    $replacementBackup = Join-Path (Split-Path -Parent $Destination) `
        ('.npl-replaced-' + [guid]::NewGuid().ToString('N') + '.bak')
    try {
        [IO.File]::Replace($Source, $Destination, $replacementBackup, $true)
    } finally {
        if (Test-Path -LiteralPath $replacementBackup) {
            Remove-Item -LiteralPath $replacementBackup -Force
        }
    }
}

function Get-Layout {
    $testMode = $env:NPL_TEST_MODE -eq '1'
    if ($testMode) {
        if ([string]::IsNullOrWhiteSpace($env:NPL_TEST_PROGRAMS_DIR) -or
            [string]::IsNullOrWhiteSpace($env:NPL_TEST_STATE_DIR)) {
            throw 'Test mode requires NPL_TEST_PROGRAMS_DIR and NPL_TEST_STATE_DIR.'
        }
        $programs = [IO.Path]::GetFullPath($env:NPL_TEST_PROGRAMS_DIR)
        $stateRoot = [IO.Path]::GetFullPath($env:NPL_TEST_STATE_DIR)
        Assert-RegularDirectory -LiteralPath $programs
    } else {
        $programs = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
        if ([string]::IsNullOrWhiteSpace($programs)) { throw 'The current-user Programs folder is unavailable.' }
        $programs = [IO.Path]::GetFullPath($programs)
        $stateRoot = Join-Path $env:LOCALAPPDATA 'NextPromptLab\shortcut-v1'
    }
    [pscustomobject]@{
        TestMode = $testMode
        Desktop = if ($testMode) { if ($env:NPL_TEST_DESKTOP_DIR) { [IO.Path]::GetFullPath($env:NPL_TEST_DESKTOP_DIR) } else { Join-Path (Split-Path -Parent $programs) 'Desktop' } } else { [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory) }
        Taskbar = if ($testMode) { if ($env:NPL_TEST_TASKBAR_DIR) { [IO.Path]::GetFullPath($env:NPL_TEST_TASKBAR_DIR) } else { Join-Path (Split-Path -Parent $programs) 'Taskbar' } } else { Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar' }
        Programs = $programs
        StateRoot = [IO.Path]::GetFullPath($stateRoot)
        LinkPath = Join-Path $programs 'ChatGPT.lnk'
        BackupPath = Join-Path $stateRoot 'ChatGPT.lnk.original'
        ManifestPath = Join-Path $stateRoot 'state.json'
    }
}

function Get-CodexPackage {
    param([switch]$AllowMissing)
    if ($env:NPL_TEST_MODE -eq '1') {
        $testExe = $env:NPL_TEST_CODEX_EXE
        if ([string]::IsNullOrWhiteSpace($testExe) -or -not (Test-RegularFile -LiteralPath $testExe)) {
            if ($AllowMissing) { return $null }
            throw 'The isolated Codex fixture is missing.'
        }
        return [pscustomobject]@{
            Name = 'OpenAI.Codex'
            Version = if ($env:NPL_TEST_CODEX_VERSION) { $env:NPL_TEST_CODEX_VERSION } else { '26.1215.9514.0' }
            PackageFamilyName = 'OpenAI.Codex_test'
            AppId = 'App'
            InstallLocation = Split-Path -Parent $testExe
            Executable = [IO.Path]::GetFullPath($testExe)
            TestMode = $true
        }
    }
    $package = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq 'OpenAI.Codex' } |
        Sort-Object -Property Version -Descending |
        Select-Object -First 1
    if ($null -eq $package) {
        if ($AllowMissing) { return $null }
        throw 'The OpenAI.Codex package is not installed.'
    }
    $executable = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
    if (-not (Test-RegularFile -LiteralPath $executable)) {
        if ($AllowMissing) { return $null }
        throw 'The installed OpenAI.Codex package has no ChatGPT.exe.'
    }
    $manifest = Get-AppxPackageManifest -Package $package
    $applications = @($manifest.Package.Applications.Application | Where-Object {
        $value = ([string]$_.Executable).Replace('\', '/')
        $value -eq 'app/ChatGPT.exe' -and ([string]$_.Id) -ne 'Skydive'
    })
    if ($applications.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$applications[0].Id)) {
        if ($AllowMissing) { return $null }
        throw 'The OpenAI.Codex main application identity is ambiguous.'
    }
    [pscustomobject]@{
        Name = $package.Name
        Version = $package.Version.ToString()
        PackageFamilyName = $package.PackageFamilyName
        AppId = [string]$applications[0].Id
        InstallLocation = $package.InstallLocation
        Executable = [IO.Path]::GetFullPath($executable)
        TestMode = $false
    }
}

function Get-ScanRoots {
    param($Layout)
    $roots=@()
    if($Layout.TestMode){
        $roots+= [pscustomobject]@{Path=$Layout.Programs;Surface='start-menu';Recursive=$true}
        if($env:NPL_TEST_SCAN_ROOTS){foreach($path in (ConvertFrom-Json $env:NPL_TEST_SCAN_ROOTS)){$roots+=[pscustomobject]@{Path=[IO.Path]::GetFullPath([string]$path);Surface='other';Recursive=$true}}}
        foreach($pair in @(@($Layout.Desktop,'desktop'),@($Layout.Taskbar,'taskbar'))){if($pair[0]){$roots+=[pscustomobject]@{Path=$pair[0];Surface=$pair[1];Recursive=$false}}}
    }else{
        foreach($name in @('Programs','CommonPrograms','StartMenu','CommonStartMenu','Startup','CommonStartup','DesktopDirectory','CommonDesktopDirectory')){
            $path=[Environment]::GetFolderPath([Environment+SpecialFolder]::$name)
            if($path){$roots+=[pscustomobject]@{Path=$path;Surface=if($name -match 'Desktop'){'desktop'}else{'start-menu'};Recursive=($name -in @('Programs','CommonPrograms','StartMenu','CommonStartMenu'))}}
        }
        $roots+=[pscustomobject]@{Path=(Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch');Surface='quick-launch';Recursive=$true}
        $roots+=[pscustomobject]@{Path=(Join-Path $env:USERPROFILE 'Links');Surface='other';Recursive=$false}
        $roots+=[pscustomobject]@{Path=$Layout.Taskbar;Surface='taskbar';Recursive=$false}
    }
    return @($roots | Sort-Object Path -Unique)
}

function Get-ShortcutInfo {
    param([string]$LiteralPath,$ShortcutShell=$null,$ShellApplication=$null,[switch]$ReadVirtualIdentity)
    if(-not(Test-RegularFile $LiteralPath)){return $null}
    $ownsShell=$null -eq $ShortcutShell;$ownsApp=$null -eq $ShellApplication
    $shell=if($ownsShell){New-Object -ComObject WScript.Shell}else{$ShortcutShell}
    $app=$ShellApplication
    try{
        $link=$shell.CreateShortcut($LiteralPath)
        $aumid=''
        # Resolve shell properties only for targetless virtual application links.
        # Ordinary links can carry remote targets or slow shell extensions.
        if($ReadVirtualIdentity -and [string]::IsNullOrWhiteSpace([string]$link.TargetPath)){
            if($ownsApp){$app=New-Object -ComObject Shell.Application}
            $folder=$app.Namespace((Split-Path -Parent $LiteralPath))
            if($null -ne $folder){$item=$folder.ParseName((Split-Path -Leaf $LiteralPath));if($null -ne $item){$aumid=[string]$item.ExtendedProperty('System.AppUserModel.ID')}}
        }
        [pscustomobject]@{TargetPath=[string]$link.TargetPath;Arguments=[string]$link.Arguments;WorkingDirectory=[string]$link.WorkingDirectory;Description=[string]$link.Description;IconLocation=[string]$link.IconLocation;Aumid=$aumid}
    }finally{
        if($ownsApp -and $app){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)}
        if($ownsShell){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
    }
}

function Test-SamePath {
    param([string]$Left,[string]$Right)
    if(-not $Left -or -not $Right){return $false}
    try{return [string]::Equals([IO.Path]::GetFullPath($Left),[IO.Path]::GetFullPath($Right),[StringComparison]::OrdinalIgnoreCase)}catch{return $false}
}

function Test-ManagedLink {
    param([string]$LiteralPath,[string]$ManagedTarget)
    $info=Get-ShortcutInfo $LiteralPath
    return $null -ne $info -and (Test-SamePath $info.TargetPath $ManagedTarget) -and $info.Arguments -eq $script:ManagedArguments -and $info.Description -eq $script:ManagedDescription
}

function Test-CodexShortcut {
    param($Info,$Package)
    if($null -eq $Info){return $false}
    if($null -ne $Package -and (Test-SamePath $Info.TargetPath $Package.Executable)){return $true}
    if($Info.TargetPath -match '(?i)[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]ChatGPT\.exe$'){return $true}
    if($Info.Aumid -eq 'com.openai.codex' -or $Info.Aumid -match '^OpenAI\.Codex_[^!]+!App$'){return $true}
    if([IO.Path]::GetFileName($Info.TargetPath) -ieq 'explorer.exe' -and $Info.Arguments -match '(?i)^\s*"?shell:AppsFolder\\(?:OpenAI\.Codex_[^!\s"]+!App|com\.openai\.codex)"?\s*$'){return $true}
    return [IO.Path]::GetFileName($Info.TargetPath) -ieq 'NextPromptLab.exe' -and $Info.Arguments -eq $script:ManagedArguments -and $Info.Description -eq $script:ManagedDescription
}

function Find-CodexShortcuts {
    param($Layout,$Package)
    $seen=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $found=@()
    $shell=New-Object -ComObject WScript.Shell
    $app=$null
    try{
    $app=New-Object -ComObject Shell.Application
    foreach($root in (Get-ScanRoots $Layout)){
        if(-not(Test-Path -LiteralPath $root.Path -PathType Container)){continue}
        $queue=New-Object 'Collections.Generic.Queue[string]';$queue.Enqueue($root.Path)
        while($queue.Count){
            $directory=$queue.Dequeue()
            if(-not $seen.Add([IO.Path]::GetFullPath($directory))){continue}
            $item=Get-Item -LiteralPath $directory -Force
            if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){continue}
            foreach($child in (Get-ChildItem -LiteralPath $directory -Force -ErrorAction Stop)){
                if(($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){continue}
                if($child.PSIsContainer){if($root.Recursive){$queue.Enqueue($child.FullName)};continue}
                if($child.Extension -ine '.lnk'){continue}
                $info=Get-ShortcutInfo $child.FullName $shell $app -ReadVirtualIdentity
                if(Test-CodexShortcut $info $Package){
                    $surface=$root.Surface
                    if($Layout.Taskbar -and $child.FullName.StartsWith($Layout.Taskbar+'\',[StringComparison]::OrdinalIgnoreCase)){$surface='taskbar'}
                    if($Layout.Desktop -and $child.FullName.StartsWith($Layout.Desktop+'\',[StringComparison]::OrdinalIgnoreCase)){$surface='desktop'}
                    $found+=[pscustomobject]@{Path=$child.FullName;Surface=$surface;Info=$info}
                }
            }
        }
    }
    return @($found | Sort-Object Path -Unique)
    }finally{
        if($app){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)}
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
    }
}

function Write-ManifestAtomic {
    param($Layout,$Manifest)
    Assert-RegularDirectory $Layout.StateRoot -Create
    $temporary=Join-Path $Layout.StateRoot ('.state-'+[guid]::NewGuid().ToString('N')+'.tmp')
    try{
        [IO.File]::WriteAllText($temporary,($Manifest | ConvertTo-Json -Depth 10),(New-Object Text.UTF8Encoding($false)))
        if(Test-Path -LiteralPath $Layout.ManifestPath){Replace-FileAtomic $temporary $Layout.ManifestPath}else{[IO.File]::Move($temporary,$Layout.ManifestPath)}
    }finally{if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
}

function Read-Manifest {
    param($Layout)
    if(-not(Test-RegularFile $Layout.ManifestPath)){return $null}
    $manifest=Get-Content -Raw -LiteralPath $Layout.ManifestPath -Encoding UTF8 | ConvertFrom-Json
    if($manifest.format -eq 1){
        if(-not(Test-SamePath $manifest.linkPath $Layout.LinkPath)){throw 'Legacy manifest path mismatch.'}
        $targets=@([string]$manifest.managedTarget)
        if($manifest.PSObject.Properties['previousManagedTarget']){$targets+= [string]$manifest.previousManagedTarget}
        $hashes=@();foreach($target in $targets){if(Test-ManagedLink $Layout.LinkPath $target){$hashes=@((Get-FileHash -LiteralPath $Layout.LinkPath).Hash);break}}
        $entry=[pscustomobject]@{linkPath=$Layout.LinkPath;originalExisted=[bool]$manifest.originalExisted;originalSha256=$manifest.originalSha256;backupFile='ChatGPT.lnk.original';managedHashes=$hashes;managedTarget=[string]$manifest.managedTarget;stageFile='legacy-stage.lnk'}
        $manifest=[pscustomobject]@{format=2;phase='installed';createdUtc=$manifest.createdUtc;codexVersion=$manifest.codexVersion;entries=@($entry)}
    }
    if($manifest.format -ne 2 -or $manifest.phase -notin @('installing','installed','restoring','restored') -or $null -eq $manifest.entries){throw 'Invalid shortcut manifest.'}
    $unique=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach($entry in @($manifest.entries)){
        if(-not[IO.Path]::IsPathRooted([string]$entry.linkPath) -or [IO.Path]::GetExtension([string]$entry.linkPath) -ine '.lnk' -or -not $unique.Add([IO.Path]::GetFullPath($entry.linkPath))){throw 'Invalid shortcut record path.'}
        foreach($name in @([string]$entry.backupFile,[string]$entry.stageFile)){if(-not $name -or [IO.Path]::GetFileName($name) -ne $name){throw 'Invalid shortcut backup path.'}}
    }
    return $manifest
}

function Get-EntryState {
    param($Layout,$Entry)
    $current=if(Test-RegularFile $Entry.linkPath){(Get-FileHash -LiteralPath $Entry.linkPath).Hash}else{$null}
    if($Entry.originalExisted -and $current -eq $Entry.originalSha256){return 'original'}
    if(-not $Entry.originalExisted -and $null -eq $current){return 'original'}
    if($current -and $current -in @($Entry.managedHashes)){
        if($Entry.originalExisted){
            $backup=Join-Path $Layout.StateRoot $Entry.backupFile
            if(-not(Test-RegularFile $backup) -or (Get-FileHash -LiteralPath $backup).Hash -ne $Entry.originalSha256){return 'conflict'}
        }
        return 'managed'
    }
    return 'conflict'
}

function Get-State {
    param($Layout)
    $manifest=Read-Manifest $Layout
    if($null -eq $manifest){return [pscustomobject]@{Code=10;Name='original';Manifest=$null;Count=0}}
    $states=@($manifest.entries | ForEach-Object {Get-EntryState $Layout $_})
    if($states -contains 'conflict'){return [pscustomobject]@{Code=12;Name='conflict';Manifest=$manifest;Count=$states.Count}}
    $complete=$manifest.phase -eq 'installed' -and @($states | Where-Object {$_ -ne 'managed'}).Count -eq 0
    return [pscustomobject]@{Code=if($complete){0}else{11};Name=if($complete){'installed'}else{'pending'};Manifest=$manifest;Count=$states.Count}
}

function Get-KnownManagedTargets {
    param($Manifest)
    $targets=@($script:LauncherPath)
    if($Manifest){
        $targets+=@($Manifest.entries | ForEach-Object {[string]$_.managedTarget})
        if($Manifest.PSObject.Properties['knownManagedTargets']){$targets+=@($Manifest.knownManagedTargets)}
    }
    return @($targets | Where-Object {$_} | Select-Object -Unique)
}

function Test-OwnedManagedShortcut {
    param($Info,[string[]]$KnownTargets)
    if($null -eq $Info -or $Info.Arguments -ne $script:ManagedArguments -or $Info.Description -ne $script:ManagedDescription){return $false}
    foreach($target in $KnownTargets){if(Test-SamePath $Info.TargetPath $target){return $true}}
    return $false
}

function Enter-ShortcutTransaction {
    param($Layout)
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$key=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Layout.StateRoot.ToUpperInvariant())))).Replace('-','')}finally{$sha.Dispose()}
    $script:ShortcutMutex=New-Object Threading.Mutex($false,('Local\NextPromptLab.Shortcuts.'+$key))
    try{$script:ShortcutLock=$script:ShortcutMutex.WaitOne(5000)}catch [Threading.AbandonedMutexException]{$script:ShortcutLock=$true}
    if(-not $script:ShortcutLock){throw 'Another shortcut operation is in progress.'}
}

function Exit-ShortcutTransaction {
    if($script:ShortcutMutex){if($script:ShortcutLock){$script:ShortcutMutex.ReleaseMutex()};$script:ShortcutMutex.Dispose();$script:ShortcutMutex=$null;$script:ShortcutLock=$false}
}

function New-ManagedStage {
    param($Layout,$Entry,$Package)
    $stage=Join-Path $Layout.StateRoot $Entry.stageFile
    if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Force}
    if(Test-RegularFile $Entry.linkPath){[IO.File]::Copy($Entry.linkPath,$stage,$false)}
    $shell=New-Object -ComObject WScript.Shell
    try{
        $link=$shell.CreateShortcut($stage)
        $link.TargetPath=$script:LauncherPath;$link.Arguments=$script:ManagedArguments
        $link.WorkingDirectory=$script:ProductRoot;$link.Description=$script:ManagedDescription;$link.IconLocation=$Package.Executable+',0';$link.Save()
    }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
    if(-not(Test-ManagedLink $stage $script:LauncherPath)){throw 'Prepared shortcut did not verify.'}
    return (Get-FileHash -LiteralPath $stage).Hash
}

function Notify-ShortcutChanged {
    param($Layout,[string]$Path)
    if($Layout.TestMode){return}
    if(-not ('NextPromptLab.ShortcutShell' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace NextPromptLab {
    public static class ShortcutShell {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        public static extern void SHChangeNotify(uint eventId, uint flags, string item1, IntPtr item2);
    }
}
'@
    }
    [NextPromptLab.ShortcutShell]::SHChangeNotify(0x00002000,0x00002005,$Path,[IntPtr]::Zero)
    [NextPromptLab.ShortcutShell]::SHChangeNotify(0x00001000,0x00002005,(Split-Path -Parent $Path),[IntPtr]::Zero)
}

function Install-Shortcut {
    param($Layout,$Package,[string]$CreatePath)
    $state=Get-State $Layout
    if($state.Code -eq 12){return 12}
    if($state.Manifest -and $state.Manifest.phase -in @('restoring','restored')){return 11}
    $manifest=$state.Manifest
    if(-not $manifest){$manifest=[pscustomobject]@{format=2;phase='installing';createdUtc=[DateTime]::UtcNow.ToString('o');codexVersion=[string]$Package.Version;entries=@()}}
    $knownTargets=@(Get-KnownManagedTargets $manifest)
    $manifest | Add-Member -NotePropertyName knownManagedTargets -NotePropertyValue $knownTargets -Force
    $entries=@($manifest.entries)
    $paths=@(Find-CodexShortcuts $Layout $Package | ForEach-Object {$_.Path})
    if($CreatePath){$paths+= $CreatePath}
    foreach($path in $paths){
        if(@($entries | Where-Object {Test-SamePath $_.linkPath $path}).Count){continue}
        $exists=Test-RegularFile $path
        $derived=$exists -and (Test-OwnedManagedShortcut (Get-ShortcutInfo $path) $knownTargets)
        $id=[guid]::NewGuid().ToString('N')
        $entries+=[pscustomobject]@{linkPath=[IO.Path]::GetFullPath($path);originalExisted=($exists -and -not $derived);originalSha256=if($exists -and -not $derived){(Get-FileHash -LiteralPath $path).Hash}else{$null};backupFile=$id+'.original';managedHashes=if($derived){@((Get-FileHash -LiteralPath $path).Hash)}else{@()};managedTarget=$script:LauncherPath;stageFile=$id+'.lnk'}
    }
    if(-not $entries.Count){$manifest.entries=@();$manifest.phase='installed';Write-ManifestAtomic $Layout $manifest;return 0}
    # Preflight every tracked path before modifying any shortcut.
    foreach($entry in $entries){if((Get-EntryState $Layout $entry) -eq 'conflict'){return 12}}
    $manifest.entries=$entries;$manifest.phase='installing';$manifest.codexVersion=[string]$Package.Version
    Write-ManifestAtomic $Layout $manifest
    $expected=@{};$prepared=@{}
    foreach($entry in $entries){
        $path=$entry.linkPath
        $expected[$path]=if(Test-RegularFile $path){(Get-FileHash -LiteralPath $path).Hash}else{$null}
        if($entry.originalExisted){
            $backup=Join-Path $Layout.StateRoot $entry.backupFile
            if(-not(Test-RegularFile $backup)){
                if($expected[$path] -ne $entry.originalSha256){throw 'Original changed before backup.'}
                [IO.File]::Copy($path,$backup,$false)
            }
            if((Get-FileHash -LiteralPath $backup).Hash -ne $entry.originalSha256){throw 'Original backup is invalid.'}
        }
        $prepared[$path]=New-ManagedStage $Layout $entry $Package
        $entry.managedHashes=@(@($entry.managedHashes)+@($prepared[$path]) | Select-Object -Unique)
        $entry.managedTarget=$script:LauncherPath
    }
    Write-ManifestAtomic $Layout $manifest
    if($Layout.TestMode -and $env:NPL_TEST_INSTALL_FAIL_STAGE -eq 'journal'){throw 'Injected interruption after journal.'}
    # Check the whole set again before the first replacement.
    foreach($entry in $entries){$now=if(Test-RegularFile $entry.linkPath){(Get-FileHash -LiteralPath $entry.linkPath).Hash}else{$null};if($now -ne $expected[$entry.linkPath]){return 12}}
    $index=0
    foreach($entry in $entries){
        $path=$entry.linkPath;$now=if(Test-RegularFile $path){(Get-FileHash -LiteralPath $path).Hash}else{$null}
        if($now -ne $expected[$path]){return 12}
        $stage=Join-Path $Layout.StateRoot $entry.stageFile
        $temporary=Join-Path (Split-Path -Parent $path) ('.npl-'+[guid]::NewGuid().ToString('N')+'.lnk')
        try{[IO.File]::Copy($stage,$temporary,$false);if(Test-Path -LiteralPath $path){Replace-FileAtomic $temporary $path}else{[IO.File]::Move($temporary,$path)}}finally{if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
        if((Get-FileHash -LiteralPath $path).Hash -ne $prepared[$path]){throw 'Installed shortcut verification failed.'}
        Notify-ShortcutChanged $Layout $path
        $index++;if($Layout.TestMode -and $env:NPL_TEST_INSTALL_FAIL_STAGE -eq ('link:'+ $index)){throw 'Injected interruption after link.'}
    }
    foreach($entry in $entries){$entry.managedHashes=@($prepared[$entry.linkPath]);$stage=Join-Path $Layout.StateRoot $entry.stageFile;if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Force}}
    $manifest.phase='installed';Write-ManifestAtomic $Layout $manifest
    return 0
}

function Restore-Shortcut {
    param($Layout)
    if(Test-CodexRunning){return 20}
    $state=Get-State $Layout
    if($state.Code -eq 10){return 0}
    if($state.Code -eq 12){return 12}
    $manifest=$state.Manifest
    $knownTargets=@(Get-KnownManagedTargets $manifest)
    # Windows can copy a managed source into TaskBar only after installation.
    # Such copies have no pre-install original and must be removed on restore.
    foreach($found in @(Find-CodexShortcuts $Layout $null)){
        if(@($manifest.entries | Where-Object {Test-SamePath $_.linkPath $found.Path}).Count){continue}
        if(Test-OwnedManagedShortcut $found.Info $knownTargets){
            $id=[guid]::NewGuid().ToString('N')
            $manifest.entries=@($manifest.entries)+@([pscustomobject]@{linkPath=$found.Path;originalExisted=$false;originalSha256=$null;backupFile=$id+'.original';managedHashes=@((Get-FileHash -LiteralPath $found.Path).Hash);managedTarget=$found.Info.TargetPath;stageFile=$id+'.lnk'})
        }
    }
    # Accept already-restored records so interrupted restore can continue.
    foreach($entry in @($manifest.entries)){if((Get-EntryState $Layout $entry) -eq 'conflict'){return 12}}
    $manifest.phase='restoring';Write-ManifestAtomic $Layout $manifest
    $index=0
    foreach($entry in @($manifest.entries)){
        $current=Get-EntryState $Layout $entry
        if($current -eq 'conflict'){return 12}
        if($current -eq 'managed'){
            if(Test-CodexRunning){return 20}
            if($entry.originalExisted){
                $temporary=Join-Path (Split-Path -Parent $entry.linkPath) ('.npl-restore-'+[guid]::NewGuid().ToString('N')+'.lnk')
                try{[IO.File]::Copy((Join-Path $Layout.StateRoot $entry.backupFile),$temporary,$false);if((Get-EntryState $Layout $entry) -ne 'managed'){return 12};Replace-FileAtomic $temporary $entry.linkPath}finally{if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
            }else{Remove-Item -LiteralPath $entry.linkPath -Force}
        }
        if((Get-EntryState $Layout $entry) -ne 'original'){throw 'Restored shortcut verification failed.'}
        Notify-ShortcutChanged $Layout $entry.linkPath
        $index++;if($Layout.TestMode -and $env:NPL_TEST_RESTORE_FAIL_AFTER -eq [string]$index){throw 'Injected interruption during restore.'}
    }
    $manifest.phase='restored';Write-ManifestAtomic $Layout $manifest
    foreach($entry in @($manifest.entries)){foreach($file in @($entry.backupFile,$entry.stageFile)){$path=Join-Path $Layout.StateRoot $file;if(Test-Path -LiteralPath $path){Remove-Item -LiteralPath $path -Force}}}
    Remove-Item -LiteralPath $Layout.ManifestPath -Force
    if(@(Get-ChildItem -LiteralPath $Layout.StateRoot -Force).Count -eq 0){Remove-Item -LiteralPath $Layout.StateRoot -Force}
    return 0
}

function Get-EntranceStatus {
    param($Layout,$Package)
    $links=@(Find-CodexShortcuts $Layout $Package)
    $desktop=@($links | Where-Object {$_.Surface -eq 'desktop'}).Count
    $taskbar=@($links | Where-Object {$_.Surface -eq 'taskbar'}).Count
    $mask=0;if(-not $desktop){$mask=$mask -bor 1};if(-not $taskbar){$mask=$mask -bor 2}
    return [pscustomobject]@{Code=(32+$mask);Desktop=$desktop;Taskbar=$taskbar;Links=$links;MissingMask=$mask}
}

function New-DesktopEntrance {
    param($Layout,$Package)
    Assert-RegularDirectory $Layout.Desktop -Create
    $existing=@(Find-CodexShortcuts $Layout $Package | Where-Object {$_.Surface -eq 'desktop'})
    if($existing.Count){return Install-Shortcut $Layout $Package}
    for($n=1;$n -le 100;$n++){
        $name=if($n -eq 1){'ChatGPT (NextPromptLab).lnk'}else{'ChatGPT (NextPromptLab '+$n+').lnk'}
        $path=Join-Path $Layout.Desktop $name
        if(-not(Test-Path -LiteralPath $path)){return Install-Shortcut $Layout $Package -CreatePath $path}
    }
    throw 'No unused desktop shortcut name was available.'
}

function Merge-NoProxy {
    $items = @()
    if ($env:NO_PROXY) { $items += $env:NO_PROXY -split ',' }
    $items += @('127.0.0.1', '127.0.0.0/8', 'localhost', '::1')
    $env:NO_PROXY = (($items | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique) -join ',')
    $env:no_proxy = $env:NO_PROXY
}

function Start-PackageHelper {
    param([int]$LaunchPort)
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = @(
        '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $PSCommandPath + '"'),
        '-PackageLaunch', '-Port', $LaunchPort
    ) -join ' '
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $powershell
    $start.Arguments = $arguments
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    return [Diagnostics.Process]::Start($start)
}

function Invoke-PackageLaunch {
    param([int]$LaunchPort)
    if ($LaunchPort -lt 1 -or $LaunchPort -gt 65535) { return $script:CodeInvalid }
    $package = Get-CodexPackage
    Assert-CodexCompatible $package
    if ($package.TestMode) { return $script:CodeInvalid }
    $cmdlet = Get-Command Invoke-CommandInDesktopPackage -ErrorAction SilentlyContinue
    if ($null -eq $cmdlet) { throw 'Invoke-CommandInDesktopPackage is unavailable.' }
    $command = Join-Path $script:ProductRoot 'NextPromptLabHost.exe'
    $arguments = '--package-bootstrap ' + $LaunchPort
    Invoke-CommandInDesktopPackage -PackageFamilyName $package.PackageFamilyName -AppId $package.AppId `
        -Command $command -Args $arguments -PreventBreakaway
    return $script:CodeInstalled
}

function Invoke-DirectPackageLaunch {
    param([int]$LaunchPort)
    if ($LaunchPort -lt 1 -or $LaunchPort -gt 65535) { return $script:CodeInvalid }
    $package = Get-CodexPackage
    Assert-CodexCompatible $package
    if ($package.TestMode) { return $script:CodeInvalid }
    if (-not (Test-RegularFile -LiteralPath $package.Executable)) {
        throw 'The current packaged Codex executable changed before launch.'
    }
    $arguments = @(
        '--codex',
        '--remote-debugging-address=127.0.0.1',
        ('--remote-debugging-port=' + $LaunchPort)
    )
    $process = Start-Process -FilePath $package.Executable -ArgumentList $arguments -PassThru
    if ($null -eq $process) { throw 'The packaged Codex process did not start.' }
    $process.WaitForExit()
    return $process.ExitCode
}

function Invoke-PredictionController {
    param($Node, [string]$ControllerPath, [string]$WorkingDirectory, [int]$LaunchPort, [string]$LogRoot)
    $utf8 = New-Object Text.UTF8Encoding($false)
    $statusPath = Join-Path $LogRoot 'launcher.status.json'
    $stdoutPath = Join-Path $LogRoot 'launcher.stdout.log'
    $stderrPath = Join-Path $LogRoot 'launcher.stderr.log'
    $status = [ordered]@{
        schema = 1; state = 'starting'; sessionId = [Guid]::NewGuid().ToString('N')
        nodePath = [string]$Node.Source; nodeVersion = [string]$Node.Version
        controllerPath = $ControllerPath; port = $LaunchPort; pid = $null
        startedUtc = [DateTime]::UtcNow.ToString('o'); endedUtc = $null
        elapsedMs = 0; readyObserved = $false; readyUtc = $null
        exitCode = $null; exitHex = $null; reason = $null; detailReason = $null
        stdoutBytes = 0; stderrBytes = 0; stdoutReadBytes = 0; stderrReadBytes = 0
        stdoutPath = $stdoutPath; stderrPath = $stderrPath; loggingError = $null
    }
    function Set-ControllerLoggingError($Failure) {
        if ($null -eq $status.loggingError) {
            $text = [string]$Failure.Exception.Message
            if ($text.Length -gt 1024) { $text = $text.Substring(0,1024) }
            $status.loggingError = $text
        }
    }
    function Save-ControllerStatus {
        $temporary = $statusPath + '.' + $status.sessionId + '.tmp'
        $backup = $statusPath + '.' + $status.sessionId + '.bak'
        try {
            [IO.File]::WriteAllText($temporary,($status | ConvertTo-Json -Depth 5),$utf8)
            if (Test-Path -LiteralPath $statusPath) { [IO.File]::Replace($temporary,$statusPath,$backup,$true) }
            else { [IO.File]::Move($temporary,$statusPath) }
        } catch { Set-ControllerLoggingError $_ }
        finally {
            foreach ($artifact in @($temporary,$backup)) {
                try { if (Test-Path -LiteralPath $artifact) { Remove-Item -LiteralPath $artifact -Force } }
                catch { Set-ControllerLoggingError $_ }
            }
        }
    }
    function Read-ControllerMessage([string]$Line, [string]$StreamName) {
        if ([string]::IsNullOrWhiteSpace($Line) -or $Line.Length -gt 16384) { return }
        try {
            $message = $Line | ConvertFrom-Json
            if ($null -eq $message -or $null -eq $message.PSObject.Properties['state']) { return }
            if ($StreamName -eq 'stdout' -and $message.state -ceq 'ready' -and
                $null -ne $message.PSObject.Properties['compatibility'] -and
                $message.compatibility.state -ceq 'verified' -and $message.compatibility.contract -ceq 'codex-live-v4') {
                $status.readyObserved = $true
                if ($null -eq $status.readyUtc) { $status.readyUtc = [DateTime]::UtcNow.ToString('o') }
                $status.state = 'ready'
            }
            if ($StreamName -eq 'stderr' -and $message.state -ceq 'error') {
                if ($null -ne $message.PSObject.Properties['reason'] -and
                    $message.reason -is [string] -and $message.reason -match '^[A-Za-z][A-Za-z0-9_.:-]{0,119}$') {
                    $status.reason = $message.reason
                }
                if ($null -ne $message.PSObject.Properties['details'] -and $null -ne $message.details -and
                    $null -ne $message.details.PSObject.Properties['reason'] -and $message.details.reason -is [string] -and
                    $message.details.reason -match '^[A-Za-z][A-Za-z0-9_.:-]{0,119}$') {
                    $status.detailReason = $message.details.reason
                }
            }
        } catch { # Preserve every raw byte even when a line is not a controller JSON record.
        }
    }
    function Set-ControllerPipeFailure($Failure) {
        Set-ControllerLoggingError $Failure
        $status.reason = 'controller-pipe-read-failed'
        # A broken input pipe cannot be drained. Stop only the child created by
        # this invocation, so it cannot block forever on an unreadable pipe.
        if ($null -ne $process -and -not $process.HasExited) {
            $process.Kill()
            [void]$process.WaitForExit(5000)
        }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = $null
    $streams = @()
    try {
        # Persist the attempted command before creating a child, including failures
        # which happen before Node can initialize JavaScript or write an error.
        Save-ControllerStatus
        foreach ($entry in @(@('stdout',$stdoutPath),@('stderr',$stderrPath))) {
            $output = $null
            try { $output = New-Object IO.FileStream($entry[1],[IO.FileMode]::Create,[IO.FileAccess]::Write,[IO.FileShare]::Read) }
            catch { Set-ControllerLoggingError $_ }
            $streams += [pscustomobject]@{ Name=$entry[0]; Output=$output; Input=$null; Task=$null
                Buffer=(New-Object byte[] 4096); Chars=(New-Object char[] ($utf8.GetMaxCharCount(4096))); Decoder=$utf8.GetDecoder()
                Pending=''; SkippingLine=$false; Ended=$false }
        }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $Node.Source
        $start.Arguments = '"' + $ControllerPath + '" --port ' + $LaunchPort + ' --wait-ms 60000'
        $start.WorkingDirectory = $WorkingDirectory
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $process = [Diagnostics.Process]::Start($start)
        if ($null -eq $process) { throw 'The NextPromptLab controller did not start.' }
        $status.pid = $process.Id
        $status.state = 'started'
        Save-ControllerStatus
        $streams[0].Input = $process.StandardOutput.BaseStream
        $streams[1].Input = $process.StandardError.BaseStream
        foreach ($stream in $streams) {
            try { $stream.Task = $stream.Input.ReadAsync($stream.Buffer,0,$stream.Buffer.Length) }
            catch { Set-ControllerPipeFailure $_; $stream.Ended=$true }
        }
        while ($true) {
            $changed = $false
            foreach ($stream in $streams) {
                if ($stream.Ended -or -not $stream.Task.IsCompleted) { continue }
                try { $count = $stream.Task.GetAwaiter().GetResult(); $stream.Task=$null }
                catch { Set-ControllerPipeFailure $_; $stream.Ended=$true; $changed=$true; continue }
                if ($count -eq 0) {
                    if (-not $stream.SkippingLine) { Read-ControllerMessage $stream.Pending $stream.Name }
                    $stream.Ended = $true
                    $changed = $true
                    continue
                }
                $status[$stream.Name + 'ReadBytes'] += $count
                if ($null -ne $stream.Output) {
                    try {
                        $stream.Output.Write($stream.Buffer,0,$count)
                        $stream.Output.Flush($true)
                        $status[$stream.Name + 'Bytes'] += $count
                    } catch {
                        Set-ControllerLoggingError $_
                        try { $stream.Output.Dispose() } catch { }
                        $stream.Output=$null
                    }
                }
                $charCount = $stream.Decoder.GetChars($stream.Buffer,0,$count,$stream.Chars,0,$false)
                $text = $stream.Pending + (New-Object string($stream.Chars,0,$charCount))
                $lines = $text -split "`n"
                for ($index=0; $index -lt $lines.Length-1; $index++) {
                    if (-not $stream.SkippingLine) { Read-ControllerMessage $lines[$index].TrimEnd("`r") $stream.Name }
                    $stream.SkippingLine = $false
                }
                $stream.Pending = $lines[-1]
                if ($stream.Pending.Length -gt 16384) { $stream.Pending=''; $stream.SkippingLine=$true }
                try { $stream.Task = $stream.Input.ReadAsync($stream.Buffer,0,$stream.Buffer.Length) }
                catch { Set-ControllerPipeFailure $_; $stream.Ended=$true }
                $changed = $true
            }
            if ($changed) { $status.elapsedMs=$timer.ElapsedMilliseconds; Save-ControllerStatus }
            if (@($streams | Where-Object {-not $_.Ended}).Count -eq 0 -and $process.HasExited) { break }
            Start-Sleep -Milliseconds 20
        }
        $process.WaitForExit()
        $status.exitCode = $process.ExitCode
        $status.exitHex = '0x' + [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$process.ExitCode),0).ToString('X8')
        $status.state = 'exited'
        if (-not $status.reason) {
            $status.reason = if ($status.exitCode -ne 0) {
                if ($status.stdoutReadBytes -eq 0 -and $status.stderrReadBytes -eq 0) { 'controller-exited-without-output' }
                else { 'controller-exited-with-error' }
            } elseif (-not $status.readyObserved) { 'controller-ended-before-ready' }
            else { 'controller-ended' }
        }
    } catch {
        $status.state = 'host-error'
        if (-not $status.reason) { $status.reason = 'controller-host-error' }
        Set-ControllerLoggingError $_
        if ($null -eq $process) { throw }
        Save-ControllerStatus
        # A diagnostic/parser failure must not abandon a running controller.
        # Keep draining both existing pipes and wait for this owned child to end;
        # no retry, extra attach, or forced termination is performed here.
        foreach ($stream in $streams) {
            if ($null -eq $stream.Input) {
                $stream.Input = if ($stream.Name -eq 'stdout') { $process.StandardOutput.BaseStream } else { $process.StandardError.BaseStream }
            }
            if ($null -eq $stream.Task -and -not $stream.Ended) {
                try { $stream.Task=$stream.Input.ReadAsync($stream.Buffer,0,$stream.Buffer.Length) }
                catch { Set-ControllerPipeFailure $_; $stream.Ended=$true }
            }
        }
        while (@($streams | Where-Object {-not $_.Ended}).Count -gt 0 -or -not $process.HasExited) {
            foreach ($stream in $streams) {
                if ($stream.Ended -or -not $stream.Task.IsCompleted) { continue }
                try { $count=$stream.Task.GetAwaiter().GetResult(); $stream.Task=$null }
                catch { Set-ControllerPipeFailure $_; $stream.Ended=$true; continue }
                if ($count -eq 0) { $stream.Ended=$true; continue }
                $status[$stream.Name + 'ReadBytes'] += $count
                if ($null -ne $stream.Output) {
                    try {
                        $stream.Output.Write($stream.Buffer,0,$count)
                        $stream.Output.Flush($true)
                        $status[$stream.Name + 'Bytes'] += $count
                    } catch { Set-ControllerLoggingError $_; try {$stream.Output.Dispose()} catch {}; $stream.Output=$null }
                }
                try { $stream.Task=$stream.Input.ReadAsync($stream.Buffer,0,$stream.Buffer.Length) }
                catch { Set-ControllerPipeFailure $_; $stream.Ended=$true }
            }
            $status.elapsedMs=$timer.ElapsedMilliseconds
            Save-ControllerStatus
            Start-Sleep -Milliseconds 20
        }
        $process.WaitForExit()
        $status.exitCode = $process.ExitCode
        $status.exitHex = '0x' + [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$process.ExitCode),0).ToString('X8')
        $status.state = 'exited'
    } finally {
        $timer.Stop()
        $status.elapsedMs = $timer.ElapsedMilliseconds
        $status.endedUtc = [DateTime]::UtcNow.ToString('o')
        foreach ($stream in $streams) {
            try { if ($null -ne $stream.Input) { $stream.Input.Dispose() } } catch { Set-ControllerLoggingError $_ }
            try { if ($null -ne $stream.Output) { $stream.Output.Dispose() } } catch { Set-ControllerLoggingError $_ }
        }
        try { if ($null -ne $process) { $process.Dispose() } } catch { Set-ControllerLoggingError $_ }
        Save-ControllerStatus
    }
    return [pscustomobject]$status
}

function Get-ControllerFailureMessage {
    param($Status, [string]$LogRoot)
    $reason = [string]$Status.reason
    if ($Status.detailReason) { $reason += ' / ' + $Status.detailReason }
    return ('Codex 已启动，但预测控制器退出。原因：' + $reason + "`n退出码：" +
        $Status.exitCode + ' (' + $Status.exitHex + ")`n日志：" + $LogRoot)
}

function Launch-Codex {
    $package = Get-CodexPackage
    Assert-CodexCompatible $package
    $node = Get-LaunchPrerequisites
    if ($package.TestMode) { return $script:CodeInvalid }
    if (Test-CodexRunning) {
        Add-Type -AssemblyName PresentationFramework
        [void][Windows.MessageBox]::Show('已有 Codex 正在运行。请先完全退出，再从 ChatGPT 快捷方式启动。',
            'NextPromptLab', [Windows.MessageBoxButton]::OK, [Windows.MessageBoxImage]::Information)
        return 20
    }
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { $launchPort = ([Net.IPEndPoint]$listener.LocalEndpoint).Port }
    finally { $listener.Stop() }

    Merge-NoProxy
    $helper = Start-PackageHelper -LaunchPort $launchPort
    if ($null -eq $helper) { throw 'The packaged Codex launcher did not start.' }

    $logRoot = Join-Path $env:LOCALAPPDATA 'NextPromptLab\logs'
    Assert-RegularDirectory -LiteralPath $logRoot -Create
    $controller = Invoke-PredictionController -Node $node -ControllerPath (Join-Path $script:ProductRoot 'bin\nextpromptlab.mjs') `
        -WorkingDirectory $script:ProductRoot -LaunchPort $launchPort -LogRoot $logRoot
    if ($controller.exitCode -ne 0 -or -not $controller.readyObserved) {
        Add-Type -AssemblyName PresentationFramework
        [void][Windows.MessageBox]::Show((Get-ControllerFailureMessage $controller $logRoot),
            'NextPromptLab', [Windows.MessageBoxButton]::OK, [Windows.MessageBoxImage]::Warning)
        return $script:CodeIoError
    }
    return $script:CodeInstalled
}

try {
    $modeCount=@($Status,$Install,$Restore,$Launch,$LaunchOriginal,$PackageLaunch,$DirectPackageLaunch,$EntranceStatus,$CreateDesktop,$OpenPinEntry,$Compatibility | Where-Object {$_}).Count
    if($modeCount -ne 1){Complete-Result 64 'invalid' 'Choose exactly one operation.' $null}
    if($Compatibility){
        $package=Get-CodexPackage -AllowMissing
        if(-not $package){Complete-Result 14 'no-app' 'OpenAI.Codex is not installed.' $null}
        $report=Get-CodexCompatibility $package
        $code=if($report.compatible){0}else{21}
        Complete-Result $code $report.state 'Static contract inspected; live verification is required before enabling predictions.' $report
    }
    if($LaunchOriginal){
        $package=Get-CodexPackage -AllowMissing
        if(-not $package){Complete-Result 14 'no-app' 'OpenAI.Codex is not installed.' $null}
        $activation='shell:AppsFolder\'+$package.PackageFamilyName+'!'+$package.AppId
        if(-not $package.TestMode){Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList $activation}
        Complete-Result 0 'original-activation' 'Original Codex activation requested.' @{originalActivation=$true;dryRun=$package.TestMode;activation=$activation;version=$package.Version}
    }
    if($PackageLaunch){$code=Invoke-PackageLaunch $Port;Complete-Result $code 'package-launch-ended' 'Packaged helper ended.' @{port=$Port}}
    if($DirectPackageLaunch){$code=Invoke-DirectPackageLaunch $Port;Complete-Result $code 'direct-package-launch-ended' 'Packaged process ended.' @{port=$Port}}
    if($Launch){$package=Get-CodexPackage -AllowMissing;if(-not $package){throw 'OpenAI.Codex is not installed.'};$code=Launch-Codex;Complete-Result $code 'launch-ended' 'Managed launch ended.' @{version=$package.Version}}
    $layout=Get-Layout
    Enter-ShortcutTransaction $layout
    $package=Get-CodexPackage -AllowMissing
    if($Status){
        $state=Get-State $layout
        if(-not $package -and $state.Code -eq 10){Complete-Result 14 'no-app' 'OpenAI.Codex is not installed.' $null}
        Complete-Result $state.Code $state.Name 'Shortcut collection inspected.' @{
            version=if($package){$package.Version}else{$null};executable=if($package){$package.Executable}else{$null}
            link=$layout.LinkPath;codexRunning=Test-CodexRunning;managedCount=$state.Count;entranceScanPerformed=$false
            compatible='not-checked';compatibilityMode='automatic-contract';adapter=$script:CompatibilityAdapter
            managedPaths=@(if($state.Manifest){$state.Manifest.entries | ForEach-Object {$_.linkPath}})
            uncoveredEntrances=@('Windows packaged application registration and virtual Start pins are not file shortcuts.')
        }
    }
    if($EntranceStatus){
        $entrance=Get-EntranceStatus $layout $package
        Complete-Result $entrance.Code 'entrance-status' 'Existing file entrances inspected; virtual package pins require Windows UI.' @{
            desktopCount=$entrance.Desktop;taskbarCount=$entrance.Taskbar;missingMask=$entrance.MissingMask
            paths=@($entrance.Links | ForEach-Object {$_.Path});uncoveredEntrances=@('packaged-app-registration','virtual-start-pins')
        }
    }
    if($Restore){
        $code=Restore-Shortcut $layout
        $name=if($code -eq 0){'original'}elseif($code -eq 20){'codex-running'}else{'conflict'}
        Complete-Result $code $name 'Shortcut collection restoration finished.' $null
    }
    if(-not $package){Complete-Result 14 'no-app' 'OpenAI.Codex is not installed.' $null}
    Assert-CodexCompatible $package
    if($Install -or $CreateDesktop){
        $code=if($CreateDesktop){New-DesktopEntrance $layout $package}else{Install-Shortcut $layout $package}
        $state=Get-State $layout
        Complete-Result $code $state.Name 'Shortcut collection installation finished.' @{version=$package.Version;managedCount=$state.Count;target=$script:LauncherPath}
    }
    if($OpenPinEntry){
        $state=Get-State $layout
        if($state.Code -eq 12){Complete-Result 12 'conflict' 'Resolve shortcut conflicts first.' $null}
        $path=$null
        if($state.Manifest){foreach($entry in @($state.Manifest.entries)){if((Get-EntryState $layout $entry) -eq 'managed'){$path=$entry.linkPath;break}}}
        if(-not $path){
            Assert-RegularDirectory $layout.Programs -Create
            for($n=1;$n -le 100;$n++){
                $name=if($n -eq 1){'ChatGPT (NextPromptLab).lnk'}else{'ChatGPT (NextPromptLab '+$n+').lnk'}
                $candidate=Join-Path $layout.Programs $name
                if(-not(Test-Path -LiteralPath $candidate)){$path=$candidate;break}
            }
            if(-not $path){throw 'No unused pin-source shortcut name was available.'}
            $code=Install-Shortcut $layout $package -CreatePath $path
            if($code -ne 0){Complete-Result $code 'conflict' 'Pin-source creation failed.' $null}
        }
        if(-not $layout.TestMode){Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('/select,"'+$path+'"')}
        Complete-Result 0 'pin-entry-selected' 'Use Windows Pin to taskbar on the selected entry.' @{path=$path;automaticPin=$false}
    }
} catch {
    $failure=$_.Exception
    $code=if($failure.Data.Contains('NplCode')){[int]$failure.Data['NplCode']}else{15}
    if($Launch){Report-LaunchFailure $failure.Message -Silent:($code -eq $script:CodeUnsupportedVersion)}
    $details=if($failure.Data.Contains('Compatibility')){$failure.Data['Compatibility']}else{$null}
    Complete-Result $code 'error' $failure.Message $details
} finally { Exit-ShortcutTransaction }
