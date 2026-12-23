# 头条草稿箱「普通浏览器」入箱脚本（Windows）。
# 原理：用普通方式启动 Chrome（不带任何自动化调试协议，头条不会拦截写操作），
#       打开头条号图文编辑器，用系统界面自动化写入标题、粘贴正文（带格式），让头条网页自己自动保存，
#       页面出现「草稿已保存」即成功。全程不点「预览」「定时发布」「预览并发布」。
# 用法：powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File uia-draft.ps1 -Title 标题 -HtmlFile 正文.html -TextFile 正文.txt
#       加 -PgcId <草稿编号> -ClearBody：打开已有草稿原地改正（先全选清空正文再粘贴），不新增草稿
# 输出：一行 RESULT: {"status":"saved|timeout|error|pasted_failed", ...}
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$HtmlFile,
  [Parameter(Mandatory = $true)][string]$TextFile,
  [string]$Profile = '',
  [string]$Chrome = '',
  [int]$LoadWaitSeconds = 60,
  [int]$SaveWaitSeconds = 60,
  [string]$PgcId = '',
  [switch]$ClearBody,
  [switch]$KeepOpen
)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = [Console]::OutputEncoding
if (-not $Profile) { $Profile = Join-Path $env:USERPROFILE '.dsh\toutiao-chrome-profile' }
if (-not $Chrome) {
  foreach ($c in @('C:\Program Files\Google\Chrome\Application\chrome.exe', 'D:\Programs\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe', 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe')) {
    if (Test-Path -LiteralPath $c) { $Chrome = $c; break }
  }
}
if (-not $Chrome) { throw '未找到本机 Chrome 或 Edge' }
$url = 'https://mp.toutiao.com/profile_v4/graphic/publish'
if ($PgcId) { $url = "$url`?pgc_id=$PgcId" }

function New-CfHtml([string]$fragment) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  $tmpl = "Version:0.9`r`nStartHTML:{0}`r`nEndHTML:{1}`r`nStartFragment:{2}`r`nEndFragment:{3}`r`n"
  $hdrLen = $enc.GetByteCount(($tmpl -f '0000000000', '0000000000', '0000000000', '0000000000'))
  $head = "<!DOCTYPE HTML PUBLIC ""-//W3C//DTD HTML 4.0 Transitional//EN"">`r`n<HTML><HEAD><META http-equiv=""Content-Type"" content=""text/html; charset=utf-8""></HEAD><BODY><!--StartFragment-->"
  $tail = '<!--EndFragment--></BODY></HTML>'
  $startHtml = $hdrLen
  $startFragment = $startHtml + $enc.GetByteCount($head)
  $endFragment = $startFragment + $enc.GetByteCount($fragment)
  $endHtml = $endFragment + $enc.GetByteCount($tail)
  return (($tmpl -f ('{0:D10}' -f $startHtml), ('{0:D10}' -f $endHtml), ('{0:D10}' -f $startFragment), ('{0:D10}' -f $endFragment)) + $head + $fragment + $tail)
}

function Emit($obj) { 'RESULT:' + ($obj | ConvertTo-Json -Compress -Depth 4) }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class UiaFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$trueCond = [System.Windows.Automation.Condition]::TrueCondition
$winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Chrome_WidgetWin_1')

function Find-ToutiaoWindow {
  # 只认技能专用浏览器配置的进程：用户自己的 Chrome 也可能开着标题为「头条号」的窗口，按标题找会认错窗口
  $pids = Get-SkillProfilePids
  foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)) {
    if ($pids -contains $w.Current.ProcessId -and $w.Current.Name -match '头条号') { return $w }
  }
  return $null
}
function Get-SkillProfilePids {
  $out = @()
  try {
    foreach ($p in (Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop)) {
      if ($p.CommandLine -and $p.CommandLine.Contains($Profile)) { $out += [int]$p.ProcessId }
    }
  } catch {
    # 取不到进程列表时返回空，调用方会按「没等到窗口」处理，不会退回到按标题认窗口
  }
  return ,$out
}
function Close-SkillWindows {
  # 关掉技能专用浏览器的全部可见窗口（不只是标题含「头条号」的：残留的空白窗口会让进程不退出、占着配置目录，
  # 后面的只读核对就起不来），等它退出；退不出再结束进程；最后留几秒让配置目录解锁，避免紧接着的启动读不到页面
  $script:skillPidsForClose = Get-SkillProfilePids
  if ($script:skillPidsForClose.Count -eq 0) { return }
  try {
    if (-not ('UiaCloseWin' -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class UiaCloseWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
}
"@
    }
    $cb = [UiaCloseWin+EnumProc]{ param($hw, $l) $pp = [uint32]0; [void][UiaCloseWin]::GetWindowThreadProcessId($hw, [ref]$pp); if ($script:skillPidsForClose -contains [int]$pp -and [UiaCloseWin]::IsWindowVisible($hw)) { [void][UiaCloseWin]::PostMessage($hw, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }; return $true }
    [void][UiaCloseWin]::EnumWindows($cb, [IntPtr]::Zero)
  } catch {}
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline -and (Get-SkillProfilePids).Count -gt 0) { Start-Sleep -Milliseconds 500 }
  foreach ($left in (Get-SkillProfilePids)) { Stop-Process -Id $left -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}
function Find-Element($win, [scriptblock]$test) {
  foreach ($e in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCond)) {
    if (& $test $e) { return $e }
  }
  return $null
}
function Get-Status($win) {
  $status = ''; $words = ''
  foreach ($e in $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCond)) {
    $n = $e.Current.Name
    if (-not $n) { continue }
    if ($n -match '草稿已保存|草稿保存中|保存失败|已自动保存') { $status = $n }
    elseif ($n -match '^共\s*(\d+)\s*字') { $words = $Matches[1] }
  }
  return @{ status = $status; words = $words }
}

