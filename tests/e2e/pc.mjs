// 앱이 도는 '내 PC' 쪽에서 운영체제마다 다른 것만 모은다.
// 시험 자체와 SSH 서버는 늘 Linux에서 돈다. VT_E2E_PC=windows면 그 Linux는 WSL이고, 앱은 Windows에서 돈다.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ID = "io.github.reridy.visualterminal";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", ...opts });
const lines = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []);

/** tmp는 시험이 쓰는 Linux 임시 폴더, port는 WebDriver의 포트 */
export const openPc = (tmp, port) => (process.env.VT_E2E_PC === "windows" ? windows(port) : linux(tmp, port));

function linux(tmp, port) {
  const home = join(tmp, "pc");
  const downloads = join(home, "Downloads");
  const data = join(tmp, "data");
  const bin = join(tmp, "bin");
  const opened = join(tmp, "opened");
  for (const dir of [join(home, ".config"), downloads, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".config/user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
  // 'PC에 설치된 프로그램' 대신, 어떤 파일을 열었는지만 적는다.
  writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\necho "$1" >> ${opened}\n`, { mode: 0o755 });
  const app = resolve("src-tauri/target/debug/visual-terminal");
  return {
    windows: false,
    app,
    target: "linux-x86_64",
    files: tmp,
    path: (path) => path,
    fromPc: (path) => path,
    downloads,
    data: join(data, ID),
    openedFiles: () => lines(opened),
    openedUrls: () => lines(opened),
    linkFolder: (target, link) => symlinkSync(target, link),
    startDriver: () => spawn("WebKitWebDriver", [`--port=${port}`], {
      stdio: "ignore",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: data, WEBKIT_DISABLE_COMPOSITING_MODE: "1", TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" },
    }),
    capabilities: { "webkitgtk:browserOptions": { binary: app, args: [] } },
    /** 창이 닫힌 뒤에도 웹뷰 프로세스가 잠시 남아 데이터 폴더에 쓴다. */
    running: () => run("ps", ["-eo", "stat=,comm="]).split("\n").some((line) =>
      /^[^Z]\S*\s+(visual-terminal|WebKitNetwork|WebKitWeb(?!Driver))/.test(line)),
    setClip: (value) => run("xclip", ["-selection", "clipboard"], { input: value, stdio: ["pipe", "ignore", "ignore"] }),
    getClip: () => {
      try { return run("timeout", ["2", "xclip", "-selection", "clipboard", "-o"], { stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; }
    },
    bridge: resolve("src-tauri/target/debug/vt-mcp"),
    bridgeEnv: { ...process.env, XDG_DATA_HOME: data },
    close: () => {},
  };
}

function windows(port) {
  // 한글 Windows가 아니어도 결과를 UTF-8로 받는다.
  const ps = (script) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`, "utf16le").toString("base64")],
  { cwd: "/mnt/c" }).replaceAll("\r\n", "\n");
  const running = (pattern) => pattern.test(run("tasklist.exe", ["/fo", "csv", "/nh"], { cwd: "/mnt/c" }));
  const script = (name, args) => run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", toPc(join(files, name)), ...args], { cwd: "/mnt/c" });
  const fromPc = (path) => run("wslpath", ["-u", path]).trim();
  const toPc = (path) => path.replace(/^\/mnt\/([a-z])\//, (_, drive) => `${drive.toUpperCase()}:/`).replaceAll("/", "\\");
  const [home, roaming] = ps("$env:USERPROFILE; $env:APPDATA").trim().split("\n").map(fromPc);
  const files = join(home, "vt-e2e");
  const opened = join(files, "opened");
  rmSync(files, { recursive: true, force: true });
  mkdirSync(files);
  for (const name of ["input.ps1", "explorer.ps1"]) copyFileSync(resolve("tests/windows", name), join(files, name));
  const app = process.env.VT_E2E_APP; // visual-terminal.exe와 vt-mcp.exe가 있는 폴더(/mnt/c/...)
  // 'PC에 설치된 프로그램' 대신, 어떤 파일을 열었는지만 적는다.
  const log = join(files, "log.ps1");
  writeFileSync(log, `[IO.File]::AppendAllText('${toPc(opened)}', $args[0] + "\`n")`);
  ps(`New-Item -Force 'HKCU:\\Software\\Classes\\.docx' -Value vt-e2e | Out-Null
New-Item -Force 'HKCU:\\Software\\Classes\\vt-e2e\\shell\\open\\command' -Value 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${toPc(log)}" "%1"' | Out-Null`);
  return {
    windows: true,
    app: join(app, "visual-terminal.exe"),
    target: "windows-x86_64",
    files,
    path: toPc,
    fromPc,
    downloads: join(home, "Downloads"),
    data: join(roaming, ID),
    openedFiles: () => lines(opened).map(fromPc),
    openedUrls: null, // 브라우저가 실제로 열린다
    linkFolder: (target, link) => ps(`New-Item -ItemType Junction -Path '${toPc(link)}' -Target '${toPc(target)}' | Out-Null`),
    startDriver: () => spawn(process.env.VT_E2E_DRIVER, [`--port=${port}`, ...(process.env.VT_E2E_DRIVER_ARGS ?? "").split(" ").filter(Boolean)], { stdio: "ignore", cwd: "/mnt/c" }),
    start: () => spawn(join(app, "visual-terminal.exe"), [], { stdio: "ignore", cwd: "/mnt/c" }),
    stop: async () => {
      const kill = (...args) => { try { run("taskkill.exe", [...args, "/im", "visual-terminal.exe"], { cwd: "/mnt/c", stdio: "ignore" }); } catch {} };
      kill(); // 창의 닫기 단추와 같다
      for (let i = 0; i < 20 && running(/visual-terminal/); i++) await new Promise((r) => setTimeout(r, 100));
      if (running(/visual-terminal/)) kill("/f", "/t");
    },
    capabilities: { browserName: "webview2", "ms:edgeOptions": { debuggerAddress: "127.0.0.1:22428" } }, // build.mjs와 같은 포트
    running: () => running(/visual-terminal|msedgewebview2/),
    setClip: (value) => ps(`Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString("base64")}')))`),
    getClip: () => ps("[Console]::Out.Write((Get-Clipboard -Raw))"),
    bridge: join(app, "vt-mcp.exe"),
    bridgeEnv: process.env,
    /** 실제 키보드와 마우스처럼 입력한다. 동작은 input.ps1에 적혀 있다. */
    input: (steps) => script("input.ps1", ["-Steps", steps]),
    /** 탐색기로 연 파일의 화면 좌표 */
    explore: (folder, name) => script("explorer.ps1", ["-Folder", toPc(folder), "-Name", name]).trim().split(" ").map(Number),
    closeExplorer: () => ps("(New-Object -ComObject Shell.Application).Windows() | ForEach-Object { $_.Quit() }"),
    close: () => ps("Remove-Item -Recurse -Force 'HKCU:\\Software\\Classes\\vt-e2e', 'HKCU:\\Software\\Classes\\.docx'"),
  };
}
