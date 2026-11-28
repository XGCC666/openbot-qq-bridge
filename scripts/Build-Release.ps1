[CmdletBinding()]
param([string]$UiSource,[string]$BaselineManager)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$destination = Join-Path (Split-Path $root -Parent) 'openbot-qq-bridge.zip'
$temp = Join-Path (Split-Path $root -Parent) ('.build-' + [Guid]::NewGuid().ToString('N'))
$candidate = Join-Path $temp 'candidate.zip'
$extract = Join-Path $temp 'Fresh install'
$stage = Join-Path $temp 'archive/openbot-qq-bridge'
$bridge = '独立桥接'
$manager = "$bridge/manager"
$ui = @('web/app.js','web/index.html','web/style.css','manager.test.mjs')
$files = @(
    '.gitignore','LICENSE','README.md','Install-Windows.cmd',
    'launcher/Start-Bridge.cs','launcher/ShortcutInstaller.cs','launcher/background.mjs',
    'scripts/Build-Release.ps1','scripts/Shortcut-Smoke.cs','scripts/Official-Fixture.cs','scripts/launcher.test.mjs',
    'qq-transport/README.md','qq-transport/index.mjs','qq-transport/package-lock.json',
    'qq-transport/package.json','qq-transport/qq-transport.test.mjs',
    "$bridge/core/bridge.test.mjs","$bridge/core/index.mjs","$bridge/core/local-scripts.mjs","$bridge/core/state.mjs",
    "$manager/README.md","$manager/credentials.mjs","$manager/http.mjs","$manager/server.mjs"
) + @($ui | ForEach-Object { "$manager/$_" })

function Run([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Failed: $Command $Arguments" }
}

try {
    New-Item -ItemType Directory -Path $extract,$stage -Force | Out-Null
    foreach ($entry in $files) {
        $source = Join-Path $root $entry
        if ($UiSource -and $entry.StartsWith("$manager/")) {
            $relativeUi = $entry.Substring($manager.Length + 1)
            if ($relativeUi -in $ui) { $source = Join-Path $UiSource $relativeUi }
        }
        $item = Get-Item -LiteralPath $source
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Not a plain file: $entry" }
        $target = Join-Path $stage $entry
        New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force | Out-Null
        Copy-Item -LiteralPath $item.FullName -Destination $target
    }
    $html = Get-Content -LiteralPath (Join-Path $stage "$manager/web/index.html") -Raw -Encoding UTF8
    $links = @([regex]::Matches($html,'openbot://plugins/[a-z]+') | ForEach-Object Value | Sort-Object)
    if (($links -join ' ') -ne 'openbot://plugins/discord openbot://plugins/slack openbot://plugins/telegram openbot://plugins/whatsapp') {
        throw 'Expected exactly the four official app links.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    Add-Type -AssemblyName System.IO.Compression
    $archive = [IO.Compression.ZipFile]::Open($candidate,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($entry in ($files | Sort-Object)) {
            $zipped = $archive.CreateEntry("openbot-qq-bridge/$entry",[IO.Compression.CompressionLevel]::Optimal)
            $zipped.LastWriteTime = [DateTimeOffset]::new(2026,1,1,0,0,0,[TimeSpan]::Zero)
            $inputFile = [IO.File]::OpenRead((Join-Path $stage $entry))
            try {
                $stream = $zipped.Open()
                try { $inputFile.CopyTo($stream) } finally { $stream.Dispose() }
            } finally { $inputFile.Dispose() }
        }
    } finally { $archive.Dispose() }
    [IO.Compression.ZipFile]::ExtractToDirectory($candidate,$extract)
    $clean = Join-Path $extract 'openbot-qq-bridge'
    $manifest = foreach ($entry in ($files | Sort-Object)) {
        $hash = (Get-FileHash -LiteralPath (Join-Path $clean $entry) -Algorithm SHA256).Hash
        if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $stage $entry) -Algorithm SHA256).Hash) { throw "Corrupt ZIP entry: $entry" }
        "$($hash.ToLowerInvariant())  $entry"
    }
    $savedCache = $env:npm_config_cache
    try {
        $env:npm_config_cache = Join-Path $temp 'npm-cache'
        Run (Join-Path $clean 'Install-Windows.cmd') @('--prepare')
        Run (Join-Path $clean 'Install-Windows.cmd') @('--prepare')
        Run 'npm.cmd' @('--prefix',(Join-Path $clean 'qq-transport'),'ci','--include=dev','--ignore-scripts','--no-audit','--no-fund')
    } finally { $env:npm_config_cache = $savedCache }
    $savedBaseline = $env:BRIDGE_BASELINE_MANAGER
    try {
        if ($BaselineManager) { $env:BRIDGE_BASELINE_MANAGER = (Resolve-Path -LiteralPath $BaselineManager).Path }
        Run 'node.exe' @('--test','--test-concurrency=1',(Join-Path $clean 'qq-transport/qq-transport.test.mjs'),(Join-Path $clean "$bridge/core/bridge.test.mjs"),(Join-Path $clean "$manager/manager.test.mjs"),(Join-Path $clean 'scripts/launcher.test.mjs'))
    } finally { $env:BRIDGE_BASELINE_MANAGER = $savedBaseline }
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $compilerFlags = @('/nologo','/codepage:65001','/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:Microsoft.CSharp.dll')
    $sources = @((Join-Path $clean 'launcher/Start-Bridge.cs'),(Join-Path $clean 'launcher/ShortcutInstaller.cs'))
    if (!(Test-Path -LiteralPath (Join-Path $clean 'launcher/OpenBotQQLauncher.exe'))) { throw 'The Windows entry point did not compile.' }
    $test = Join-Path $temp 'Shortcut-Smoke.exe'
    Run $csc @('/nologo','/target:winexe',"/out:$(Join-Path $temp 'OpenBot.exe')",(Join-Path $clean 'scripts/Official-Fixture.cs'))
    Run $csc ($compilerFlags + @('/target:exe','/main:ShortcutSmoke',"/out:$test",(Join-Path $clean 'scripts/Shortcut-Smoke.cs')) + $sources)
    Run $test @($temp)
    if ($UiSource) {
        foreach ($entry in $ui) { Copy-Item -LiteralPath (Join-Path $stage "$manager/$entry") -Destination (Join-Path $root "$manager/$entry") -Force }
    }
    $downloads = Join-Path $root 'downloads'
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null
    Copy-Item -LiteralPath $candidate -Destination $destination -Force
    Copy-Item -LiteralPath $candidate -Destination (Join-Path $downloads 'openbot-qq-bridge.zip') -Force
    $manifest | Set-Content -LiteralPath (Join-Path (Split-Path $root -Parent) 'SHA256SUMS.txt') -Encoding UTF8
    Get-FileHash -LiteralPath $destination -Algorithm SHA256
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
