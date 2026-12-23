# Windows x64. Build and test locally without third-party crates.
[CmdletBinding()]
param([string]$Rustc = '', [string]$VcToolsRoot = '')
$ErrorActionPreference='Stop'
$oldTmp=$env:TMP
$oldTemp=$env:TEMP
$gcc=(Get-Command gcc.exe -ErrorAction Stop).Source
$gccProgramPrefix='-B'+([IO.Path]::GetDirectoryName($gcc).Replace('\','/')+'/')
$rust=$Rustc
if([string]::IsNullOrWhiteSpace($rust)){
    $rustCommand=Get-Command rustc.exe -CommandType Application -ErrorAction SilentlyContinue
    if($rustCommand){$rust=$rustCommand.Source}
}
if([string]::IsNullOrWhiteSpace($rust) -or !(Test-Path -LiteralPath $rust -PathType Leaf)){
    throw 'Rust MSVC rustc.exe was not found. Add it to PATH or pass -Rustc <path-to-rustc.exe>.'
}
$msvcPaths=New-Object 'Collections.Generic.List[string]'
if(![string]::IsNullOrWhiteSpace($VcToolsRoot)){
    $msvcPaths.Add($VcToolsRoot)
}else{
    if($env:VCToolsInstallDir){$msvcPaths.Add($env:VCToolsInstallDir)}
    $vswhereCommand=Get-Command vswhere.exe -CommandType Application -ErrorAction SilentlyContinue
    $vswhere=if($vswhereCommand){$vswhereCommand.Source}else{Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'}
    if(Test-Path -LiteralPath $vswhere -PathType Leaf){
        $installations=@(& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath)
        if($LASTEXITCODE -ne 0){throw 'Visual Studio toolchain discovery failed.'}
        foreach($installation in $installations){
            if(![string]::IsNullOrWhiteSpace($installation)){$msvcPaths.Add((Join-Path $installation 'VC\Tools\MSVC\*'))}
        }
    }
    foreach($programRoot in @(${env:ProgramFiles(x86)},$env:ProgramFiles)){
        if($programRoot){$msvcPaths.Add((Join-Path $programRoot 'Microsoft Visual Studio\*\*\VC\Tools\MSVC\*'))}
    }
}
$msvc=$null
if($msvcPaths.Count){
    $msvc=Get-Item -Path $msvcPaths.ToArray() -ErrorAction SilentlyContinue|
        Where-Object {$_.PSIsContainer -and (Test-Path -LiteralPath (Join-Path $_.FullName 'bin\Hostx64\x64\link.exe')) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'lib\x64'))}|
        Sort-Object Name -Descending|Select-Object -First 1
}
if(!$msvc){throw 'MSVC x64 tools were not found. Install the C++ Build Tools or pass -VcToolsRoot <VC\Tools\MSVC\version>.'}
$msvc=$msvc.FullName
$sdk=(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$lib=Get-ChildItem -Path "$sdk\Lib\*" -Directory|Where-Object {Test-Path -LiteralPath "$_\um\x64\Kernel32.lib"} |Sort-Object Name -Descending |Select-Object -First 1
if(!$msvc -or !$lib -or !(Test-Path -LiteralPath $rust)){throw 'Rust MSVC and Windows SDK needed'}
$winObject=$null
$uiTest=$null
$hostTest=$null
Push-Location -LiteralPath $PSScriptRoot
try{
    [void][IO.Directory]::CreateDirectory('D:\temp')
    $env:TEMP=$env:TMP='D:\temp'
    & $rust --edition=2021 -C "linker=$msvc\bin\Hostx64\x64\link.exe" -C opt-level=s -C panic=abort -C debuginfo=0 -L "native=$msvc\lib\x64" -L "native=$lib\um\x64" -L "native=$lib\ucrt\x64" -D warnings .\src\main.rs -o .\NextPromptCheck.exe
    if($LASTEXITCODE){throw 'rustc failed'}
    $winObject=Join-Path $env:TEMP ('NextPromptLab-manifest-'+[guid]::NewGuid().ToString('N')+'.o')
    windres -i .\windows\NextPromptLab.rc -o $winObject -O coff
    if($LASTEXITCODE){throw 'windres failed'}
    & $gcc $gccProgramPrefix -std=c11 -O2 -Wall -Wextra -Werror -s -finput-charset=UTF-8 `
      '-Wl,--no-insert-timestamp' -municode -mwindows -o .\NextPromptLab.exe `
      .\windows\NextPromptLab.c $winObject -ladvapi32 -lcomctl32 -lgdi32 -lshell32 -luser32
    if($LASTEXITCODE){throw 'NextPromptLab Windows build failed'}
    & $gcc $gccProgramPrefix -std=c11 -O2 -Wall -Wextra -Werror -s -finput-charset=UTF-8 `
      '-Wl,--no-insert-timestamp' -municode -mwindows -o .\NextPromptLabHost.exe `
      .\windows\NextPromptLabHost.c -lshell32
    if($LASTEXITCODE){throw 'Package host Windows build failed'}
    $hostTest=Join-Path $env:TEMP ('NextPromptLab-host-test-'+[guid]::NewGuid().ToString('N')+'.exe')
    & $gcc $gccProgramPrefix -std=c11 -O2 -Wall -Wextra -Werror -finput-charset=UTF-8 -municode `
      -o $hostTest .\windows\Test-PackageHost.c -lshell32
    if($LASTEXITCODE){throw 'Package host test build failed'}
    & $hostTest (Join-Path $PSScriptRoot 'NextPromptLabHost.exe')
    if($LASTEXITCODE){throw 'Package host regression failed'}
    $uiTest=Join-Path $env:TEMP ('NextPromptLab-ui-'+[guid]::NewGuid().ToString('N')+'.exe')
    & $gcc $gccProgramPrefix -std=c11 -O2 -Wall -Wextra -Werror -finput-charset=UTF-8 -municode `
      -o $uiTest .\windows\Test-ManagerUi.c -ladvapi32 -lcomctl32 -lgdi32 -lshell32 -luser32
    if($LASTEXITCODE){throw 'Native manager UI test build failed'}
    & $uiTest $PSScriptRoot
    if($LASTEXITCODE){throw 'Native manager UI regression failed'}
    node --test --test-reporter=spec `
      .\tests\compatibility.test.mjs `
      .\tests\predictions.test.mjs `
      .\tests\cockpit-predictions-rpc.test.mjs `
      .\tests\cockpit-predictions-live.test.mjs `
      .\tests\cockpit-predictions-rspack.test.mjs `
      .\tests\live-controller.test.mjs `
      .\tests\cli.test.mjs
    if($LASTEXITCODE){throw 'Module tests failed'}
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
      -ExecutionPolicy Bypass -File .\windows\Test-Installer.ps1
    if($LASTEXITCODE){throw 'Windows shortcut transaction tests failed'}
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
      -ExecutionPolicy Bypass -File .\windows\Test-ControllerHost.ps1
    if($LASTEXITCODE){throw 'Prediction controller logging tests failed'}
    & .\NextPromptCheck.exe --verify
    if($LASTEXITCODE){throw 'End-to-end check failed'}
}finally{
    if($winObject -and (Test-Path -LiteralPath $winObject)){Remove-Item -LiteralPath $winObject -Force}
    if($uiTest -and (Test-Path -LiteralPath $uiTest)){Remove-Item -LiteralPath $uiTest -Force}
    if($hostTest -and (Test-Path -LiteralPath $hostTest)){Remove-Item -LiteralPath $hostTest -Force}
    $env:TEMP=$oldTemp
    $env:TMP=$oldTmp
    Pop-Location
}
