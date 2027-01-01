# Windows의 앱 화면을 시험한다. 시험 프로그램과 SSH 서버는 WSL의 Ubuntu에서 돌고, 앱은 Windows에서 돈다.
# WSL을 설치하고 방화벽을 끄므로 GitHub Actions처럼 버려도 되는 환경에서만 실행한다.
$ErrorActionPreference = 'Stop'
if (-not $env:CI) { throw 'CI에서만 실행합니다' }
$env:WSL_UTF8 = 1
$distro = 'Ubuntu-24.04'
function Invoke-Wsl([string]$script) {
  # 따옴표가 망가지지 않게 표준 입력 대신 base64로 넘긴다.
  $code = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script.Replace("`r", '')))
  wsl.exe -d $distro -u root --cd / -- bash -c "echo $code | base64 -d > /tmp/step.sh && bash -e /tmp/step.sh"
  if ($LASTEXITCODE) { throw "WSL 명령 실패: $LASTEXITCODE" }
}

# 앱 창(1100x720)보다 화면이 커야 한다.
Set-DisplayResolution -Width 1920 -Height 1080 -Force

# 한글 입력기를 켠다. 앱은 그 뒤에 켜져야 한다.
powershell.exe -NoProfile -Command "Set-WinUserLanguageList ko-KR -Force; Get-WinUserLanguageList | Select-Object LanguageTag, InputMethodTips"

# WebView2와 버전이 같은 드라이버를 받는다.
$webview = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}').pv
$driver = "$env:RUNNER_TEMP\driver"
curl.exe -sSf --retry 3 -o "$driver.zip" "https://msedgedriver.microsoft.com/$webview/edgedriver_win64.zip"
if ($LASTEXITCODE) { throw "드라이버를 받지 못했습니다: $webview" }
Expand-Archive "$driver.zip" $driver -Force
"WebView2 $webview"

wsl.exe --install -d $distro --no-launch --web-download
$repo = (Get-Location).Path
$app = "$repo\src-tauri\target\debug"
Invoke-Wsl @"
systemctl is-system-running --wait || :
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq openssh-server nano screen fish zip unzip python3 xz-utils > /dev/null
systemctl disable --now ssh.socket ssh.service 2>/dev/null || :
curl -sSf --retry 3 https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt -o /tmp/sums
name=`$(grep -o 'node-v22[^ ]*-linux-x64.tar.xz' /tmp/sums)
cd /tmp && curl -sSf --retry 3 -O "https://nodejs.org/dist/latest-v22.x/`$name" && grep "`$name" sums | sha256sum -c -
tar -xJf "`$name" -C /usr/local --strip-components=1
mkdir -p /opt/vt && cd "`$(wslpath -u '$repo')"
mkdir -p /opt/vt/src-tauri && cp -r src-tauri/tauri.conf.json src-tauri/icons /opt/vt/src-tauri/
cp -r package.json package-lock.json tests /opt/vt/
cd /opt/vt && npm ci --ignore-scripts --no-audit --no-fund
"@

# WSL에서 드라이버로 접속할 수 있게 한다.
$wslIp = (wsl.exe -d $distro -u root -- hostname -I).Trim().Split(' ')[0]
Set-NetFirewallProfile -All -Enabled False
try { Invoke-Wsl @"
cd /opt/vt
export VT_E2E_PC=windows E2E_ONLY='$env:E2E_ONLY' CI=1
export VT_E2E_APP="`$(wslpath -u '$app')" VT_E2E_DRIVER="`$(wslpath -u '$driver\msedgedriver.exe')"
export VT_E2E_DRIVER_ARGS='--allowed-ips=$wslIp --verbose --log-path=C:\driver.log'
export VT_E2E_DRIVER_HOST="`$(ip route show default | awk '{print `$3}')"
code=0; timeout 1500 node tests/e2e/run.mjs || code=`$?
mkdir -p "`$(wslpath -u '$repo')/tests/e2e/out" && cp -r tests/e2e/out/. "`$(wslpath -u '$repo')/tests/e2e/out/"
exit `$code
"@ } finally {
  New-Item -Force -ItemType Directory tests\e2e\out | Out-Null
  Copy-Item C:\driver.log tests\e2e\out\ -ErrorAction SilentlyContinue
  Add-Type -AssemblyName System.Windows.Forms,System.Drawing
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $i = New-Object Drawing.Bitmap $b.Width,$b.Height
  [Drawing.Graphics]::FromImage($i).CopyFromScreen(0, 0, 0, 0, $i.Size)
  $i.Save("$repo\tests\e2e\out\desktop.png")
  # 기록만 보고도 실패를 알 수 있게 작게 줄여 남긴다.
  foreach ($file in Get-ChildItem tests\e2e\out\* -Include $(if ($env:VT_ALL_SHOTS) { "*.png" } else { "desktop.png", "fail-*.png" })) {
    $from = [Drawing.Image]::FromFile($file.FullName); $m = New-Object IO.MemoryStream
    (New-Object Drawing.Bitmap $from, 900, ([int](900 * $from.Height / $from.Width))).Save($m, [Drawing.Imaging.ImageFormat]::Jpeg)
    "JPEG $($file.BaseName) $([Convert]::ToBase64String($m.ToArray()))"
  }
}
