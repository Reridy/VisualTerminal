# 폴더를 탐색기로 왼쪽에 열고, 그 안에 있는 파일의 화면 좌표를 "x y"로 알려준다.
param([string]$Folder, [string]$Name)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type 'using System; using System.Runtime.InteropServices; public static class Win { [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr w, int x, int y, int cx, int cy, bool r); }'
Start-Process explorer.exe $Folder
$shell = New-Object -ComObject Shell.Application
$window = $null
foreach ($i in 1..60) {
  $window = $shell.Windows() | Where-Object { try { $_.Document.Folder.Self.Path -eq $Folder } catch { $false } } | Select-Object -First 1
  if ($window) { break }
  Start-Sleep -Milliseconds 500
}
if (-not $window) { throw '탐색기 창이 열리지 않았습니다' }
[void][Win]::MoveWindow([IntPtr]$window.HWND, 0, 0, 700, 700, $true)
# 탐색기는 처음에 알려진 확장자를 숨긴다.
$shown = [IO.Path]::GetFileNameWithoutExtension($Name)
$root = [Windows.Automation.AutomationElement]::FromHandle([IntPtr]$window.HWND)
$by = New-Object Windows.Automation.AndCondition(
  (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::ListItem)),
  (New-Object Windows.Automation.OrCondition(
    (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $Name)),
    (New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $shown)))))
foreach ($i in 1..40) {
  Start-Sleep -Milliseconds 500
  $item = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $by)
  if ($item) {
    $box = $item.Current.BoundingRectangle
    "$([int]($box.X + [Math]::Min(40, $box.Width / 2))) $([int]($box.Y + $box.Height / 2))"
    exit
  }
}
throw "탐색기에서 파일을 찾지 못했습니다: $Name"
