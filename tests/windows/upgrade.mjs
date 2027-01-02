// 직전 배포판을 쓰던 PC에 새 설치 파일을 깔아도 앱이 다시 켜지고 서버 목록이 남는지 확인한다.
// 프로그램을 실제로 설치하므로 GitHub Actions처럼 버려도 되는 환경에서만 실행한다.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

assert.ok(process.env.CI, "CI에서만 실행합니다");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { version } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const bundle = "src-tauri/target/release/bundle/nsis";
const installer = resolve(bundle, readdirSync(bundle).find((f) => f.endsWith("-setup.exe")));
const old = join(process.env.RUNNER_TEMP, "old");
mkdirSync(old, { recursive: true });
execFileSync("gh", ["release", "download", "--repo", "Reridy/VisualTerminal", "--pattern", "*-setup.exe", "--dir", old, "--clobber"], { stdio: "inherit" });
const oldInstaller = join(old, readdirSync(old)[0]);
const oldVersion = oldInstaller.match(/_(\d+\.\d+\.\d+)_/)[1];

const look = () => execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "tests/windows/window.ps1"], { encoding: "utf8" })
  .split(/\r?\n/).filter(Boolean);
async function waitWindow(version) {
  let seen = [];
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(2000)) {
    seen = look();
    if (seen[0]?.startsWith(`버전 ${version}`) && seen.includes(`v${version}`) && seen.some((s) => s.includes("옮겨 갈 서버"))) return;
  }
  assert.fail(`${version} 화면에 서버 목록이 보이지 않습니다:\n${seen.join("\n")}`);
}

const data = join(process.env.APPDATA, "io.github.reridy.visualterminal");
mkdirSync(data, { recursive: true });
const hosts = JSON.stringify([{ id: "7d0f7f0e-51f4-4f5c-9f3e-0d2f5f4f1a11", name: "옮겨 갈 서버", address: "nas.example.test", port: 22, user: "me", auth: "password", keyPath: "", keyId: "" }]);
writeFileSync(join(data, "hosts.json"), hosts);

execFileSync(oldInstaller, ["/S"]);
const dir = join(process.env.LOCALAPPDATA, "VisualTerminal");
const main = readdirSync(dir).find((f) => f.endsWith(".exe") && !f.startsWith("vt-mcp") && !f.startsWith("uninstall"));
spawn(join(dir, main), { stdio: "ignore", detached: true }).unref();
await waitWindow(oldVersion);
console.log(`통과  직전 배포판 ${oldVersion}이 켜지고 서버 목록이 보인다`);

// 앱 안의 업데이트가 설치 프로그램에 주는 것과 같은 값. 앱을 켜 둔 채로 실행한다.
spawn(installer, ["/P", "/R", "/UPDATE"], { stdio: "ignore", detached: true }).unref();
await sleep(5000);
await waitWindow(version);
assert.equal(JSON.parse(readFileSync(join(data, "hosts.json"), "utf8"))[0].name, "옮겨 갈 서버");
console.log(`통과  ${version}으로 업데이트하면 앱이 다시 켜지고 서버 목록이 남는다`);
execFileSync("taskkill", ["/f", "/im", main]);