$html = [System.IO.File]::ReadAllText($HtmlFile, [System.Text.Encoding]::UTF8)
$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
$data = New-Object System.Windows.Forms.DataObject
# 带格式正文必须以 UTF-8 字节流放进剪贴板：直接放字符串时 .NET 会按自己的序列化格式写入，粘贴出来中文全是乱码（2026-12-21 实测）。
$cfHtmlBytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes((New-CfHtml $html))
$data.SetData('HTML Format', [System.IO.MemoryStream]::new([byte[]]$cfHtmlBytes))
$data.SetData('UnicodeText', $text)
[System.Windows.Forms.Clipboard]::SetDataObject($data, $true)

$proc = Start-Process -FilePath $Chrome -ArgumentList @("--user-data-dir=`"$Profile`"", '--no-first-run', '--no-default-browser-check', '--force-renderer-accessibility', '--new-window', '--window-size=1440,1000', $url) -PassThru
$win = $null
$deadline = (Get-Date).AddSeconds($LoadWaitSeconds)
while ((Get-Date) -lt $deadline -and -not $win) { $win = Find-ToutiaoWindow; if (-not $win) { Start-Sleep -Seconds 1 } }
if (-not $win) { Emit @{ status = 'error'; message = '没等到头条号窗口' }; exit 2 }

$titleEl = $null
while ((Get-Date) -lt $deadline -and -not $titleEl) {
  $titleEl = Find-Element $win { param($e) $e.Current.Name -match '请输入文章标题' }
  if (-not $titleEl) { Start-Sleep -Seconds 1 }
}
if (-not $titleEl) { Emit @{ status = 'error'; message = "页面没出现标题输入框（当前窗口：$($win.Current.Name)），可能未登录" }; exit 3 }

$h = $win.Current.NativeWindowHandle
[void][UiaFg]::ShowWindow($h, 9)
[void][UiaFg]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 800
$vp = $titleEl.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$vp.SetValue($Title)
Start-Sleep -Milliseconds 800

$bodyEl = $null
while ((Get-Date) -lt $deadline -and -not $bodyEl) {
  $bodyEl = Find-Element $win { param($e) ($e.Current.ClassName -eq 'ProseMirror') -or ($e.Current.Name -match '请输入正文') }
  if (-not $bodyEl) { Start-Sleep -Seconds 1 }
}
if (-not $bodyEl) { Emit @{ status = 'error'; message = '没找到正文编辑框' }; exit 3 }
$bodyEl.SetFocus()
Start-Sleep -Milliseconds 900
$fg = [UiaFg]::GetForegroundWindow()
if ($fg -ne $h) {
  [void][UiaFg]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 900
  $fg = [UiaFg]::GetForegroundWindow()
}
if ($fg -ne $h) { Emit @{ status = 'pasted_failed'; message = '头条窗口没能切到前台，放弃粘贴正文（避免把内容粘到别的窗口）' }; if (-not $KeepOpen) { Close-SkillWindows }; exit 4 }
if ($ClearBody) {
  [System.Windows.Forms.SendKeys]::SendWait('^a')
  Start-Sleep -Milliseconds 400
  [System.Windows.Forms.SendKeys]::SendWait('{BACKSPACE}')
  Start-Sleep -Milliseconds 900
}
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Seconds 3

$saved = $false; $last = @{ status = ''; words = '' }
$deadline = (Get-Date).AddSeconds($SaveWaitSeconds)
while ((Get-Date) -lt $deadline) {
  $last = Get-Status $win
  if ($last.status -match '草稿已保存|已自动保存') { $saved = $true; break }
  if ($last.status -match '保存失败') { break }
  Start-Sleep -Seconds 2
}
if (-not $KeepOpen) {
  Close-SkillWindows
}
if ($saved) { Emit @{ status = 'saved'; wordsShown = $last.words; message = "页面显示「$($last.status)」" }; exit 0 }
Emit @{ status = 'timeout'; wordsShown = $last.words; message = "等待 $SaveWaitSeconds 秒没看到「草稿已保存」，最后状态「$($last.status)」" }
exit 5
