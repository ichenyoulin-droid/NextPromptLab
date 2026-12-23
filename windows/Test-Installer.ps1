[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-Equal {
    param($Actual, $Expected, [string]$Label)
    if ($Actual -ne $Expected) {
        throw "$Label expected [$Expected], got [$Actual]."
    }
}

function Assert-True {
    param([bool]$Value, [string]$Label)
    if (-not $Value) { throw "$Label failed." }
}

function Invoke-Manager {
    param([string]$Operation,[string[]]$ExtraArguments=@())
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $text = (& $powershell -ExecutionPolicy Bypass -File $script:Manager $Operation @ExtraArguments 2>&1 | Out-String).Trim()
    $code = $LASTEXITCODE
    [pscustomobject]@{ Code = $code; Text = $text }
}

function Get-ShortcutInfo {
    param([string]$LiteralPath)
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($LiteralPath)
        [pscustomobject]@{
            TargetPath = [string]$shortcut.TargetPath
            Arguments = [string]$shortcut.Arguments
            Description = [string]$shortcut.Description
            WorkingDirectory = [string]$shortcut.WorkingDirectory
            IconLocation = [string]$shortcut.IconLocation
        }
    } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
    }
}

function Get-AppUserModelId {
    param([string]$LiteralPath)
    $application = New-Object -ComObject Shell.Application
    try {
        $folder = $application.Namespace((Split-Path -Parent $LiteralPath))
        if ($null -eq $folder) { return '' }
        $item = $folder.ParseName((Split-Path -Leaf $LiteralPath))
        if ($null -eq $item) { return '' }
        return [string]$item.ExtendedProperty('System.AppUserModel.ID')
    } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($application)
    }
}

function New-FixtureShortcut {
    param([string]$LiteralPath)
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($LiteralPath)
        $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\notepad.exe'
        $shortcut.Arguments = '--original-fixture'
        $shortcut.WorkingDirectory = Join-Path $env:SystemRoot 'System32'
        $shortcut.Description = 'Original Codex fixture'
        $shortcut.IconLocation = (Join-Path $env:SystemRoot 'System32\notepad.exe') + ',0'
        $shortcut.Save()
    } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
    }
}

function Invoke-NativeManager {
    param([string]$Argument)
    $launcher = Join-Path (Split-Path -Parent $PSScriptRoot) 'NextPromptLab.exe'
    if (-not (Test-Path -LiteralPath $launcher)) { throw "Native manager is missing: $launcher" }
    $process = Start-Process -FilePath $launcher -ArgumentList $Argument -WindowStyle Hidden -Wait -PassThru
    return $process.ExitCode
}

function New-ProductFixture {
    param([string]$Destination)
    $sourceRoot = Split-Path -Parent $PSScriptRoot
    foreach ($relative in @('NextPromptLab.exe', 'NextPromptLabHost.exe', 'windows\NextPromptLab.ps1',
        'bin\nextpromptlab.mjs', 'live-controller.mjs', 'compatibility.mjs', 'bin\check-compatibility.mjs',
        'runtime\cockpit\predictions.js', 'runtime\cockpit\predictions_rspack.js',
        'runtime\cockpit\predictions_live.js', 'runtime\cockpit\service_rspack.js',
        'runtime\cockpit\prediction-contracts.json', 'vendor\acorn.mjs', 'vendor\LICENSE.acorn')) {
        $target = Join-Path $Destination $relative
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $target))
        [IO.File]::Copy((Join-Path $sourceRoot $relative), $target, $false)
    }
}

