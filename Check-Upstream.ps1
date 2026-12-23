# Compare two upstream text files only. No remote script is executed.
param([string]$Proxy = '', [ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Tag)
$ErrorActionPreference='Stop'
$spec = Get-Content -Raw -LiteralPath "$PSScriptRoot\upstream.json" | ConvertFrom-Json
if (!$Tag) { $Tag = $spec.tag }
$opts = @{TimeoutSec=30}
if ($Proxy) { $opts.Proxy=$Proxy }
$changed = $false
foreach ($source in $spec.sources) {
    $url="https://raw.githubusercontent.com/jlcodes99/cockpit-tools/$Tag/$($source.path)"
    $body = (Invoke-WebRequest -Uri $url @opts).Content
    if ($body -is [byte[]]) { $body = [Text.Encoding]::UTF8.GetString($body) }
    $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($body)))
    $lines = @($body -split "\r?\n")
    $local = [IO.File]::ReadAllLines((Join-Path $PSScriptRoot $source.file))
    $total = 0
    $same = 0
    foreach ($part in $source.ranges) {
        $start, $end, $dest = $part
        for ($i=$start; $i -le $end; $i++) {
            $total++
            $j=$dest+$i-$start
            if ($i -le $lines.Count -and $j -le $local.Count -and
                [String]::Equals($lines[$i-1],$local[$j-1],[StringComparison]::Ordinal)) { $same++ }
        }
    }
    $pinned = $hash -eq $source.sha256
    Write-Output "$($source.file): upstreamSHA256=$pinned identicalLines=$same/$total"
    if (!$pinned -or $same -ne $total) { $changed=$true }
}
if ($changed) { Write-Output "Review upstream differences before updating."; exit 1 }
exit 0
