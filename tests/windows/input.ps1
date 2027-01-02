# 실제 키보드와 마우스처럼 Windows에 입력을 넣는다. 드라이버의 입력은 웹뷰 안에서만 생겨 Windows를 거치지 않는다.
# 한 번에 여러 동작을 받는다. 예: "app; move 10 20; down; move 200 20; up; keys ctrl+c"
# app은 그 뒤의 좌표를 앱 화면 안의 좌표로 읽게 하고, screen은 바탕 화면의 좌표로 읽게 한다.
param([string]$Steps)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Native {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct Mouse { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct Key { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct Body { [FieldOffset(0)] public Mouse mouse; [FieldOffset(0)] public Key key; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Body body; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, Input[] inputs, int size);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr window, int x, int y, int w, int h, bool repaint);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  static void Send(Input input) {
    if (SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input))) != 1) throw new Exception("SendInput " + Marshal.GetLastWin32Error());
  }
  public static void MouseEvent(uint flags, int x, int y) {
    var input = new Input();
    input.body.mouse.flags = flags;
    input.body.mouse.dx = (int)Math.Ceiling(x * 65536.0 / GetSystemMetrics(0));
    input.body.mouse.dy = (int)Math.Ceiling(y * 65536.0 / GetSystemMetrics(1));
    Send(input);
  }
  public static void KeyEvent(ushort vk, bool up) {
    var input = new Input { type = 1 };
    input.body.key.vk = vk;
    input.body.key.scan = (ushort)MapVirtualKey(vk, 0);
    input.body.key.flags = up ? 2u : 0u;
    Send(input);
  }
}
'@
[void][Native]::SetProcessDPIAware()
$vk = @{ ctrl = 0x11; shift = 0x10; enter = 0x0D; escape = 0x1B; hangul = 0x15 }
function Code($name) { if ($vk.ContainsKey($name)) { $vk[$name] } else { [int][char]$name.ToUpper() } }
function Window { (Get-Process visual-terminal | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1).MainWindowHandle }
$origin = New-Object Native+Point
$at = New-Object Native+Point
foreach ($step in $Steps.Split(';')) {
  $word = @($step.Trim().Split(' ', [StringSplitOptions]::RemoveEmptyEntries))
  switch ($word[0]) {
    'app' { $origin = New-Object Native+Point; [void][Native]::ClientToScreen((Window), [ref]$origin) }
    'screen' { $origin = New-Object Native+Point }
    'place' { [void][Native]::ShowWindow((Window), 9); [void][Native]::MoveWindow((Window), $word[1], $word[2], $word[3], $word[4], $true); Start-Sleep -Milliseconds 300 }
    'move' {
      # 사람이 끌 때처럼 조금씩 움직인다.
      $x = $origin.X + [int]$word[1]; $y = $origin.Y + [int]$word[2]
      foreach ($i in 1..10) {
        [Native]::MouseEvent(0x8001, $at.X + ($x - $at.X) * $i / 10, $at.Y + ($y - $at.Y) * $i / 10)
        Start-Sleep -Milliseconds 20
      }
      $at.X = $x; $at.Y = $y
    }
    'down' { [Native]::MouseEvent(2, 0, 0); Start-Sleep -Milliseconds 80 }
    'up' { [Native]::MouseEvent(4, 0, 0); Start-Sleep -Milliseconds 80 }
    'click' { [Native]::MouseEvent(2, 0, 0); [Native]::MouseEvent(4, 0, 0); Start-Sleep -Milliseconds 80 }
    'rightclick' { [Native]::MouseEvent(8, 0, 0); [Native]::MouseEvent(16, 0, 0); Start-Sleep -Milliseconds 80 }
    'keys' {
      foreach ($combo in $word[1..($word.Length - 1)]) {
        $codes = @($combo.Split('+') | ForEach-Object { Code $_ })
        foreach ($c in $codes) { [Native]::KeyEvent($c, $false) }
        [array]::Reverse($codes)
        foreach ($c in $codes) { [Native]::KeyEvent($c, $true) }
        Start-Sleep -Milliseconds 40
      }
    }
    'wait' { Start-Sleep -Milliseconds $word[1] }
    default { throw "모르는 동작: $step" }
  }
}
