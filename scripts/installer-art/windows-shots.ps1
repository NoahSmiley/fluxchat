# Runs the installer CI just built on the Windows runner and photographs each window it shows, for
# checking the look on real Windows: welcome, installing, finished, a second run (the "already
# installed" page), the update window (/P /UPDATE, as the updater runs it) and the uninstaller.
# It drives the windows with messages (a button's WM_COMMAND), so it needs no mouse.
#
#   pwsh scripts/installer-art/windows-shots.ps1 -Setup <...-setup.exe> -Out <folder>
param([Parameter(Mandatory)] [string] $Setup, [Parameter(Mandatory)] [string] $Out)
$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $Out | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  // The visible dialog (NSIS's window class) whose title starts with `prefix`.
  public static IntPtr Find(string prefix) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      var cls = new StringBuilder(64); GetClassName(h, cls, 64);
      var title = new StringBuilder(256); GetWindowText(h, title, 256);
      if (cls.ToString() == "#32770" && title.ToString().StartsWith(prefix) && IsWindowVisible(h)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

function Wait-Window([string] $prefix, [int] $seconds = 30) {
  $until = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $until) {
    $h = [Win]::Find($prefix)
    if ($h -ne [IntPtr]::Zero) { return $h }
    Start-Sleep -Milliseconds 100
  }
  throw "no '$prefix' window after $seconds s"
}

# The window as it is drawn (PrintWindow with PW_RENDERFULLCONTENT), title bar and all.
function Save-Shot([IntPtr] $h, [string] $name) {
  $r = New-Object Win+RECT
  [void][Win]::GetWindowRect($h, [ref] $r)
  $bmp = New-Object System.Drawing.Bitmap ($r.R - $r.L), ($r.B - $r.T)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $dc = $g.GetHdc()
  $ok = [Win]::PrintWindow($h, $dc, 2)
  $g.ReleaseHdc($dc)
  if (-not $ok) { $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size) }
  $g.Dispose()
  $bmp.Save((Join-Path $Out "$name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Host "shot $name"
}

# A button press as NSIS's window takes it: WM_COMMAND with the button's id (BN_CLICKED), which works
# whether or not the window is active (BM_CLICK may not).
function Click([IntPtr] $h, [int] $id) { [void][Win]::SendMessage($h, 0x111, [IntPtr] $id, [Win]::GetDlgItem($h, $id)) }
function Button-Visible([IntPtr] $h, [int] $id) { [Win]::IsWindowVisible([Win]::GetDlgItem($h, $id)) }

# Frames of a progress page until its window shows a button again or goes away.
function Save-Progress([string] $prefix, [string] $name) {
  for ($i = 0; $i -lt 80; $i++) {
    $h = [Win]::Find($prefix)
    if ($h -eq [IntPtr]::Zero -or (Button-Visible $h 1)) { return }
    Save-Shot $h ("{0}-{1:D2}" -f $name, $i)
    Start-Sleep -Milliseconds 40
  }
}

function Stop-Flux { Get-Process flux-tauri -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 500 }

# First install: welcome, installing, finished.
$p = Start-Process -FilePath $Setup -PassThru
$h = Wait-Window "Flux Setup"
[void][Win]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 800
Save-Shot $h "01-welcome"
Click $h 1
Save-Progress "Flux Setup" "02-installing"
$h = Wait-Window "Flux Setup"
Start-Sleep -Milliseconds 500
Save-Shot $h "03-finish"
Click $h 1
$p.WaitForExit(30000) | Out-Null
Stop-Flux

# A second run: welcome says Next, then Tauri's "already installed" page.
$p = Start-Process -FilePath $Setup -PassThru
$h = Wait-Window "Flux Setup"
Start-Sleep -Milliseconds 800
Save-Shot $h "04-welcome-installed"
Click $h 1
Start-Sleep -Milliseconds 800
$h = Wait-Window "Flux Setup"
Save-Shot $h "05-already-installed"
Click $h 1
Save-Progress "Flux Setup" "06-reinstalling"
$h = Wait-Window "Flux Setup"
Click $h 1
$p.WaitForExit(30000) | Out-Null
Stop-Flux

# An update, as the updater runs it: only the progress window, closing itself.
$p = Start-Process -FilePath $Setup -ArgumentList "/P", "/UPDATE" -PassThru
[void](Wait-Window "Flux Setup")
Save-Progress "Flux Setup" "07-updating"
$p.WaitForExit(60000) | Out-Null
Stop-Flux

# The uninstaller: its first page, then its progress until it closes.
Start-Process -FilePath (Join-Path $env:LOCALAPPDATA "Flux\uninstall.exe")
$h = Wait-Window "Flux Uninstall"
Start-Sleep -Milliseconds 800
Save-Shot $h "08-uninstall"
Click $h 1
Save-Progress "Flux Uninstall" "09-uninstalling"
Write-Host "done: $Out"