function Get-Hash { param([string]$Path) return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Require-Code { param([string]$Operation,[int]$Expected,[string]$Label,[string[]]$ExtraArguments=@()) $result=Invoke-Manager $Operation $ExtraArguments;Assert-Equal $result.Code $Expected ($Label+': '+$result.Text);return $result }
function New-Link {
    param([string]$Path,[string]$Target,[string]$Arguments='--original-fixture',[string]$Description='Original Codex fixture')
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Path))
    $shell=New-Object -ComObject WScript.Shell
    try{$link=$shell.CreateShortcut($Path);$link.TargetPath=$Target;$link.Arguments=$Arguments;$link.Description=$Description;$link.WorkingDirectory=Split-Path -Parent $Target;$link.IconLocation=$Target+',0';$link.Save()}
    finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
}
function Get-Manifest { return Get-Content -LiteralPath (Join-Path $env:NPL_TEST_STATE_DIR 'state.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
function Set-ContractFixture {
    param([switch]$Incompatible)
    $arguments=@((Join-Path $script:ProductRoot 'tests\create-compatibility-fixture.mjs'),'--resources',$env:NPL_TEST_RESOURCES_DIR)
    if($Incompatible){$arguments+='--incompatible'}
    $null=& node @arguments
    if($LASTEXITCODE -ne 0){throw 'Compatibility fixture generation failed.'}
}
function New-Case {
    param([string]$Name)
    $root=Join-Path $script:TestRoot $Name
    $case=[pscustomobject]@{Root=$root;Programs=(Join-Path $root 'CurrentStartMenu\Programs');Desktop=(Join-Path $root 'Desktop');Taskbar=(Join-Path $root 'Taskbar');Other=(Join-Path $root 'CommonPrograms');Startup=(Join-Path $root 'Startup');State=(Join-Path $root 'State')}
    [void][IO.Directory]::CreateDirectory($case.Programs)
    $env:NPL_TEST_MODE='1';$env:NPL_TEST_PROGRAMS_DIR=$case.Programs;$env:NPL_TEST_DESKTOP_DIR=$case.Desktop;$env:NPL_TEST_TASKBAR_DIR=$case.Taskbar;$env:NPL_TEST_STATE_DIR=$case.State
    $env:NPL_TEST_SCAN_ROOTS=ConvertTo-Json -InputObject @($case.Other,$case.Startup,(Split-Path -Parent $case.Programs)) -Compress
    $env:NPL_TEST_CODEX_EXE=$script:FixtureExe;$env:NPL_TEST_CODEX_VERSION='26.1215.9514.0';$env:NPL_TEST_CODEX_RUNNING='0'
    $env:NPL_TEST_NODE_PATH=$null;$env:NPL_TEST_INSTALL_FAIL_STAGE=$null;$env:NPL_TEST_RESTORE_FAIL_AFTER=$null
    $env:NPL_TEST_RESOURCES_DIR=Join-Path $root 'Resources'
    Set-ContractFixture
    $script:Manager=$script:RootManager
    return $case
}
function New-Legacy {
    param($Case,[bool]$OriginalExisted=$true,[bool]$Pending=$false)
    $link=Join-Path $Case.Programs 'ChatGPT.lnk';$hash=$null
    [void][IO.Directory]::CreateDirectory($Case.State)
    if($OriginalExisted){New-Link $link $script:FixtureExe;$hash=Get-Hash $link;[IO.File]::Copy($link,(Join-Path $Case.State 'ChatGPT.lnk.original'),$false)}
    if(-not $Pending){New-Link $link (Join-Path $script:ProductRoot 'NextPromptLab.exe') '--launch-codex' 'NextPromptLab · Codex 预测入口'}
    $manifest=[ordered]@{format=1;createdUtc=[DateTime]::UtcNow.ToString('o');codexVersion='26.1215.9514.0';linkPath=$link;originalExisted=$OriginalExisted;originalSha256=$hash;managedTarget=(Join-Path $script:ProductRoot 'NextPromptLab.exe')}
    [IO.File]::WriteAllText((Join-Path $Case.State 'state.json'),($manifest | ConvertTo-Json),(New-Object Text.UTF8Encoding($true)))
    return [pscustomobject]@{Path=$link;Hash=$hash}
}

$script:ProductRoot=Split-Path -Parent $PSScriptRoot
$script:RootManager=Join-Path $PSScriptRoot 'NextPromptLab.ps1';$script:Manager=$script:RootManager
$script:FixtureExe=Join-Path $env:SystemRoot 'System32\notepad.exe'
$script:TestRoot=Join-Path 'D:\temp' ('NPL-multi-'+[guid]::NewGuid().ToString('N'))
$environmentNames=@('NPL_TEST_MODE','NPL_TEST_PROGRAMS_DIR','NPL_TEST_DESKTOP_DIR','NPL_TEST_TASKBAR_DIR','NPL_TEST_SCAN_ROOTS','NPL_TEST_STATE_DIR','NPL_TEST_CODEX_EXE','NPL_TEST_CODEX_VERSION','NPL_TEST_CODEX_RUNNING','NPL_TEST_NODE_PATH','NPL_TEST_RESOURCES_DIR','NPL_TEST_INSTALL_FAIL_STAGE','NPL_TEST_RESTORE_FAIL_AFTER')
$oldEnvironment=@{};foreach($name in $environmentNames){$oldEnvironment[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
try{
    $case=New-Case 'roundtrip'
    $paths=@((Join-Path $case.Programs 'ChatGPT.lnk'),(Join-Path $case.Desktop 'Renamed app.lnk'),(Join-Path $case.Taskbar 'Codex pin.lnk'),(Join-Path $case.Other 'Nested\Old package.lnk'),(Join-Path $case.Startup 'Codex.lnk'),(Join-Path $case.Programs 'Classic AppsFolder.lnk'))
    New-Link $paths[0] $script:FixtureExe
    New-Link $paths[1] ($script:FixtureExe.ToUpperInvariant())
    New-Link $paths[2] (Join-Path $env:SystemRoot 'explorer.exe') 'shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!App'
    New-Link $paths[3] 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111.1.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
    New-Link $paths[4] $script:FixtureExe
    New-Link $paths[5] (Join-Path $env:SystemRoot 'explorer.exe') '"shell:AppsFolder\com.openai.codex"'
    $nestedDesktop=Join-Path $case.Desktop 'SourceProject\Do not scan.lnk';New-Link $nestedDesktop $script:FixtureExe;$nestedDesktopHash=Get-Hash $nestedDesktop
    $original=@{};foreach($path in $paths){$original[$path]=Get-Hash $path}
    $foreign=Join-Path $case.Other 'ChatGPT.lnk';New-Link $foreign (Join-Path $env:SystemRoot 'System32\cmd.exe') '/c start https://chatgpt.com' 'ChatGPT browser'
    $skydive=Join-Path $case.Other 'Skydive.lnk';New-Link $skydive (Join-Path $env:SystemRoot 'explorer.exe') 'shell:AppsFolder\OpenAI.Codex_2p2nqsd0c76g0!Skydive'
    $foreignHash=Get-Hash $foreign;$skydiveHash=Get-Hash $skydive
    $null=Require-Code '-Status' 10 'initial'
    $env:NPL_TEST_NODE_PATH=Join-Path $case.Root 'missing-node.exe'
    $null=Require-Code '-Install' 16 'missing Node'
    Assert-True (-not(Test-Path -LiteralPath $case.State)) 'prerequisite failure creates no state'
    foreach($path in $paths){Assert-Equal (Get-Hash $path) $original[$path] 'prerequisite failure unchanged'}
    $env:NPL_TEST_NODE_PATH=$null
    $null=Require-Code '-Install' 0 'install collection'
    $manifest=Get-Manifest;Assert-Equal @($manifest.entries).Count 6 'matched identities only, including classic AppsFolder'
    $backupTimes=@{}
    foreach($entry in $manifest.entries){$backup=Join-Path $case.State $entry.backupFile;Assert-Equal (Get-Hash $backup) $original[$entry.linkPath] 'first original backup';$backupTimes[$backup]=(Get-Item -LiteralPath $backup).LastWriteTimeUtc;Assert-Equal (Get-ShortcutInfo $entry.linkPath).Arguments '--launch-codex' 'managed argument'}
    $null=Require-Code '-Install' 0 'repeat install'
    foreach($backup in $backupTimes.Keys){Assert-Equal (Get-Item -LiteralPath $backup).LastWriteTimeUtc $backupTimes[$backup] 'backup timestamp unchanged'}
    Assert-Equal (Get-Hash $foreign) $foreignHash 'browser preserved';Assert-Equal (Get-Hash $skydive) $skydiveHash 'Skydive preserved'
    Assert-Equal (Get-Hash $nestedDesktop) $nestedDesktopHash 'desktop subdirectories are not scanned'
    $null=Require-Code '-EntranceStatus' 32 'both surfaces present'
    $saved=Join-Path $case.Root 'saved.lnk';[IO.File]::Copy($paths[1],$saved,$false)
    New-Link $paths[1] (Join-Path $env:SystemRoot 'System32\cmd.exe') '/c exit 0' 'User replacement'
    $before=@{};foreach($path in $paths){$before[$path]=Get-Hash $path}
    $null=Require-Code '-Install' 12 'conflict install';$null=Require-Code '-Restore' 12 'conflict restore'
    foreach($path in $paths){Assert-Equal (Get-Hash $path) $before[$path] 'conflict preflight changes no entries'}
    [IO.File]::Copy($saved,$paths[1],$true)
    $env:NPL_TEST_CODEX_RUNNING='1';$null=Require-Code '-Restore' 20 'running restore guard';$env:NPL_TEST_CODEX_RUNNING='0'
    $env:NPL_TEST_RESTORE_FAIL_AFTER='1';$null=Require-Code '-Restore' 15 'interrupted restore';$env:NPL_TEST_RESTORE_FAIL_AFTER=$null
    $null=Require-Code '-Status' 11 'restore recovery state'
    $env:NPL_TEST_CODEX_VERSION='99.0.0.0';$null=Require-Code '-Restore' 0 'restore does not require compatibility'
    foreach($path in $paths){Assert-Equal (Get-Hash $path) $original[$path] 'exact original bytes restored'}
    Assert-True (-not(Test-Path -LiteralPath $case.State)) 'restored state cleaned'

    $case=New-Case 'contract-guard';$path=Join-Path $case.Programs 'Codex.lnk';New-Link $path $script:FixtureExe;$hash=Get-Hash $path
    foreach($version in @('1.0.0.0','99.0.0.0')){
        $env:NPL_TEST_CODEX_VERSION=$version
        $result=Require-Code '-Compatibility' 0 'matching contract independent of numeric version'
        Assert-True ($result.Text | ConvertFrom-Json).details.compatible 'candidate report'
        Assert-True (-not(Test-Path -LiteralPath $case.State)) 'compatibility action never creates shortcut state'
        $null=Require-Code '-Launch' 64 'matching contract reaches isolated launch guard without starting app'
        $null=Require-Code '-Install' 0 'future version with matching contract installs'
        $null=Require-Code '-Restore' 0 'matching contract restore';Assert-Equal (Get-Hash $path) $hash 'matching contract original bytes'
    }
    $env:NPL_TEST_CODEX_VERSION='invalid-version';$null=Require-Code '-Compatibility' 21 'malformed version fails closed'
    $env:NPL_TEST_CODEX_VERSION='99.0.0.0';Set-ContractFixture -Incompatible
    $null=Require-Code '-Compatibility' 21 'changed contract fails inspection'
    $null=Require-Code '-Install' 21 'changed contract install rejected'
    Assert-True (-not(Test-Path -LiteralPath (Join-Path $case.State 'state.json'))) 'changed contract creates no manifest'
    $null=Require-Code '-Launch' 21 'changed contract launch before helper/controller'
    $null=Require-Code '-PackageLaunch' 21 'changed contract package helper' @('-Port','49999')
    $null=Require-Code '-DirectPackageLaunch' 21 'changed contract direct package launch' @('-Port','49999')
    Assert-Equal (Get-Hash $path) $hash 'changed contract leaves entry unchanged'
    $result=Require-Code '-LaunchOriginal' 0 'original activation independent of compatibility';$data=$result.Text | ConvertFrom-Json
    Assert-True $data.details.originalActivation 'original activation flag';Assert-True $data.details.dryRun 'test original activation dry run'
    Set-ContractFixture;$null=Require-Code '-Install' 0 'supported contract install'
    $managedHash=Get-Hash $path;$manifestHash=Get-Hash (Join-Path $case.State 'state.json')
    Set-ContractFixture -Incompatible
    $null=Require-Code '-Launch' 21 'installed state rechecks resources under same version'
    $null=Require-Code '-Install' 21 'same-version resource change blocks reinstall'
    Assert-Equal (Get-Hash $path) $managedHash 'failed recheck leaves managed entry unchanged'
    Assert-Equal (Get-Hash (Join-Path $case.State 'state.json')) $manifestHash 'failed recheck leaves manifest unchanged'
    $env:NPL_TEST_NODE_PATH=Join-Path $case.Root 'missing-node.exe'
    $result=Require-Code '-Status' 0 'status independent of compatibility and Node'
    Assert-Equal ($result.Text | ConvertFrom-Json).details.compatible 'not-checked' 'status never reuses compatibility grant'
    $null=Require-Code '-Restore' 0 'incompatible contract and missing Node restore';Assert-Equal (Get-Hash $path) $hash 'resource update restore original'

    $case=New-Case 'empty';$null=Require-Code '-Install' 0 'empty scan'
    Assert-Equal @((Get-Manifest).entries).Count 0 'empty scan records installed intent'
    $null=Require-Code '-EntranceStatus' 35 'absent surfaces'
    Assert-True (-not(Test-Path -LiteralPath $case.Desktop)) 'install does not create desktop'
    $collision=Join-Path $case.Desktop 'ChatGPT (NextPromptLab).lnk';New-Link $collision (Join-Path $env:SystemRoot 'System32\cmd.exe') '/c exit 0' 'Foreign';$collisionHash=Get-Hash $collision
    $null=Require-Code '-CreateDesktop' 0 'explicit desktop creation';$manifest=Get-Manifest
    Assert-Equal @($manifest.entries).Count 1 'one desktop created';$created=$manifest.entries[0].linkPath
    Assert-True (-not $manifest.entries[0].originalExisted) 'created entry has no original';Assert-True ($created -ne $collision) 'desktop name collision avoided'
    $null=Require-Code '-EntranceStatus' 34 'taskbar absent'
    $result=Require-Code '-OpenPinEntry' 0 'explicit pin selection';$data=$result.Text | ConvertFrom-Json;Assert-Equal $data.details.path $created 'existing managed source selected';Assert-True (-not $data.details.automaticPin) 'pin action uses Windows UI'
    [void][IO.Directory]::CreateDirectory($case.Taskbar);$copiedPin=Join-Path $case.Taskbar 'New pin.lnk';[IO.File]::Copy($created,$copiedPin,$false)
    $null=Require-Code '-Restore' 0 'restore discovers new pin';Assert-True (-not(Test-Path -LiteralPath $created)) 'created desktop removed';Assert-True (-not(Test-Path -LiteralPath $copiedPin)) 'later Windows pin copy removed';Assert-Equal (Get-Hash $collision) $collisionHash 'foreign collision preserved'
    $case=New-Case 'pin-source';$null=Require-Code '-Install' 0 'pin source initial empty install'
    $result=Require-Code '-OpenPinEntry' 0 'explicit new pin source';$created=($result.Text | ConvertFrom-Json).details.path;Assert-True (Test-Path -LiteralPath $created) 'pin source exists'
    [void][IO.Directory]::CreateDirectory($case.Taskbar);$copiedPin=Join-Path $case.Taskbar 'Later pin.lnk';[IO.File]::Copy($created,$copiedPin,$false)
    $null=Require-Code '-Install' 0 'reinstall discovers managed copy';$pinEntry=@((Get-Manifest).entries | Where-Object {$_.linkPath -eq $copiedPin})[0];Assert-True (-not $pinEntry.originalExisted) 'managed copy never backed up as original'
    $null=Require-Code '-Restore' 0 'pin source restore';Assert-True (-not(Test-Path -LiteralPath $created)) 'pin source removed';Assert-True (-not(Test-Path -LiteralPath $copiedPin)) 'tracked copy removed'

    $case=New-Case 'missing-contract';$path=Join-Path $case.Programs 'Codex.lnk';New-Link $path $script:FixtureExe;$hash=Get-Hash $path
    $missingContractProduct=Join-Path $script:TestRoot 'Missing Contract';New-ProductFixture $missingContractProduct
    Remove-Item -LiteralPath (Join-Path $missingContractProduct 'runtime\cockpit\prediction-contracts.json')
    $script:Manager=Join-Path $missingContractProduct 'windows\NextPromptLab.ps1'
    $null=Require-Code '-Compatibility' 16 'missing shared contract blocks inspection'
    $null=Require-Code '-Install' 16 'missing shared contract blocks installation'
    Assert-Equal (Get-Hash $path) $hash 'missing contract leaves original entry unchanged'
    Assert-True (-not(Test-Path -LiteralPath $case.State)) 'missing contract creates no shortcut state'

    $alternate=Join-Path $script:TestRoot 'New Product';New-ProductFixture $alternate;$alternateManager=Join-Path $alternate 'windows\NextPromptLab.ps1'
    $case=New-Case 'malformed-inspection';$path=Join-Path $case.Programs 'Codex.lnk';New-Link $path $script:FixtureExe;$hash=Get-Hash $path
    $invalidProduct=Join-Path $script:TestRoot 'Invalid Checker';New-ProductFixture $invalidProduct
    [IO.File]::WriteAllText((Join-Path $invalidProduct 'bin\check-compatibility.mjs'),'process.stdout.write(JSON.stringify({schema:1,state:"candidate",compatible:true,version:"26.1215.9514.0",reason:"fake",adapter:"nextpromptlab-live-v4",checks:[],fingerprint:null}));',(New-Object Text.UTF8Encoding($false)))
    $script:Manager=Join-Path $invalidProduct 'windows\NextPromptLab.ps1'
    $null=Require-Code '-Compatibility' 21 'malformed successful checker response rejected'
    $null=Require-Code '-Install' 21 'malformed checker response blocks mutation'
    Assert-Equal (Get-Hash $path) $hash 'malformed inspection leaves original entry'
    Assert-True (-not(Test-Path -LiteralPath $case.State)) 'malformed inspection creates no shortcut state'
    foreach($pending in @($false,$true)){
        $case=New-Case ('legacy-'+$pending);$legacy=New-Legacy $case $true $pending
        $later=Join-Path $case.Desktop 'Later Codex.lnk';New-Link $later $script:FixtureExe;$laterHash=Get-Hash $later
        $script:Manager=$alternateManager;$null=Require-Code '-Install' 0 'v1 migration'
        $manifest=Get-Manifest;Assert-Equal $manifest.format 2 'migrated manifest';Assert-Equal @($manifest.entries).Count 2 'migration scans later entry'
        Assert-Equal (Get-ShortcutInfo $legacy.Path).TargetPath (Join-Path $alternate 'NextPromptLab.exe') 'migration new product target'
        Assert-Equal (Get-Hash (Join-Path $case.State 'ChatGPT.lnk.original')) $legacy.Hash 'migration retains first original'
        $null=Require-Code '-Restore' 0 'migration restore';Assert-Equal (Get-Hash $legacy.Path) $legacy.Hash 'v1 bytes restored';Assert-Equal (Get-Hash $later) $laterHash 'later entry restored'
    }
    $case=New-Case 'legacy-created';$legacy=New-Legacy $case $false $false;$script:Manager=$alternateManager;$null=Require-Code '-Install' 0 'legacy created migration';$null=Require-Code '-Restore' 0 'legacy created restore';Assert-True (-not(Test-Path -LiteralPath $legacy.Path)) 'legacy created removed'
    foreach($stage in @('journal','link:1')){
        $case=New-Case ('recovery-'+$stage.Replace(':','-'));$first=Join-Path $case.Programs 'First.lnk';New-Link $first $script:FixtureExe;$firstHash=Get-Hash $first
        $null=Require-Code '-Install' 0 'recovery initial install'
        $later=Join-Path $case.Desktop 'Later.lnk';New-Link $later $script:FixtureExe;$laterHash=Get-Hash $later
        $script:Manager=$alternateManager;$env:NPL_TEST_INSTALL_FAIL_STAGE=$stage;$null=Require-Code '-Install' 15 'injected install interruption';$env:NPL_TEST_INSTALL_FAIL_STAGE=$null
        $null=Require-Code '-Status' 11 'pending interrupted install';$null=Require-Code '-Install' 0 'retry interrupted install';$null=Require-Code '-Restore' 0 'restore interrupted install'
        Assert-Equal (Get-Hash $first) $firstHash 'upgrade restores first original';Assert-Equal (Get-Hash $later) $laterHash 'upgrade restores newly discovered original'
    }
    $case=New-Case 'native';$path=Join-Path $case.Programs 'Codex.lnk';New-Link $path $script:FixtureExe;$hash=Get-Hash $path
    Assert-Equal (Invoke-NativeManager '--install') 0 'native install';$env:NPL_TEST_CODEX_RUNNING='1';Assert-Equal (Invoke-NativeManager '--restore') 20 'native running restore guard';$env:NPL_TEST_CODEX_RUNNING='0';Assert-Equal (Invoke-NativeManager '--restore') 0 'native restore';Assert-Equal (Get-Hash $path) $hash 'native original restored'
    Write-Output 'PASS: identity scan across five surfaces; browser/Skydive exclusion; first-backup preservation; all-entry conflict preflight; process guard; automatic contract checks and original activation; future matching versions accepted; same-version resource changes rejected; explicit desktop/pin-source creation; later Windows pin copy cleanup; v1 migration; interrupted install/restore recovery; native roundtrip.'
}finally{
    foreach($name in $oldEnvironment.Keys){[Environment]::SetEnvironmentVariable($name,$oldEnvironment[$name],'Process')}
    if([IO.Path]::GetFullPath($script:TestRoot) -match '^D:\\temp\\NPL-multi-[0-9a-f]{32}$' -and (Test-Path -LiteralPath $script:TestRoot)){Remove-Item -LiteralPath $script:TestRoot -Recurse -Force}
}
