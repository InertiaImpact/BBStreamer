param([switch]$Startup)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot
$url = 'http://127.0.0.1:8085'
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$launcher = Join-Path $root 'BBStreamer.vbs'
$command = '"{0}" "{1}" --startup' -f (Join-Path $env:SystemRoot 'System32\wscript.exe'), $launcher
$mutex = New-Object System.Threading.Mutex($false, 'Local\BBStreamer-Tray')
$owned = $mutex.WaitOne(0, $false)
if (-not $owned) {
  if (-not $Startup) { Start-Process $url }
  $mutex.Dispose()
  exit
}

function Get-Controller {
  try {
    $config = Invoke-RestMethod "$url/api/config" -TimeoutSec 3
    if ($config.application -eq 'BBStreamer') { return $config }
  } catch {}
  return $null
}

function Show-Error([string]$message) {
  [System.Windows.Forms.MessageBox]::Show($message, 'BBStreamer', 'OK', 'Error') | Out-Null
}

$tray = $null
try {
  $config = Get-Controller
  if (-not $config) {
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    if (-not (Test-Path (Join-Path $root 'node_modules\mqtt\package.json'))) {
      throw 'BBStreamer dependencies are missing. Run Start.cmd to install them.'
    }
    $main = Join-Path $root 'src\main.mjs'
    $process = Start-Process -FilePath $node -ArgumentList ('"{0}"' -f $main) -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
      Start-Sleep -Milliseconds 350
      $process.Refresh()
      if ($process.HasExited) { throw 'BBStreamer could not start. Check whether another app is using port 8085.' }
      $config = Get-Controller
    } until ($config -or [DateTime]::UtcNow -ge $deadline)
    if (-not $config) { throw 'BBStreamer did not respond. Check its local log.' }
  }

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $open = $menu.Items.Add('Open dashboard')
  $startupItem = $menu.Items.Add('Start with Windows')
  $startupItem.CheckOnClick = $false
  $existing = (Get-ItemProperty -Path $registry -Name BBStreamer -ErrorAction SilentlyContinue).BBStreamer
  $startupItem.Checked = $existing -eq $command
  $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
  $quit = $menu.Items.Add('Quit BBStreamer')

  $tray = New-Object System.Windows.Forms.NotifyIcon
  $tray.Icon = [System.Drawing.SystemIcons]::Application
  $tray.Text = 'BBStreamer'
  $tray.ContextMenuStrip = $menu
  $tray.Visible = $true
  $open.Add_Click({ Start-Process $url })
  $tray.Add_DoubleClick({ Start-Process $url })
  $startupItem.Add_Click({
    try {
      $existing = (Get-ItemProperty -Path $registry -Name BBStreamer -ErrorAction SilentlyContinue).BBStreamer
      if ($startupItem.Checked) {
        if ($existing -eq $command) { Remove-ItemProperty -Path $registry -Name BBStreamer }
        $startupItem.Checked = $false
      } else {
        if ($existing -and $existing -ne $command) { throw 'Another BBStreamer startup entry already exists.' }
        Set-ItemProperty -Path $registry -Name BBStreamer -Value $command -Type String
        $startupItem.Checked = $true
      }
    } catch { Show-Error $_.Exception.Message }
  })
  $quit.Add_Click({
    try {
      $config = Get-Controller
      if ($config) {
        $state = Invoke-RestMethod "$url/api/state" -TimeoutSec 4
        if ($state.streamCount -gt 0) {
          $answer = [System.Windows.Forms.MessageBox]::Show(
            'A stream is active. Quit BBStreamer and stop the stream?', 'BBStreamer', 'YesNo', 'Question')
          if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
        }
        Invoke-RestMethod "$url/api/shutdown" -Method Post -Headers @{ Origin=$url; 'X-BB-CSRF'=$config.csrf } -ContentType 'application/json' -Body '{}' -TimeoutSec 5 | Out-Null
      }
      [System.Windows.Forms.Application]::Exit()
    } catch { Show-Error 'BBStreamer could not shut down. Try again.' }
  })
  if (-not $Startup) { Start-Process $url }
  [System.Windows.Forms.Application]::Run()
} catch {
  Show-Error $_.Exception.Message
} finally {
  if ($tray) { $tray.Visible = $false; $tray.Dispose() }
  if ($owned) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
