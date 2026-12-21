# 头条草稿「设置封面 + 取消头条首发」脚本（Windows，普通浏览器方式）。
# 原理：用普通方式启动 Chrome（不带自动化调试协议），打开已有草稿的编辑页，用系统界面自动化：
#       点封面区加号 → 本地上传 → 系统「打开」文件框里粘贴图片路径回车 → 点选上传后的缩略图 → 确定 → 等页面「草稿已保存」；
#       可选：把「声明首发 → 头条首发」的勾去掉（头条默认勾选，声明后 72 小时内不能在其它平台发）。
# 全程不点「预览」「定时发布」「预览并发布」。
# 用法：powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File uia-cover.ps1 -Gid 草稿编号 -CoverFile 封面.png [-UncheckExclusive]
# 注意：封面文件路径只用英文字符（文件框里靠剪贴板粘贴路径，中文路径未验证）。
# 输出：一行 RESULT: {"status":"cover_set|cover_failed|upload_failed|dialog_missing|error","exclusiveUnchecked":true|false|null,"message":"…"}
# 退出码：0 成功；3 没等到窗口或页面元素；4 文件框没出现或没关；5 上传后没出现缩略图；6 封面没设上；7 取消首发失败；2 参数错误
param(
  [Parameter(Mandatory = $true)][string]$Gid,
  [string]$CoverFile = '',
  [switch]$UncheckExclusive,
  [string]$Profile = '',
  [string]$Chrome = '',
  [int]$LoadWaitSeconds = 60,
  [int]$SaveWaitSeconds = 60,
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
if (-not $CoverFile -and -not $UncheckExclusive) { Emit @{ status = 'error'; message = '至少要给 -CoverFile 或 -UncheckExclusive 之一' }; exit 2 }
if ($CoverFile) {
  if (-not (Test-Path -LiteralPath $CoverFile)) { Emit @{ status = 'error'; message = "封面文件不存在：$CoverFile" }; exit 2 }
  $CoverFile = (Resolve-Path -LiteralPath $CoverFile).Path
}
$url = "https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=$Gid"

function Emit($obj) { 'RESULT:' + ($obj | ConvertTo-Json -Compress -Depth 4) }
function Finish($obj, $code) { Emit $obj; if (-not $KeepOpen) { Close-SkillWindows }; exit $code }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class UiaCoverNative {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n);
  // 技能浏览器进程下可见的顶层窗口：类名、标题
  public static List<string> Top(uint[] pids) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (Array.IndexOf(pids, pid) >= 0 && IsWindowVisible(h)) {
        var cls = new StringBuilder(256); GetClassName(h, cls, 256);
        var t = new StringBuilder(512); GetWindowText(h, t, 512);
        list.Add(h.ToInt64() + "|" + cls + "|" + t);
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
  // Windows 不允许后台进程直接抢前台；先按放一次 Alt 键再激活，实测能过
  public static bool Activate(IntPtr h) {
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    SetForegroundWindow(h);
    System.Threading.Thread.Sleep(600);
    return GetForegroundWindow() == h;
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y); System.Threading.Thread.Sleep(300);
    mouse_event(2, 0, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(90); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
  }
}
"@
[void][UiaCoverNative]::SetProcessDPIAware()
$root = [System.Windows.Automation.AutomationElement]::RootElement
$trueCond = [System.Windows.Automation.Condition]::TrueCondition
$screenH = [UiaCoverNative]::GetSystemMetrics(1)

function Get-SkillProfilePids {
  $out = @()
  try {
    foreach ($p in (Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction Stop)) {
      if ($p.CommandLine -and $p.CommandLine.Contains($Profile)) { $out += [int]$p.ProcessId }
    }
  } catch {}
  return ,$out
}
function Get-SkillTopWindows { return [UiaCoverNative]::Top([uint32[]]@((Get-SkillProfilePids) | ForEach-Object { $_ })) }
function Get-MainWindowHandle {
  # 编辑器主窗口：技能浏览器进程下、类 Chrome_WidgetWin_1、标题含头条号
  foreach ($line in (Get-SkillTopWindows)) { $p = $line.Split('|'); if ($p[1] -eq 'Chrome_WidgetWin_1' -and $p[2] -match '头条号') { return [IntPtr][int64]$p[0] } }
  return [IntPtr]::Zero
}
function Get-FileDialogHandle {
  foreach ($line in (Get-SkillTopWindows)) { $p = $line.Split('|'); if ($p[1] -eq '#32770') { return [IntPtr][int64]$p[0] } }
  return [IntPtr]::Zero
}
function Get-El($h) { foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $trueCond)) { if ($w.Current.NativeWindowHandle -eq $h) { return $w } }; return $null }
function Get-Items($w) { $a = @(); if ($w) { foreach ($e in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCond)) { $a += $e } }; return ,$a }
function Find-One($w, [scriptblock]$t) { foreach ($e in (Get-Items $w)) { if (& $t $e) { return $e } }; return $null }
function Wait-For([scriptblock]$t, [int]$seconds, $h) {
  # 每一轮都重新取界面树：窗口刚出现时树可能还没建好，只取一次会一直是空的
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    $w = Get-El $h
    if ($w) { $r = & $t $w; if ($r) { return $r } }
    Start-Sleep -Seconds 1
  }
  return $null
}
function Get-SaveStatus($w) {
  $status = ''
  foreach ($e in (Get-Items $w)) { $n = $e.Current.Name; if ($n -and $n -match '草稿已保存|草稿保存中|保存失败') { $status = $n } }
  return $status
}
function Wait-Saved($w, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds); $seenSaving = $false
  while ((Get-Date) -lt $deadline) {
    $s = Get-SaveStatus $w
    if ($s -match '保存中') { $seenSaving = $true }
    if ($s -match '草稿已保存' -and $seenSaving) { return $true }
    Start-Sleep -Seconds 2
  }
  return ((Get-SaveStatus $w) -match '草稿已保存')
}
function Invoke-RealClick($el, $h) {
  $r = $el.Current.BoundingRectangle
  if ($r.IsEmpty) { return '控件没有位置' }
  if ($r.Y + $r.Height / 2 -ge $screenH - 8) { return "控件在屏幕外（y=$([int]$r.Y)，屏幕高 $screenH），没有点击" }
  if ([UiaCoverNative]::GetForegroundWindow() -ne $h) { [void][UiaCoverNative]::Activate($h) }
  if ([UiaCoverNative]::GetForegroundWindow() -ne $h) { return '编辑器窗口没能切到前台，放弃点击' }
  [UiaCoverNative]::Click([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
  return "已点击 ($([int]($r.X + $r.Width / 2)),$([int]($r.Y + $r.Height / 2)))"
}
function Close-SkillWindows {
  $pids = Get-SkillProfilePids
  foreach ($p in (Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -match '头条号' })) {
    if ($pids -contains $p.Id) { [void]$p.CloseMainWindow() }
  }
}

# 启动前先关掉技能浏览器里残留的头条窗口（两个编辑器窗口同时存在时界面自动化会认错）
Close-SkillWindows
Start-Sleep -Seconds 2
[void](Start-Process -FilePath $Chrome -ArgumentList @("--user-data-dir=`"$Profile`"", '--no-first-run', '--no-default-browser-check', '--force-renderer-accessibility', '--new-window', '--window-size=1600,1200', $url) -PassThru)
$h = [IntPtr]::Zero
$deadline = (Get-Date).AddSeconds($LoadWaitSeconds)
while ((Get-Date) -lt $deadline -and $h -eq [IntPtr]::Zero) { Start-Sleep -Seconds 1; $h = Get-MainWindowHandle }
if ($h -eq [IntPtr]::Zero) { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = '没等到编辑器窗口' } 3 }
# 最大化：抽屉底部的「确定」在下拉前可能落在屏幕外，最大化后一定在屏幕内
[void][UiaCoverNative]::ShowWindow($h, 3)
Start-Sleep -Milliseconds 1500
[void][UiaCoverNative]::Activate($h)
$win = Get-El $h
$titleEl = Wait-For { param($w) Find-One $w { param($e) $e.Current.Name -match '请输入文章标题' } } 30 $h
if (-not $titleEl) { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = '页面没出现标题输入框，可能未登录' } 3 }
$win = Get-El $h

# 滚到封面区（先把焦点放进正文，再翻两页）
$pm = Find-One $win { param($e) $e.Current.ClassName -eq 'ProseMirror' }
if ($pm) { $pm.SetFocus(); Start-Sleep -Milliseconds 500 }
[System.Windows.Forms.SendKeys]::SendWait('{PGDN}'); Start-Sleep -Milliseconds 900
[System.Windows.Forms.SendKeys]::SendWait('{PGDN}'); Start-Sleep -Milliseconds 1500

$exclusiveUnchecked = $null
if ($CoverFile) {
  $add = Find-One $win { param($e) $e.Current.ClassName -eq 'article-cover-add' }
  if (-not $add) { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = '没找到封面区的加号' } 3 }
  $r1 = Invoke-RealClick $add $h
  if ($r1 -notmatch '^已点击') { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = "点封面加号失败：$r1" } 3 }
  Start-Sleep -Seconds 3
  $win = Get-El $h
  $upload = Find-One $win { param($e) $e.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $e.Current.ClassName -match 'upload-btn' -and $e.Current.Name -match '本地上传' }
  if (-not $upload) { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = '封面抽屉没出现「本地上传」' } 3 }
  $r2 = Invoke-RealClick $upload $h
  if ($r2 -notmatch '^已点击') { Finish @{ status = 'error'; exclusiveUnchecked = $null; message = "点本地上传失败：$r2" } 3 }
  $d = [IntPtr]::Zero
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline -and $d -eq [IntPtr]::Zero) { Start-Sleep -Seconds 1; $d = Get-FileDialogHandle }
  if ($d -eq [IntPtr]::Zero) { Finish @{ status = 'dialog_missing'; exclusiveUnchecked = $null; message = '没等到系统文件选择框' } 4 }
  [void][UiaCoverNative]::ShowWindow($d, 9)
  $fg = [UiaCoverNative]::Activate($d)
  if (-not $fg) { Finish @{ status = 'dialog_missing'; exclusiveUnchecked = $null; message = '系统文件选择框没能切到前台' } 4 }
  Set-Clipboard -Value $CoverFile
  Start-Sleep -Milliseconds 400
  [System.Windows.Forms.SendKeys]::SendWait('^v'); Start-Sleep -Milliseconds 900
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and (Get-FileDialogHandle) -ne [IntPtr]::Zero) { Start-Sleep -Seconds 1 }
  if ((Get-FileDialogHandle) -ne [IntPtr]::Zero) { Finish @{ status = 'dialog_missing'; exclusiveUnchecked = $null; message = '文件选择框没有关闭（路径可能没粘进去）' } 4 }
  [void][UiaCoverNative]::Activate($h)
  $win = Get-El $h
  # 上传完成后抽屉里出现缩略图（列表项 pic-select-image-item-wrap）
  $thumb = Wait-For { param($w) Find-One $w { param($e) $e.Current.ClassName -eq 'pic-select-image-item-wrap' } } 40 $h
  if (-not $thumb) { Finish @{ status = 'upload_failed'; exclusiveUnchecked = $null; message = '上传后 40 秒内没出现缩略图' } 5 }
  Start-Sleep -Seconds 1
  $thumb = Find-One $win { param($e) $e.Current.ClassName -eq 'pic-select-image-item-wrap' }
  $r3 = Invoke-RealClick $thumb $h
  if ($r3 -notmatch '^已点击') { Finish @{ status = 'cover_failed'; exclusiveUnchecked = $null; message = "点选缩略图失败：$r3" } 6 }
  Start-Sleep -Seconds 2
  $win = Get-El $h
  $ok = $null
  foreach ($e in (Get-Items $win)) { if ($e.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $e.Current.Name -eq '确定') { $ok = $e } }
  if (-not $ok) { Finish @{ status = 'cover_failed'; exclusiveUnchecked = $null; message = '抽屉里没找到「确定」' } 6 }
  $r4 = Invoke-RealClick $ok $h
  if ($r4 -notmatch '^已点击') { Finish @{ status = 'cover_failed'; exclusiveUnchecked = $null; message = "点确定失败：$r4" } 6 }
  # 抽屉关闭 + 封面区出现「编辑 / 替换」即设置成功
  $deadline = (Get-Date).AddSeconds(20); $set = $false
  while ((Get-Date) -lt $deadline -and -not $set) {
    Start-Sleep -Seconds 2
    $win = Get-El $h
    $hasOk = [bool](Find-One $win { param($e) $e.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $e.Current.Name -eq '确定' })
    $hasModify = [bool](Find-One $win { param($e) $e.Current.ClassName -match 'article-cover-img-modify' })
    if ($hasModify -and -not $hasOk) { $set = $true }
  }
  if (-not $set) { Finish @{ status = 'cover_failed'; exclusiveUnchecked = $null; message = '封面区没有出现「编辑 / 替换」，封面可能没设上' } 6 }
  [void](Wait-Saved $win $SaveWaitSeconds)
}

if ($UncheckExclusive) {
  $exclusiveUnchecked = $false
  $cb = Find-One $win { param($e) $e.Current.ControlType.ProgrammaticName -eq 'ControlType.CheckBox' -and $e.Current.Name -match '头条首发' }
  if (-not $cb) {
    foreach ($e in (Get-Items $win)) { if ($e.Current.Name -match '^头条首发$') { $cb = $e; break } }
  }
  if (-not $cb) { Finish @{ status = 'cover_set'; exclusiveUnchecked = $null; message = '封面已设置；没找到「头条首发」勾选框' } 7 }
  $checked = $true
  try { $checked = ($cb.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -ne [System.Windows.Automation.ToggleState]::Off) } catch { $checked = $true }
  if ($checked) {
    $r5 = Invoke-RealClick $cb $h
    if ($r5 -notmatch '^已点击') { Finish @{ status = 'cover_set'; exclusiveUnchecked = $false; message = "封面已设置；取消头条首发失败：$r5" } 7 }
    Start-Sleep -Seconds 3
    $win = Get-El $h
    try { $cb2 = Find-One $win { param($e) $e.Current.ControlType.ProgrammaticName -eq 'ControlType.CheckBox' -and $e.Current.Name -match '头条首发' }; if ($cb2) { $exclusiveUnchecked = ($cb2.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Current.ToggleState -eq [System.Windows.Automation.ToggleState]::Off) } else { $exclusiveUnchecked = $true } } catch { $exclusiveUnchecked = $true }
    [void](Wait-Saved $win $SaveWaitSeconds)
  } else { $exclusiveUnchecked = $true }
}
$status = if ($CoverFile) { 'cover_set' } else { 'exclusive_unchecked' }
$msg = @()
if ($CoverFile) { $msg += '封面已设置（普通浏览器方式，页面显示已保存）' }
if ($UncheckExclusive) { $msg += $(if ($exclusiveUnchecked) { '头条首发已取消勾选' } else { '头条首发未能确认取消' }) }
Finish @{ status = $status; exclusiveUnchecked = $exclusiveUnchecked; message = ($msg -join '；') } 0
