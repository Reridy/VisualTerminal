# 켜져 있는 앱의 실행 파일 버전과 창에 보이는 글자를 알려준다. 배포판에는 드라이버를 붙일 수 없어 화면 읽기 기능을 쓴다.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$app = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -like "$env:LOCALAPPDATA\VisualTerminal\*" } | Select-Object -First 1
if (-not $app) { exit }
"버전 $((Get-Item $app.Path).VersionInfo.ProductVersion)"
$root = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
$root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }
