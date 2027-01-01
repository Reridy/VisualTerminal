// Windows에서만 확인할 수 있는 것: 설치 파일, 실행 중인 연결 프로그램 위에 다시 설치하기, 이름 있는 파이프.
// 프로그램을 실제로 설치하므로 GitHub Actions처럼 버려도 되는 환경에서만 실행한다.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectAi } from "../mcp-client.mjs";

assert.ok(process.env.CI, "CI에서만 실행합니다");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bundle = "src-tauri/target/release/bundle/nsis";
const installer = join(bundle, readdirSync(bundle).find((f) => f.endsWith("-setup.exe")));
const dir = join(process.env.LOCALAPPDATA, "VisualTerminal");
const bridge = join(dir, "vt-mcp.exe");

execFileSync(installer, ["/S"]);
assert.ok(existsSync(bridge), `연결 프로그램이 설치되지 않았습니다: ${existsSync(dir) ? readdirSync(dir) : "폴더 없음"}`);
console.log("통과  설치 파일에 연결 프로그램이 들어 있다");

const ai = await connectAi(bridge);
assert.equal((await ai.tools()).length, 8);
const off = await ai.call("list_servers");
assert.ok(off.error && off.text.includes("VisualTerminal을 켜고"), off.text);
console.log("통과  앱이 꺼져 있으면 켜 달라고 알려준다");

execFileSync(installer, ["/S"]);
assert.ok(existsSync(bridge) && readdirSync(dir).some((f) => f.startsWith("vt-mcp-old-")), String(readdirSync(dir)));
assert.equal((await ai.tools()).length, 8);
console.log("통과  연결 프로그램이 켜져 있어도 다시 설치된다");

const main = readdirSync(dir).find((f) => f.endsWith(".exe") && !f.startsWith("vt-mcp") && !f.startsWith("uninstall"));
/** 설치 프로그램이 끌 수 없는 프로그램이 앱 파일을 열고 있는 동안 설치하고 종료 코드를 돌려준다. */
async function installWhileHeld(program) {
  const held = join(process.env.RUNNER_TEMP, "held");
  const script = join(process.env.RUNNER_TEMP, "hold.ps1");
  rmSync(held, { force: true });
  writeFileSync(script, `$f = [IO.File]::Open('${join(dir, main)}', 'Open', 'Read', 'ReadWrite, Delete'); New-Item '${held}'; Start-Sleep 600`);
  execFileSync("schtasks", ["/create", "/f", "/tn", "vt-hold", "/ru", "SYSTEM", "/sc", "once", "/st", "00:00", "/tr", `${program} -NoProfile -ExecutionPolicy Bypass -File ${script}`]);
  try {
    execFileSync("schtasks", ["/run", "/tn", "vt-hold"]);
    for (let i = 0; !existsSync(held); i++) {
      assert.ok(i < 60, "파일을 여는 작업이 시작되지 않았습니다");
      await sleep(500);
    }
    return spawnSync(installer, ["/S"]).status;
  } finally {
    execFileSync("schtasks", ["/end", "/tn", "vt-hold"]);
    execFileSync("schtasks", ["/delete", "/f", "/tn", "vt-hold"]);
  }
}
// 백신이나 Windows 서비스. 0.11.0까지는 여기서 설치가 멈췄다.
assert.equal(await installWhileHeld("powershell"), 0);
assert.ok(existsSync(join(dir, main)) && existsSync(bridge), String(readdirSync(dir)));
console.log("통과  끌 수 없는 프로그램이 앱 파일을 열고 있어도 설치된다");

// 관리자 권한으로 켠 앱. 이름만 같은 프로그램으로 흉내 낸다.
const fake = join(process.env.RUNNER_TEMP, main);
copyFileSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), fake);
assert.notEqual(await installWhileHeld(fake), 0);
assert.ok(existsSync(join(dir, main)) && existsSync(bridge), String(readdirSync(dir)));
console.log("통과  앱을 끌 수 없어 설치를 멈추면 쓰던 파일이 그대로 남는다");

const data = join(process.env.APPDATA, "io.github.reridy.visualterminal");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, "ai.json"), '{"enabled":true}');
const app = spawn(join(dir, main), { stdio: "ignore" });
try {
  // 앱이 켜지면 확인 창을 띄우고 기다리므로 답이 오지 않는다. 앱이 꺼지면 연결이 끊겼다고 답한다.
  // 켜져 있는 앱은 옆으로 치우지 않고 설치 프로그램이 끈다.
  let call;
  const start = Date.now();
  for (;;) {
    call = ai.call("list_servers");
    const early = await Promise.race([call, sleep(3000)]);
    if (!early) break;
    assert.ok(early.text.includes("VisualTerminal을 켜고"), early.text);
    // 새 환경에서는 WebView2가 처음 켜지는 데 오래 걸린다.
    if (Date.now() - start > 90_000) {
      console.log("실행 파일:", main, "종료 코드:", app.exitCode, "설정 폴더:", readdirSync(data));
      console.log(execFileSync("powershell", ["-NoProfile", "-Command",
        "Get-Process | Where-Object Name -match 'visual|vt-|webview' | Format-Table Name,Id,MainWindowTitle,Path | Out-String -Width 200; [IO.Directory]::GetFiles('\\\\.\\pipe\\') -match 'visual'; Get-WinEvent -FilterHashtable @{LogName='Application';Level=2} -MaxEvents 3 -ErrorAction SilentlyContinue | Format-List TimeCreated,Message"], { encoding: "utf8" }));
      assert.fail("앱이 90초 안에 통로를 열지 않았습니다");
    }
    await sleep(1000);
  }
  execFileSync(installer, ["/S"]);
  const lost = await Promise.race([call, sleep(10_000)]);
  assert.ok(lost, "설치 프로그램이 앱을 끄지 않았습니다");
  assert.ok(lost.error && lost.text.includes("연결이 끊어졌습니다"), lost.text);
  console.log("통과  이름 있는 파이프로 앱과 통신하고, 허락 없이는 답하지 않는다");
  console.log("통과  앱이 켜져 있으면 끄고 설치한다");
} finally {
  app.kill();
  ai.close();
}
