param(
  [string]$FFmpeg = 'C:\ProgramData\chocolatey\lib\ffmpeg\tools\ffmpeg\bin\ffmpeg.exe'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $root '.build-resources'
$controller = Join-Path $build 'controller'
$board = Join-Path $build 'bambuboard'
$runtime = Join-Path $build 'runtime'
$browser = Join-Path $build 'browser'
$sourceBoard = Join-Path $root '.runtime\bambuboard'
$chrome = Get-ChildItem -LiteralPath (Join-Path $build 'browsers') -Directory -Filter 'chromium-*' |
  Sort-Object Name -Descending | Select-Object -First 1
if (-not $chrome -or -not (Test-Path (Join-Path $chrome.FullName 'chrome-win64\chrome.exe'))) {
  throw 'Download Chromium with Playwright before preparing the installer.'
}
if (-not (Test-Path $FFmpeg)) { throw 'Supply the path to a full FFmpeg executable.' }
foreach ($dir in @($controller, $board, $runtime, $browser)) {
  if (Test-Path -LiteralPath $dir) { throw "The package folder already exists: $dir" }
  New-Item -ItemType Directory -Path $dir | Out-Null
}
foreach ($item in @('src', 'public', 'windows', 'widgets')) {
  Copy-Item -LiteralPath (Join-Path $root $item) -Destination $controller -Recurse
}
foreach ($item in @('package.json', 'package-lock.json')) {
  Copy-Item -LiteralPath (Join-Path $root $item) -Destination $controller
}
Push-Location $controller
try {
  & npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw 'Controller dependencies could not be installed.' }
} finally { Pop-Location }
foreach ($item in @('src', 'views', 'public', 'OBS_settings', 'node_modules')) {
  Copy-Item -LiteralPath (Join-Path $sourceBoard $item) -Destination $board -Recurse
}
foreach ($item in @('package.json', 'LICENSE')) {
  Copy-Item -LiteralPath (Join-Path $sourceBoard $item) -Destination $board
}
# electron-builder excludes folders named node_modules while copying resources.
# Stage them under different names and restore their names in the package.
Move-Item -LiteralPath (Join-Path $controller 'node_modules') -Destination (Join-Path $build 'controller-dependencies')
Move-Item -LiteralPath (Join-Path $board 'node_modules') -Destination (Join-Path $build 'board-dependencies')
Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination (Join-Path $runtime 'node.exe')
Copy-Item -LiteralPath $FFmpeg -Destination (Join-Path $runtime 'ffmpeg.exe')
$ffmpegLicense = Join-Path (Split-Path (Split-Path $FFmpeg)) 'LICENSE'
if (Test-Path -LiteralPath $ffmpegLicense) { Copy-Item -LiteralPath $ffmpegLicense -Destination (Join-Path $runtime 'FFMPEG-LICENSE.txt') }
Copy-Item -Path (Join-Path $chrome.FullName 'chrome-win64\*') -Destination $browser -Recurse

Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap 256,256
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.Color]::FromArgb(20,29,39))
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(112,225,188))
$points = @([System.Drawing.Point]::new(92,55), [System.Drawing.Point]::new(92,201), [System.Drawing.Point]::new(200,128))
$graphics.FillPolygon($brush, $points)
$memory = New-Object System.IO.MemoryStream
$bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
$png = $memory.ToArray()
$file = [System.IO.File]::Create((Join-Path $build 'app-icon.ico'))
$writer = New-Object System.IO.BinaryWriter $file
$writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]1)
$writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0)
$writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$png.Length); $writer.Write([uint32]22)
$writer.Write($png)
$writer.Dispose(); $memory.Dispose(); $brush.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
