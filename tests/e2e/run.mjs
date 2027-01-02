// 실제로 빌드한 앱을 실제 sshd에 붙여 SPEC.md의 완료 기준을 확인한다.
// Linux 전용이고 root 권한이 필요하다(시험용 사용자와 SSH 서버를 만든다).
// 실행: npm run e2e:build && sudo -E xvfb-run -a npm run e2e
// Windows의 앱은 WSL 안에서 이 시험을 돌려 확인한다. 실행 방법은 .github/workflows/build.yml에 있다.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectAi } from "../mcp-client.mjs";
import { openPc } from "./pc.mjs";

const OUT = resolve("tests/e2e/out");
const USER = "vt-e2e";
const PASSWORD = "맞는-pw-1234";
const PASSPHRASE = "key-pass";
const SSH_PORT = 22422;
const DRIVER_PORT = 22423;
const FAKE_PORT = 22424;
const WEB_PORT = 22425;
const UPDATE_PORT = 22426; // build.mjs가 시험용 앱에 넣는 주소와 같아야 한다

const GITHUB_PORT = 22427; // build.mjs가 시험용 앱에 넣는 주소와 같아야 한다

assert.equal(process.getuid(), 0, "root 권한으로 실행해야 합니다");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "vt-e2e-"));
chmodSync(tmp, 0o755);
const pc = openPc(tmp, DRIVER_PORT);
assert.ok(existsSync(pc.app), "먼저 앱을 빌드하세요: npm run e2e:build");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, fn, timeout = 10000) {
  const end = Date.now() + timeout;
  let last;
  do {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(`시간 초과: ${what}${last ? ` (${last.message})` : ""}`);
}

// ---------- 시험용 SSH 서버 ----------
const keygen = (name, ...args) => {
  run("ssh-keygen", ["-q", "-f", join(tmp, name), ...args]);
  return join(tmp, name);
};
const hostKeys = [keygen("host1", "-t", "ed25519", "-N", ""), keygen("host2", "-t", "ed25519", "-N", "")];
const fingerprint = (key) => run("ssh-keygen", ["-lf", `${key}.pub`]).split(" ")[1];
const userKeys = {
  plain: keygen("plain", "-t", "ed25519", "-N", ""),
  rsa: keygen("rsa", "-t", "rsa", "-b", "2048", "-N", ""),
  locked: keygen("locked", "-t", "ed25519", "-N", PASSPHRASE),
};
// 앱이 읽을 수 있는 곳에 둔다.
if (pc.files !== tmp) {
  for (const [name, path] of Object.entries(userKeys)) {
    for (const end of ["", ".pub"]) copyFileSync(path + end, join(pc.files, name + end));
    userKeys[name] = join(pc.files, name);
  }
}

let sshd;
async function startSshd(hostKey) {
  sshd?.kill("SIGKILL");
  const config = join(tmp, "sshd_config");
  writeFileSync(
    config,
    [
      `Port ${SSH_PORT}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, "UsePAM yes",
      "PasswordAuthentication yes", "KbdInteractiveAuthentication no", "PidFile none",
      `AuthorizedKeysFile ${tmp}/authorized_keys .ssh/authorized_keys`, "StrictModes no", `AllowUsers ${USER}`,
      "Subsystem sftp internal-sftp",
    ].join("\n"),
  );
  await sleep(200);
  sshd = spawn("/usr/sbin/sshd", ["-D", "-e", "-f", config], { stdio: "ignore" });
  await until("sshd 시작", () => new Promise((ok) => {
    const s = net.connect(SSH_PORT, "127.0.0.1", () => { s.destroy(); ok(true); }).on("error", () => ok(false));
  }));
}

// ---------- WebDriver ----------
let driver, session;
async function wd(method, path, body, timeout = 20000) {
  const res = await fetch(`http://${process.env.VT_E2E_DRIVER_HOST ?? "127.0.0.1"}:${DRIVER_PORT}${path}`, {
    method,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const { value } = await res.json();
  if (value?.error) throw new Error(`${value.error}: ${value.message}`);
  return value;
}
const s = (method, path, body) => wd(method, `/session/${session}${path}`, body);
const js = (script, ...args) => s("POST", "/execute/sync", { script, args });
const find = async (css) => Object.values(await s("POST", "/element", { using: "css selector", value: css }))[0];

async function openApp() {
  pc.start?.();
  const value = await wd("POST", "/session", {
    capabilities: { alwaysMatch: pc.capabilities },
  }, 120000); // 새 Windows에서는 WebView2가 처음 켜지는 데 오래 걸린다.
  session = value.sessionId;
  await until("앱 화면", () => js("return !!document.querySelector('#empty')?.textContent"));
}
async function closeApp() {
  await s("DELETE", "").catch((e) => { if (!pc.windows) throw e; });
  await pc.stop?.();
  await until("앱 종료", () => !pc.running());
}
const shot = async (name) => writeFileSync(join(OUT, `${name}.png`), Buffer.from(await s("GET", "/screenshot"), "base64"));

const text = (css) => js("return [...document.querySelectorAll(arguments[0])].filter(e => e.offsetParent || e.closest('dialog')).map(e => e.textContent).join('\\n')", css);
/** 목록 끝에 조금만 보이는 단추는 WebDriver가 누르지 못하므로 먼저 보이게 한다. */
async function pressElement(el) {
  await js("arguments[0].scrollIntoView({ block: 'nearest' })", el);
  await s("POST", `/element/${Object.values(el)[0]}/click`, {});
}
async function click(label, scope = "body") {
  // 창이 겹쳐 있으면 맨 위의 창에서 찾는다.
  const el = await until(`'${label}' 버튼`, () =>
    js("return [...document.querySelectorAll(arguments[0] + ' button')].reverse().find(b => (b.textContent === arguments[1] || b.ariaLabel === arguments[1]) && b.getClientRects().length && !b.disabled) ?? null", scope, label));
  await pressElement(el);
}
async function type(css, value) {
  const id = await until(css, () => find(css));
  await js("document.querySelector(arguments[0]).scrollIntoView({ block: 'nearest' })", css);
  await s("POST", `/element/${id}/clear`, {});
  await s("POST", `/element/${id}/value`, { text: value });
}
const waitText = (css, part, timeout) =>
  until(`${css}에 '${part}'`, async () => (await text(css)).includes(part), timeout).catch(async (e) => {
    throw new Error(`${e.message}\n현재 내용: ${await text(css)}`);
  });

const screen = () => text(".panel:not([hidden]) .xterm-rows > div");
// WebDriver에서 "\n"은 줄바꿈 문자라서, 실제 Enter 키(\uE007)로 바꿔 누른다.
const keys = async (value) =>
  s("POST", `/element/${await find(".panel:not([hidden]) .xterm-helper-textarea")}/value`, { text: value.replaceAll("\n", "\uE007") });
async function ctrl(key) {
  await js("document.querySelector('.panel:not([hidden]) .xterm-helper-textarea').focus()");
  await s("POST", "/actions", { actions: [{ type: "key", id: "kb", actions: [
    { type: "keyDown", value: "\uE009" }, { type: "keyDown", value: key },
    { type: "keyUp", value: key }, { type: "keyUp", value: "\uE009" },
  ] }] });
}
const waitScreen = (part, timeout) =>
  until(`터미널에 '${part}'`, async () => (await screen()).replaceAll("\u00a0", " ").includes(part), timeout).catch(async (e) => {
    throw new Error(`${e.message}\n현재 화면:\n${await screen()}`);
  });

async function addHost({ name, address = "127.0.0.1", port = SSH_PORT, key, stored }) {
  await click("서버 추가", "aside");
  await type("dialog [name=name]", name);
  await type("dialog [name=address]", address);
  await type("dialog [name=port]", String(port));
  await type("dialog [name=user]", USER);
  if (key) {
    await s("POST", `/element/${await find("dialog input[value=key]")}/click`, {});
    await type("dialog [name=keyPath]", pc.path(key));
  }
  if (stored) {
    await s("POST", `/element/${await find("dialog input[value=stored]")}/click`, {});
    await js("const o = document.querySelector('dialog [name=keyId]'); o.value = [...o.options].find(x => x.text === arguments[0]).value", stored);
  }
  await click("저장", "dialog");
  await waitText("#hosts", name);
}
async function hostButton(name, label) {
  const el = await js("return [...document.querySelectorAll('#hosts li')].find(l => l.querySelector('strong').textContent === arguments[0]).querySelectorAll('.host-actions button')[arguments[1]]", name, ["접속", "수정", "삭제"].indexOf(label));
  await pressElement(el);
}
async function closeTab(connected) {
  await click(await js("return document.querySelector('.tab.active .icon').ariaLabel"));
  if (connected) await click("접속 끊기", "dialog");
  await until("탭 닫힘", () => js("return !document.querySelector('.tab.active') || !document.querySelector('dialog')"));
}

const waitDialogGone = () => until("창 닫힘", () => js("return !document.querySelector('dialog')"));

// ---------- 파일 화면 ----------
const files = ".panel:not([hidden]) .files:not([hidden])";
const jobs = ".panel:not([hidden]) .transfers";
/** 작업이 모두 끝나기를 기다렸다가 줄을 지운다. 금방 끝난 작업은 줄이 없을 수 있다. */
const clearJobs = async () => {
  await until("작업 끝남", async () => !(await js("return !!document.querySelector(arguments[0] + ' progress')", jobs)));
  await js("document.querySelectorAll(arguments[0] + ' button').forEach((b) => b.click())", jobs);
};
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
async function clickRow(name, times = 1) {
  const el = await until(`'${name}' 파일`, () =>
    js("return [...document.querySelectorAll(arguments[0] + ' tbody tr')].find(r => r.dataset.name === arguments[1])?.querySelector('button') ?? null", files, name));
  await js("arguments[0].scrollIntoView({ block: 'center' })", el);
  const mouse = { type: "pointer", id: "mouse", actions: [
    { type: "pointerMove", origin: el, x: 0, y: 0 },
    ...Array(times).fill([{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]).flat(),
  ] };
  await s("POST", "/actions", { actions: [mouse] });
}
async function goTo(path) {
  // 앞의 폴더를 다 읽으면 주소 칸이 바뀌므로 먼저 기다린다.
  await until("앞 폴더 열림", () => js("return !document.querySelector(arguments[0] + ' > .status').textContent.includes('불러오는')", files));
  await type(`${files} [name=path]`, path);
  await s("POST", `/element/${await find(`${files} [name=path]`)}/value`, { text: "\uE007" });
  await until(`${path} 열림`, () => js("return document.querySelector(arguments[0] + ' [name=path]').value === arguments[1] && !document.querySelector(arguments[0] + ' > .status').textContent.includes('불러오는')", files, path));
}
/** 실제 끌어다 놓기 때 Tauri가 보내는 것과 같은 이벤트를 보낸다. */
const drop = (paths) =>
  js("window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'tauri://drag-drop', payload: { paths: arguments[0], position: { x: 1, y: 1 } } })", paths.map(pc.path));
const waitTransfer = async (part, timeout = 30000) => {
  await waitText(jobs, part, timeout);
  await click("지우기", jobs);
};

// ---------- 시험 ----------
const results = [];
// E2E_ONLY=편집 처럼 주면 이름이 맞는 시험만 한다. 앞선 시험에 기대지 않는 묶음(탐색, 터미널, 화면, 편집, 관리자, 시스템, 앱, AI, 동기화)에만 쓸 수 있다.
const only = process.env.E2E_ONLY;
async function test(name, fn) {
  if (only && !name.match(only)) return;
  const start = Date.now();
  try {
    await fn();
    results.push(true);
    console.log(`통과  ${name} (${((Date.now() - start) / 1000).toFixed(1)}초)`);
  } catch (e) {
    results.push(false);
    console.log(`실패  ${name}\n${e.message}`);
    await shot(`fail-${results.length}`).catch(() => {});
    // 다음 시험이 열린 창이나 탭의 영향을 받지 않게 앱을 새로 띄운다.
    await closeApp().catch(() => {});
    await openApp();
  }
}

function cleanAdminFiles() {
  for (const path of ["/etc/vt-e2e", "/etc/sudoers.d/vt-e2e", "/var/backups/visualterminal/etc/vt-e2e",
    "/srv/vt-e2e", "/var/backups/visualterminal/srv/vt-e2e"]) {
    rmSync(path, { recursive: true, force: true });
  }
}

const APT = "/srv/vt-e2e-apt";
function cleanApps() {
  const names = run("sh", ["-c", "dpkg-query -W -f '${Package}\\n' 'vt-e2e-*' 2>/dev/null || :"]).split("\n").filter(Boolean);
  if (names.length) run("dpkg", ["--purge", "--force-all", ...names], { stdio: "ignore" });
  for (const path of [APT, "/etc/apt/apt.conf.d/99vt-e2e", "/etc/vt-e2e-app.conf", "/var/lib/visualterminal"]) {
    rmSync(path, { recursive: true, force: true });
  }
}

const fake = net.createServer((c) => c.on("error", () => {})); // 접속은 받지만 아무 말도 하지 않는 서버
const web = net.createServer((c) => c.on("error", () => {}).end("HTTP/1.1 400 Bad Request\r\n\r\n"));
const children = []; // 시험하려고 켜 둔 프로세스
let release = null; // 업데이트 서버가 안내할 내용. null이면 새 버전 없음
const updates = http.createServer((req, res) => {
  if (req.url === "/app") return res.end("fake installer");
  if (!release) return res.writeHead(204).end();
  res.end(JSON.stringify(release));
});

/** 가짜 GitHub. 로그인, 저장소 목록, 파일 하나만 흉내 낸다. */
const hub = {
  online: true, allowed: false, repos: [{ full_name: "me/list", private: true }], file: null, pushes: 0, serial: 0,
  refresh: null, access: null, beforePut: null, refusePut: false, log: [],
};
const github = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!hub.online) return res.destroy();
  const send = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const url = req.url.split("?")[0];
  hub.log.push(`${req.method} ${url} ${body}`);
  if (url === "/login/device/code") {
    return send(200, { device_code: "dev", user_code: "ABCD-1234", expires_in: 60, interval: 1, verification_uri: "http://evil.test" });
  }
  if (url === "/login/oauth/access_token") {
    const form = new URLSearchParams(body);
    assert.equal(form.get("client_id"), "test-client");
    assert.equal(form.get("client_secret"), null);
    const refreshing = form.get("grant_type") === "refresh_token";
    if (!refreshing && !hub.allowed) return send(200, { error: "authorization_pending" });
    if (refreshing && form.get("refresh_token") !== hub.refresh) return send(200, { error: "bad_refresh_token" });
    hub.serial += 1;
    hub.refresh = `refresh-${hub.serial}`;
    hub.access = `access-${hub.serial}`;
    return send(200, { access_token: hub.access, expires_in: 28800, refresh_token: hub.refresh });
  }
  if (req.headers.authorization !== `Bearer ${hub.access}`) return send(401, {});
  if (url === "/api/user") return send(200, { login: "me" });
  if (url === "/api/user/installations") return send(200, { installations: [{ id: 7 }] });
  if (url === "/api/user/installations/7/repositories") return send(200, { repositories: hub.repos });
  if (url !== "/api/repos/me/list/contents/visualterminal-sync.json") return send(404, {});
  if (req.method === "GET") return hub.file ? send(200, hub.file) : send(404, {});
  const { content, sha } = JSON.parse(body);
  const race = hub.beforePut;
  hub.beforePut = null;
  race?.();
  if (hub.refusePut) return send(403, {});
  if (hub.file && sha !== hub.file.sha) return send(sha ? 409 : 422, {});
  hub.pushes += 1;
  hub.file = { sha: `sha-${hub.pushes}-${Math.random()}`, content: content.replace(/(.{60})/g, "$1\n") };
  send(200, {});
});
try {
  try { run("userdel", ["-rf", USER], { stdio: "ignore" }); } catch {}
  rmSync(`/run/screen/S-${USER}`, { recursive: true, force: true });
  run("useradd", ["-m", "-s", "/bin/bash", USER]);
  run("chpasswd", [], { input: `${USER}:${PASSWORD}` });
  const home = `/home/${USER}`;
  writeFileSync(`${home}/.bashrc`, "export LANG=C.UTF-8\nPS1='$ '\n");
  writeFileSync(`${home}/.hushlogin`, "");
  writeFileSync(`${home}/한글 파일.txt`, "안녕하세요\n");
  const uid = Number(run("id", ["-u", USER]));
  for (const f of [".bashrc", ".hushlogin", "한글 파일.txt"]) chownSync(`${home}/${f}`, uid, uid);
  cleanAdminFiles();
  writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) ALL\n`, { mode: 0o440 });
  writeFileSync(join(tmp, "authorized_keys"), Object.values(userKeys).map((k) => run("cat", [`${k}.pub`])).join(""));
  mkdirSync("/run/sshd", { recursive: true });
  await startSshd(hostKeys[0]);
  fake.listen(FAKE_PORT, "127.0.0.1");
  web.listen(WEB_PORT, "127.0.0.1");
  updates.listen(UPDATE_PORT, "127.0.0.1");
  github.listen(GITHUB_PORT, "127.0.0.1");

  const { downloads } = pc;
  driver = pc.startDriver();
  await until("WebDriver", () => wd("GET", "/status"));
  await openApp();

  await test("기준 1: 서버 추가·수정·삭제가 되고 앱을 다시 켜도 남는다", async () => {
    await addHost({ name: "비번 서버" });
    await addHost({ name: "지울 서버" });
    await hostButton("지울 서버", "수정");
    await type("dialog [name=name]", "고친 서버");
    await click("저장", "dialog");
    await waitText("#hosts", "고친 서버");
    await closeApp();
    await openApp();
    await waitText("#hosts", "비번 서버");
    await waitText("#hosts", "고친 서버");
    await shot("1-hosts");
    await hostButton("고친 서버", "삭제");
    await click("삭제", "dialog");
    await until("삭제됨", async () => !(await text("#hosts")).includes("고친 서버"));
  });

  await test("기준 4: 처음 접속할 때 실제 서버와 같은 지문을 보여주고 확인받는다", async () => {
    const id = await find("#hosts .host-main");
    const origin = { "element-6066-11e4-a52e-4f735466cecf": id };
    await s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions: [
      { type: "pointerMove", origin, x: 0, y: 0 },
      ...[0, 1].flatMap(() => [{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]),
    ] }] });
    await waitText("dialog", "비밀번호");
    await type("dialog [name=secret]", "틀린비번");
    await click("접속", "dialog");
    await waitText("dialog dl", fingerprint(hostKeys[0]));
    await shot("4-new-host-key");
    await click("지문 저장하고 접속", "dialog");
  });

  await test("기준 2·5: 비밀번호가 틀리면 알려주고, 맞으면 접속된다", async () => {
    await waitText("dialog .error", "비밀번호가 맞지 않습니다", 15000);
    await shot("5-wrong-password");
    await type("dialog [name=secret]", PASSWORD);
    await click("접속", "dialog");
    await waitScreen("$");
  });

  await test("기준 3: ls와 한글 파일 이름·내용 출력", async () => {
    await keys("ls; cat *.txt\n");
    await waitScreen("한글 파일.txt");
    await waitScreen("안녕하세요");
  });

  await test("기준 3: 한글을 입력해 nano로 저장", async () => {
    await keys("nano memo\n");
    await waitScreen("GNU nano");
    await keys("가나다 테스트");
    await waitScreen("가나다 테스트");
    await shot("3-nano");
    await ctrl("o");
    await waitScreen("File Name to Write");
    await keys("\n");
    await waitScreen("Wrote 1 line");
    await ctrl("x");
    await until("파일 저장", () => run("cat", [`${home}/memo`]).includes("가나다 테스트"));
  });

  await test("보안: 붙여넣은 글의 제어 문자를 지우고, 여러 줄은 확인받는다", async () => {
    const paste = (text) => js(`const data = new DataTransfer(); data.setData("text/plain", arguments[0]);
      document.querySelector(".panel:not([hidden]) .xterm-helper-textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))`, text);
    await keys("clear\n");
    await paste("echo one-\u001b[201~line");
    await waitScreen("$ echo one-[201~line");
    await ctrl("c");
    await paste("touch ~/pasted-1\u001b[201~\r\ntouch ~/pasted-2\n");
    await waitText("dialog", "2줄을 붙여넣을까요");
    await shot("13-paste");
    await click("취소", "dialog");
    await sleep(500);
    assert.ok(!readdirSync(home).some((n) => n.startsWith("pasted")));
    await paste("touch ~/pasted-3\ntouch ~/pasted-4\n");
    await click("붙여넣기", "dialog");
    await waitScreen("touch ~/pasted-4");
    await keys("\n");
    await until("붙여넣은 명령 실행", () => existsSync(`${home}/pasted-3`) && existsSync(`${home}/pasted-4`));
    await keys("rm ~/pasted-*; clear\n");
  });

  await test("기준 3: top 실행과 종료", async () => {
    await keys("clear; top\n");
    await waitScreen("load average");
    await shot("3-top");
    await keys("q");
  });

  await test("기준 3: 창 크기를 바꾸면 터미널 크기도 바뀐다", async () => {
    const size = async (tag) => {
      await keys(`clear; echo ${tag}=$(stty size)=\n`);
      const re = new RegExp(`${tag}=(\\d+)\\D(\\d+)=`);
      const m = await until("stty", async () => (await screen()).match(re));
      return [Number(m[1]), Number(m[2])];
    };
    const rect = await s("GET", "/window/rect");
    const before = await size("A");
    await s("POST", "/window/rect", { width: 800, height: 520 });
    await sleep(500);
    const after = await size("B");
    assert.ok(after[0] < before[0] && after[1] < before[1], `${before} → ${after}`);
    await s("POST", "/window/rect", { width: rect.width, height: rect.height });
    console.log(`      ${before.join("x")} → ${after.join("x")} (줄x칸)`);
  });

  await test("출력이 쏟아져도 Ctrl+C로 바로 멈춘다", async () => {
    await keys("yes 0123456789012345678901234567890123456789\n");
    await sleep(3000);
    const start = Date.now();
    await ctrl("c");
    await keys("echo stop-$((40+2))\n");
    await waitScreen("stop-42", 10000);
    console.log(`      멈추기까지 ${((Date.now() - start) / 1000).toFixed(1)}초`);
  });

  await test("기준 5: 연결이 끊기면 알려주고 다시 접속할 수 있다", async () => {
    run("pkill", ["-KILL", "-u", USER, "sshd"]);
    await waitText(".panel:not([hidden]) .banner", "연결이 끊어졌습니다");
    await shot("5-lost");
    await click("다시 접속");
    await type("dialog [name=secret]", PASSWORD);
    await click("접속", "dialog");
    await until("접속됨", () => js("return document.querySelector('.tab.active').dataset.state === 'connected'"));
    await keys("exit\n");
    await waitText(".panel:not([hidden]) .banner", "터미널을 종료했습니다");
    await closeTab(false);
  });

  for (const [kind, label] of [["plain", "Ed25519 키"], ["rsa", "RSA 키"]]) {
    await test(`기준 2: ${label}로 접속`, async () => {
      await addHost({ name: label, key: userKeys[kind] });
      await hostButton(label, "접속");
      await waitScreen("$");
      await closeTab(true);
    });
  }

  await test("기준 2: 암호 걸린 키로 접속", async () => {
    await addHost({ name: "잠긴 키", key: userKeys.locked });
    await hostButton("잠긴 키", "접속");
    await waitText("dialog", "SSH 키 암호");
    await type("dialog [name=secret]", "아님");
    await click("접속", "dialog");
    await waitText("dialog .error", "암호가 맞지 않습니다");
    await type("dialog [name=secret]", PASSPHRASE);
    await click("접속", "dialog");
    await waitScreen("$");
    await closeTab(true);
  });

  await test("기준 5: 주소·포트·응답 없음·SSH 아님을 구분해 알려준다", async () => {
    const cases = [
      ["없는 주소", { address: "no-such-host.invalid" }, "주소를 찾을 수 없습니다"],
      ["닫힌 포트", { port: 22499 }, "접속을 거부했습니다"],
      ["무응답", { port: FAKE_PORT }, "SSH 응답이 없습니다"],
      ["웹 서버", { port: WEB_PORT }, "SSH 서버인지 확인"],
    ];
    for (const [name, opts, message] of cases) {
      await addHost({ name, key: userKeys.plain, ...opts });
      await hostButton(name, "접속");
      await waitText(".panel:not([hidden]) .banner", message, 25000);
      await closeTab(false);
    }
  });

  // ---------- 조각 2 ----------
  const key = async (...held) => s("POST", "/actions", { actions: [{ type: "key", id: "kb", actions: [
    ...held.map((value) => ({ type: "keyDown", value })), ...held.toReversed().map((value) => ({ type: "keyUp", value })),
  ] }] });
  const CTRL = "\uE009", SHIFT = "\uE008", ALT = "\uE00A", HOME = "\uE011", DELETE = "\uE017", ENTER = "\uE007";
  const [F2, F5, UP, DOWN, LEFT, RIGHT] = ["\uE032", "\uE035", "\uE013", "\uE015", "\uE012", "\uE014"];
  const list = `${files} > .list`;
  const asUser = (command) => run("su", [USER, "-c", command]);
  await test("파일 1: 폴더 이동, 정렬 정보, 숨김 파일 켜고 끄기", async () => {
    asUser("mkdir -p ~/work/안쪽 && echo hi > ~/work/안쪽/a.txt && ln -s ~/work ~/work-link && touch \"$(printf '/home/vt-e2e/work/bad\\377name')\"");
    await hostButton("Ed25519 키", "접속");
    await clickRow("work", 2);
    await waitText(`${files} tbody`, "안쪽");
    assert.equal(await js("return document.querySelector(arguments[0] + ' [name=path]').value", files), `${home}/work`);
    assert.ok(await js("return document.querySelector(arguments[0] + ' .name:disabled') !== null", files), "읽을 수 없는 이름은 잠근다");
    await click("상위 폴더");
    await waitText(`${files} tbody`, "work-link");
    assert.ok(!(await text(`${files} tbody`)).includes(".bashrc"));
    await s("POST", `/element/${await find(`${files} [name=showHidden]`)}/click`, {});
    await waitText(`${files} tbody`, ".bashrc");
    await shot("6-files");
    // 폴더를 읽는 동안 주소를 쓰기 시작해도 쓰던 글자가 남는다.
    await js("[...document.querySelectorAll(arguments[0] + ' .path button')].pop().click(); document.querySelector(arguments[0] + ' [name=path]').value = '/home/쓰는 중'", files);
    await until("다시 읽음", () => js("return !document.querySelector(arguments[0] + ' > .status').textContent.includes('불러오는')", files));
    assert.equal(await js("return document.querySelector(arguments[0] + ' [name=path]').value", files), "/home/쓰는 중");
    await clickRow("work-link", 2);
    await waitText(`${files} tbody`, "안쪽");
  });

  await test("파일 3·4: 새 폴더, 이름 변경, 삭제와 명령어 표시", async () => {
    await goTo(`${home}/work`);
    await click("새 폴더", files);
    await type("dialog [name=fileName]", "../탈출");
    await click("만들기", "dialog");
    await waitText("dialog .error", "/ 를 쓸 수 없고");
    await type("dialog [name=fileName]", "새 폴더");
    await click("만들기", "dialog");
    await waitText(`${files} .shown-command`, `mkdir '${home}/work/새 폴더'`);
    await clickRow("새 폴더");
    await click("이름 변경", files);
    await type("dialog [name=fileName]", "안쪽");
    await click("변경", "dialog");
    await waitText("dialog .error", "이미 있습니다");
    await type("dialog [name=fileName]", "지울 폴더");
    await click("변경", "dialog");
    await waitText(`${files} tbody`, "지울 폴더");
    // 폴더 안의 링크가 가리키는 바깥 파일은 지워지면 안 된다.
    asUser("cd ~/work/지울* && mkdir -p x/y && touch x/y/z && ln -s ~/work/안쪽 out && ln -s ~/work/안쪽/a.txt out.txt");
    await clickRow("지울 폴더");
    await js("document.querySelector(arguments[0]).focus()", list);
    await key(SHIFT, DELETE);
    await waitText("dialog", `rm -r '${home}/work/지울 폴더'`);
    await shot("6-delete");
    await click("영구 삭제", "dialog");
    await until("삭제됨", () => !existsSync(`${home}/work/지울 폴더`));
    assert.ok(existsSync(`${home}/work/안쪽/a.txt`), "링크 바깥 파일은 남아야 한다");
  });

  const big = join(pc.files, "큰 파일.bin");
  await test("파일 2: 끌어다 놓아 폴더째 올리고, 받은 내용이 같다", async () => {
    writeFileSync(big, randomBytes(30 << 20));
    const folder = join(pc.files, "올릴 폴더");
    mkdirSync(join(folder, "하위/빈 폴더"), { recursive: true });
    writeFileSync(join(folder, "하위/메모.txt"), "한글 메모");
    writeFileSync(join(folder, "empty"), "");
    pc.linkFolder(folder, join(folder, "loop"));
    const start = Date.now();
    await drop([big, folder]);
    await waitText("dialog .failures", "폴더 링크는 올리지 않습니다", 30000);
    console.log(`      30 MB 올리기 ${((Date.now() - start) / 1000).toFixed(1)}초`);
    await click("닫기", "dialog");
    await waitTransfer("완료");
    assert.equal(sha(`${home}/work/큰 파일.bin`), sha(big));
    assert.equal(readFileSync(`${home}/work/올릴 폴더/하위/메모.txt`, "utf8"), "한글 메모");
    assert.ok(statSync(`${home}/work/올릴 폴더/하위/빈 폴더`).isDirectory());
    assert.equal(statSync(`${home}/work/큰 파일.bin`).uid, uid);
    await clickRow("큰 파일.bin");
    await click("다운로드", files);
    await waitTransfer("완료 (다운로드 폴더)");
    assert.equal(sha(join(downloads, "큰 파일.bin")), sha(big));
    await clickRow("올릴 폴더");
    await click("다운로드", files);
    await waitTransfer("완료 (다운로드 폴더)");
    assert.equal(readFileSync(join(downloads, "올릴 폴더/하위/메모.txt"), "utf8"), "한글 메모");
  });

  await test("파일 3: 덮어쓰기는 확인받고, 원래 권한과 링크를 지킨다", async () => {
    asUser("cd ~/work && echo old > secret.txt && chmod 600 secret.txt && ln -s secret.txt linked.txt");
    const local = join(pc.files, "secret.txt");
    const linked = join(pc.files, "linked.txt");
    writeFileSync(local, "new");
    writeFileSync(linked, "via link");
    await drop([local]);
    await waitText("dialog", "덮어쓸까요");
    await click("취소", "dialog");
    await sleep(300);
    assert.equal(readFileSync(`${home}/work/secret.txt`, "utf8"), "old\n");
    await drop([local]);
    await click("덮어쓰기", "dialog");
    await waitTransfer("완료");
    assert.equal(readFileSync(`${home}/work/secret.txt`, "utf8"), "new");
    assert.equal(statSync(`${home}/work/secret.txt`).mode & 0o777, 0o600);
    await drop([linked]);
    await click("덮어쓰기", "dialog");
    await waitTransfer("완료");
    assert.ok(lstatSync(`${home}/work/linked.txt`).isSymbolicLink());
    assert.equal(readFileSync(`${home}/work/secret.txt`, "utf8"), "via link");
  });

  await test("파일 2: 전송을 취소하면 원래 파일이 남고 찌꺼기가 없다", async () => {
    const huge = join(pc.files, "secret.txt");
    run("truncate", ["-s", "3G", huge]);
    await drop([huge]);
    await click("덮어쓰기", "dialog");
    await waitText(jobs, "MB /");
    await shot("6-transfer");
    await click("취소", jobs);
    await waitTransfer("취소됨");
    rmSync(huge);
    assert.equal(readFileSync(`${home}/work/secret.txt`, "utf8"), "via link");
    assert.deepEqual(readdirSync(`${home}/work`).filter((n) => n.includes(".vt-")), []);
  });

  await test("파일 5: 권한 없음과 공간 부족을 알려준다", async () => {
    await type(`${files} [name=path]`, "/root");
    await s("POST", `/element/${await find(`${files} [name=path]`)}/value`, { text: "\uE007" });
    await waitText(`${files} > .status`, "권한이 없습니다");
    const small = join(tmp, "small");
    mkdirSync(small);
    run("mount", ["-t", "tmpfs", "-o", `size=1M,uid=${uid}`, "tmpfs", small]);
    try {
      await goTo(small);
      await drop([big]);
      await waitText("dialog", "디스크 공간이 부족합니다");
      await click("닫기", "dialog");
      await click("지우기", jobs);
      assert.deepEqual(readdirSync(small), []);
      await goTo("/etc");
      await drop([join(pc.files, "linked.txt")]);
      await waitText("dialog", "관리자 권한으로 올릴까요");
      await click("취소", "dialog");
      await waitText("dialog .failures", "권한이 없습니다");
      await click("닫기", "dialog");
      await click("지우기", jobs);
    } finally {
      run("umount", ["-l", small]);
    }
  });

  await test("보안: 서버가 준 위험한 파일 이름이 다운로드 폴더를 벗어나지 못한다", async () => {
    asUser("mkdir -p ~/work/evil && cd ~/work/evil && echo x > '..\\..\\evil.exe' && echo x > 'NUL.txt' && mkfifo pipe");
    await goTo(`${home}/work`);
    await clickRow("evil");
    await click("다운로드", files);
    await waitText("dialog .failures", "일반 파일이 아닙니다");
    await click("닫기", "dialog");
    await waitTransfer("완료");
    assert.deepEqual(readdirSync(join(downloads, "evil")).sort(), [".._.._evil.exe", "_NUL.txt"]);
    await closeTab(true);
  });

  await test("키: 새 키를 만들어 서버에 등록하고 그 키로 접속한다", async () => {
    asUser("mkdir -p ~/.ssh && printf 'ssh-ed25519 AAAAold no-newline' > ~/.ssh/authorized_keys");
    await click("SSH 키 관리");
    await click("새 키 만들기", "dialog");
    await type("dialog [name=keyName]", "만든 키");
    await click("만들기", "dialog");
    await waitText("dialog .keys", "만든 키");
    await shot("7-keys");
    await click("닫기", "dialog");
    await hostButton("Ed25519 키", "접속");
    for (let i = 0; i < 2; i++) {
      await click("서버에 SSH 키 등록");
      await waitText("dialog", "authorized_keys");
      if (!i) await shot("7-install-key");
      await click("등록", "dialog");
      await waitText("dialog", "키를 등록했습니다");
      await click("닫기", "dialog");
    }
    const lines = readFileSync(`${home}/.ssh/authorized_keys`, "utf8").split("\n");
    assert.equal(lines.length, 3, "기존 줄과 새 키가 한 줄씩, 두 번 눌러도 한 번만 등록된다");
    assert.equal(lines[0], "ssh-ed25519 AAAAold no-newline");
    assert.equal(statSync(`${home}/.ssh/authorized_keys`).uid, uid);
    await closeTab(true);
    await addHost({ name: "보관 키 서버", stored: "만든 키" });
    await hostButton("보관 키 서버", "접속");
    await waitScreen("$");
    await closeTab(true);
  });

  await test("키: 클립보드에서 가져오면 클립보드가 비고, 디스크에 평문이 없다", async () => {
    const pem = readFileSync(userKeys.rsa, "utf8");
    await click("SSH 키 관리");
    await click("클립보드에서 가져오기", "dialog");
    await type("dialog [name=keyName]", "옮긴 키");
    pc.setClip(readFileSync(`${userKeys.rsa}.pub`, "utf8"));
    await click("가져오고 클립보드 비우기", "dialog");
    await waitText("dialog .error", "공개 키가 복사되어 있습니다");
    pc.setClip(pem);
    await click("가져오고 클립보드 비우기", "dialog");
    await waitText("dialog .keys", "옮긴 키");
    assert.equal(pc.getClip().trim(), "");
    const secretLine = pem.split("\n")[5];
    const stored = run("find", [pc.data, "-type", "f"]).trim().split("\n");
    assert.ok(stored.some((f) => f.endsWith(".key")));
    for (const f of stored) {
      const bytes = readFileSync(f, "latin1");
      assert.ok(!bytes.includes("PRIVATE KEY") && !bytes.includes(secretLine), `평문 키가 있음: ${f}`);
    }
    // 쓰는 중인 키는 지워지지 않는다.
    await click("삭제", "dialog .keys li:first-child");
    await click("키 삭제", "dialog");
    await waitText("dialog .status", "이 키를 쓰는 서버가 있습니다");
    await click("닫기", "dialog");
    await addHost({ name: "옮긴 키 서버", stored: "옮긴 키" });
    await hostButton("옮긴 키 서버", "접속");
    await waitScreen("$");
    await closeTab(true);
  });

  await test("업데이트: 새 버전을 알려주고, 위조된 파일은 설치하지 않는다", async () => {
    const sign = (key, version) => {
      const file = join(tmp, `app-${key}-${version}`);
      writeFileSync(file, "fake installer");
      run("npx", ["tauri", "signer", "sign", "-f", `tests/e2e/keys/${key}`, "-p", "", "--app-version", version, file]);
      return readFileSync(`${file}.sig`, "utf8").trim();
    };
    const offer = (signature) => {
      release = {
        version: "9.9.9", notes: "시험용 변경 사항",
        platforms: { [pc.target]: { url: `http://127.0.0.1:${UPDATE_PORT}/app`, signature } },
      };
    };
    const current = `v${JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version}`;
    const shown = (css) => text(`#update ${css}`);
    // 새 버전이 없을 때: 지금 버전만 보인다.
    await waitText("#update .current", current);
    await click("업데이트 확인", "#update");
    await waitText("#update p", "최신 버전입니다");
    assert.deepEqual([await shown(".current"), await shown(".latest")], [current, ""]);
    await shot("8-version-latest");
    // 업데이트 서버에 연결할 수 없을 때도 지금 버전은 보인다.
    updates.closeAllConnections();
    await new Promise((done) => updates.close(done));
    await closeApp();
    await openApp();
    await waitText("#update .current", current);
    await click("업데이트 확인", "#update");
    await waitText("#update p", "연결하지 못했습니다", 20000);
    assert.equal(await shown(".current"), current);
    await shot("8-version-offline");
    await new Promise((done) => updates.listen(UPDATE_PORT, "127.0.0.1", done));
    const attempt = async (signature) => {
      offer(signature);
      await closeApp();
      await openApp();
      // 버튼을 누르기 전에 두 버전이 함께 보인다.
      await waitText("#update .latest", "새 버전 v9.9.9");
      assert.equal(await shown(".current"), current);
      await shot("8-version-new");
      await click("업데이트", "#update");
      await waitText("dialog .notes", "시험용 변경 사항");
      await click("업데이트하고 다시 시작", "dialog");
      await waitText("dialog", "설치된 버전은 그대로입니다");
      const message = (await text("dialog .error")).trim();
      await shot("8-update");
      await click("취소", "dialog");
      return message;
    };
    const forged = await attempt(sign("attacker", "9.9.9"));
    const downgrade = await attempt(sign("trusted", "0.0.1"));
    // 진짜 서명은 확인을 통과하고 그다음 단계에서 멈춘다(Linux 시험 빌드는 설치 대상이 아니다).
    const genuine = await attempt(sign("trusted", "9.9.9"));
    console.log(`      위조: ${forged}\n      옛 버전: ${downgrade}\n      진짜: ${genuine}`);
    assert.equal(new Set([forged, downgrade, genuine]).size, 3);
    release = null;
  });

  // ---------- 조각 3 ----------
  const pane = ".panel:not([hidden]) .screen-pane";
  const tabCount = () => js("return document.querySelectorAll('.tab').length");
  const tick = async () => {
    const read = () => readFileSync(`${home}/tick`, "utf8");
    const before = read();
    await sleep(500);
    return read() !== before;
  };
  const inScreen = (name, label) =>
    until(`${name} ${label}`, () => js("const b = [...document.querySelectorAll(arguments[0] + ' li')].find(l => l.querySelector('strong').textContent === arguments[1]); const x = b && [...b.querySelectorAll('button')].find(b => b.textContent === arguments[2]); x?.click(); return !!x", pane, name, label));

  await test("screen 1·2: 세션을 만들면 새 탭에서 열린다", async () => {
    await hostButton("Ed25519 키", "접속");
    await click("screen 세션");
    await waitText(`${pane} .status`, "세션이 없습니다");
    await click("새 세션", pane);
    for (const [bad, message] of [["a b", "빈칸은 쓸 수 없습니다"], ["가".repeat(21), "너무 깁니다"]]) {
      await type("dialog [name=screenName]", bad);
      await click("만들고 열기", "dialog");
      await waitText("dialog .error", message);
    }
    await type("dialog [name=screenName]", "작업-1");
    await click("만들고 열기", "dialog");
    await until("새 탭", async () => (await tabCount()) === 2);
    await waitText(".tab.active", "Ed25519 키 · 작업-1");
    await waitScreen("$");
    await keys("clear; echo 한글-$((6*7)); while true; do date +%N > ~/tick; sleep 0.1; done\n");
    await waitScreen("한글-42");
  });

  await test("screen 3: 탭을 닫거나 연결이 끊겨도 작업이 계속된다", async () => {
    await closeTab(false); // 확인 창 없이 닫힌다
    await until("탭 닫힘", async () => (await tabCount()) === 1);
    assert.ok(await tick(), "탭을 닫은 뒤에도 실행 중이어야 한다");
    await waitText(`${pane} li`, "뒤에서 실행 중");
    await shot("9-screens");
    run("pkill", ["-KILL", "-u", USER, "sshd"]);
    await waitText(".panel:not([hidden]) .banner", "연결이 끊어졌습니다");
    assert.ok(await tick(), "연결이 끊긴 뒤에도 실행 중이어야 한다");
    await click("다시 접속");
    await waitText(`${pane} li`, "작업-1");
    await inScreen("작업-1", "열기");
    await waitScreen("한글-42");
    await shot("9-screen-tab");
  });

  await test("screen 2: 열려 있는 세션을 또 열면 그 탭으로 가고, 원래 탭을 닫아도 살아 있다", async () => {
    await js("document.querySelector('.tab .tab-name').click()");
    await waitText(`${pane} li`, "열려 있음");
    await inScreen("작업-1", "열기");
    await waitText(".tab.active", "작업-1");
    assert.equal(await tabCount(), 2);
    await js("document.querySelector('.tab .tab-name').click()");
    await closeTab(true);
    await until("탭 하나", async () => (await tabCount()) === 1);
    await ctrl("c");
    await keys("clear; echo alive-$((40+2))\n");
    await waitScreen("alive-42");
  });

  await test("screen 4: 종료는 확인을 받고 명령어를 보여준다", async () => {
    await click("screen 세션");
    await inScreen("작업-1", "종료");
    await waitText("dialog .command", "작업-1' -X quit");
    await click("취소", "dialog");
    await inScreen("작업-1", "종료");
    await click("세션 종료", "dialog");
    await waitText(".panel:not([hidden]) .banner", "'작업-1'에서 나왔습니다");
    await until("세션 없음", () => !readdirSync(`/run/screen/S-${USER}`).length);
    await closeTab(false);
  });

  await test("screen 5: screen이 없는 서버에서는 설치 방법을 알려준다", async () => {
    const path = run("sh", ["-c", "readlink -f $(command -v screen)"]).trim();
    run("mv", [path, `${path}.vt-e2e`]);
    try {
      await hostButton("Ed25519 키", "접속");
      await click("screen 세션");
      await waitText(`${pane} li`, "sudo apt install screen");
      await click("터미널에 입력하기", pane);
      await waitScreen("$ sudo apt install screen");
      await shot("9-no-screen");
    } finally {
      run("mv", [`${path}.vt-e2e`, path]);
    }
    await click("새로 고침", pane);
    await waitText(`${pane} .status`, "세션이 없습니다");
    await closeTab(true);
  });

  // ---------- 조각 4 ----------
  const editor = ".panel:not([hidden]) .cm-content";
  const status = ".panel:not([hidden]) [role=status]";
  const write = async (value) => s("POST", `/element/${await until("편집기", () => find(editor))}/value`, { text: value });
  const top = async () => { await until("편집기", () => find(editor)); await js("document.querySelector(arguments[0]).focus()", editor); await key(CTRL, HOME); };
  const save = () => key(CTRL, "s");
  const toFiles = () => js("[...document.querySelectorAll('.tab:not(.document) .tab-name')].pop().click()");
  const etc = "/etc/vt-e2e";
  /** 앞 시험이 실패해 앱을 새로 띄웠으면 다시 접속한다. */
  const browse = async (path) => {
    if (await js("return !document.querySelector('.tab')")) {
      if (!(await text("#hosts")).includes("편집 서버")) await addHost({ name: "편집 서버", key: userKeys.plain });
      await hostButton("편집 서버", "접속");
      await until("접속", async () => {
        if ((await text("dialog")).includes("처음 접속하는 서버")) await click("지문 저장하고 접속", "dialog");
        return (await screen()).includes("$");
      });
    } else await toFiles();
    await goTo(path);
  };
  /** 창의 닫기 단추를 눌렀을 때 Tauri가 보내는 것과 같은 이벤트 */
  const closeWindow = () => js("window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'tauri://close-requested' })");
  const { openedFiles } = pc;

  // ---------- 조각 5 ----------
  const lab = `${home}/lab`;
  const message = `${files} > .status`;
  const inMenu = async (label) => {
    const item = await until(`메뉴의 '${label}'`, () =>
      js("return [...document.querySelectorAll('.menu button')].find(b => b.querySelector('span').textContent === arguments[0]) ?? null", label));
    await s("POST", `/element/${Object.values(item)[0]}/click`, {});
  };
  const rowNames = () => js("return [...document.querySelectorAll(arguments[0] + ' tbody tr')].map(r => r.dataset.name)", files);
  const selectedNames = () => js("return [...document.querySelectorAll(arguments[0] + ' tbody tr.selected')].map(r => r.dataset.name)", files);
  const press = async (...held) => { await js("document.querySelector(arguments[0]).focus()", list); await key(...held); };
  // WebKitWebDriver는 오른쪽 단추를 뗄 때 왼쪽 단추를 뗀 것으로 보내 클릭이 더 생긴다. 그래서 이벤트를 직접 보낸다.
  const rightClick = async (name) => {
    // 새로 고친 목록에 아직 나타나지 않은 파일이면 빈 곳의 메뉴가 열리므로 기다린다.
    if (name) await until(`'${name}' 파일`, async () => (await rowNames()).includes(name));
    await js(`
    const list = document.querySelector(arguments[0]);
    const row = [...list.querySelectorAll("tbody tr")].find(r => r.dataset.name === arguments[1]);
    const target = row?.querySelector("button") ?? list;
    const box = target.getBoundingClientRect();
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: box.x + 40, clientY: box.y + 10 }));
  `, list, name ?? null);
  };
  async function dragTo(name, target, held) {
    const row = (n) => js("return [...document.querySelectorAll(arguments[0] + ' tbody tr')].find(r => r.dataset.name === arguments[1]).querySelector('button')", files, n);
    const [from, to] = [await row(name), await row(target)];
    if (held) await s("POST", "/actions", { actions: [{ type: "key", id: "kb", actions: [{ type: "keyDown", value: held }] }] });
    await s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions: [
      { type: "pointerMove", origin: from, x: 0, y: 0 }, { type: "pointerDown", button: 0 },
      { type: "pointerMove", origin: from, x: 20, y: 3, duration: 50 }, { type: "pointerMove", origin: to, x: 0, y: 0, duration: 50 },
    ] }] });
    if (!held) await shot("11-drag");
    await s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions: [{ type: "pointerUp", button: 0 }] }] });
    if (held) await s("POST", "/actions", { actions: [{ type: "key", id: "kb", actions: [{ type: "keyUp", value: held }] }] });
  }

  await test("터미널: Ctrl+C·Ctrl+V와 오른쪽 클릭 메뉴로 복사하고 붙여넣는다", async () => {
    const { setClip, getClip } = pc;
    const rowOf = (part) => js("return [...document.querySelectorAll('.panel:not([hidden]) .xterm-rows > div')].findLast(r => r.textContent.replaceAll('\u00a0', ' ').includes(arguments[0]))", part);
    /** 마우스로 그 줄을 끝까지 끌어서 고른다. */
    const selectRow = async (part) => {
      const { x, y, width } = await js("const r = arguments[0].getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + r.height / 2), width: Math.round(r.width) }", await rowOf(part));
      await s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions: [
        { type: "pointerMove", x: x + 1, y }, { type: "pointerDown", button: 0 },
        { type: "pointerMove", x: x + width - 20, y, duration: 100 }, { type: "pointerUp", button: 0 },
      ] }] });
    };
    const menuAt = (row) => js(`const r = arguments[0].getBoundingClientRect();
      arguments[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: r.x + 60, clientY: r.y + 8 }))`, row);
    const menuState = () => js("return Object.fromEntries([...document.querySelectorAll('.menu button')].map(b => [b.querySelector('span').textContent, !b.disabled]))");

    await browse(home);
    await ctrl("c");
    await keys("clear; echo copy-$((40+2))\n");
    await waitScreen("copy-42");

    await selectRow("copy-42");
    await ctrl("c");
    await until("Ctrl+C로 복사", () => getClip().trim() === "copy-42");
    assert.ok(!(await screen()).includes("^C"), "고른 글자가 있으면 중단 신호를 보내지 않는다");

    // 고른 글자가 없으면 지금까지처럼 중단한다. 복사한 글은 그대로다.
    await keys("sleep 300\n");
    await until("sleep 실행", () => run("pgrep", ["-u", USER, "-x", "sleep"]).trim());
    await ctrl("c");
    await waitScreen("^C");
    await until("sleep 중단", () => { try { run("pgrep", ["-u", USER, "-x", "sleep"]); return false; } catch { return true; } });
    assert.equal(getClip().trim(), "copy-42");

    setClip("echo 붙여-$((50+1))");
    await ctrl("v");
    await waitScreen("$ echo 붙여-$((50+1))");
    await keys("\n");
    await waitScreen("붙여-51");
    assert.equal((await screen()).split("$((50+1))").length, 2, "한 번만 붙여넣어야 한다");

    await selectRow("붙여-51");
    await menuAt(await rowOf("붙여-51"));
    assert.deepEqual(await menuState(), { 복사: true, 붙여넣기: true, "모두 선택": true });
    await shot("15-menu");
    await inMenu("복사");
    await until("메뉴로 복사", () => getClip().trim() === "붙여-51");

    setClip("echo menu-$((60+1))\u001b[201~");
    await menuAt(await rowOf("붙여-51"));
    assert.equal((await menuState()).복사, false, "복사하면 선택이 풀린다");
    await inMenu("붙여넣기");
    await waitScreen("$ echo menu-$((60+1))[201~");
    // 메뉴를 닫은 뒤에도 바로 입력할 수 있다.
    assert.ok(await js("return document.activeElement.classList.contains('xterm-helper-textarea')"));
    await ctrl("c");

    // 어느 방법으로 붙여넣어도 여러 줄은 확인받는다.
    setClip("touch ~/clip-1\ntouch ~/clip-2\n");
    for (const paste of [() => ctrl("v"), async () => { await menuAt(await rowOf("붙여-51")); await inMenu("붙여넣기"); }]) {
      await paste();
      await waitText("dialog", "2줄을 붙여넣을까요");
      await click("취소", "dialog");
    }
    await sleep(300);
    assert.ok(!readdirSync(home).some((n) => n.startsWith("clip-")));
    await keys("clear\n");
  });

  if (pc.windows) {
    /** 화면 요소의 가운데. 앱 창 안의 좌표다. */
    const middle = (el) => js("const r = arguments[0].getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2].map(v => Math.round(v * devicePixelRatio)).join(' ')", el);
    const lastRow = (part) => until(`'${part}' 줄`, () => js("return [...document.querySelectorAll('.panel:not([hidden]) .xterm-rows > div')].findLast(r => r.textContent.replaceAll('\u00a0', ' ').includes(arguments[0])) ?? null", part));
    const menuItem = (label) => until(`메뉴의 '${label}'`, () => js("return [...document.querySelectorAll('.menu button')].find(b => b.querySelector('span').textContent === arguments[0]) ?? null", label));

    await test("Windows 입력: 실제 키보드와 마우스로 터미널에서 복사하고 붙여넣는다", async () => {
      await browse(home);
      pc.input("place 760 40 1100 720");
      await ctrl("c");
      await keys("clear; echo real-$((40+2))\n");
      await waitScreen("real-42");
      const box = await js("const r = arguments[0].getBoundingClientRect(); return [r.x + 1, r.y + r.height / 2, r.right - 20].map(v => Math.round(v * devicePixelRatio))", await lastRow("real-42"));
      pc.setClip("앞의 내용");
      pc.input(`app; move ${box[0]} ${box[1]}; down; move ${box[2]} ${box[1]}; up; keys ctrl+c`);
      await until("Ctrl+C로 복사", () => pc.getClip().trim() === "real-42");

      pc.setClip("echo 진짜-$((50+1))");
      pc.input("keys ctrl+v");
      await waitScreen("$ echo 진짜-$((50+1))");
      pc.input("keys enter");
      await waitScreen("진짜-51");
      assert.equal((await screen()).split("$((50+1))").length, 2, "한 번만 붙여넣어야 한다");

      const row = await js("const r = arguments[0].getBoundingClientRect(); return [r.x + 1, r.y + r.height / 2, r.right - 20].map(v => Math.round(v * devicePixelRatio))", await lastRow("진짜-51"));
      pc.input(`app; move ${row[0]} ${row[1]}; down; move ${row[2]} ${row[1]}; up; move ${row[0] + 20} ${row[1]}; rightclick`);
      const copy = await middle(await menuItem("복사"));
      await shot("17-real-menu");
      pc.input(`app; move ${copy}; click`);
      await until("메뉴로 복사", () => pc.getClip().trim() === "진짜-51");
      pc.setClip("echo menu-$((60+1))");
      pc.input(`app; move ${row[0] + 20} ${row[1]}; rightclick`);
      const paste = await middle(await menuItem("붙여넣기"));
      pc.input(`app; move ${paste}; click`);
      await waitScreen("$ echo menu-$((60+1))");
      pc.input("keys enter");
      await waitScreen("menu-61");

      await keys("sleep 300\n");
      await until("sleep 실행", () => run("pgrep", ["-u", USER, "-x", "sleep"]).trim());
      pc.input("keys ctrl+c");
      await until("sleep 중단", () => { try { run("pgrep", ["-u", USER, "-x", "sleep"]); return false; } catch { return true; } });
    });

    await test("Windows 입력: 탐색기에서 파일과 폴더를 끌어다 놓아 올린다", async () => {
      const from = join(pc.files, "끌기");
      mkdirSync(join(from, "폴더/안"), { recursive: true });
      writeFileSync(join(from, "한글 이름.txt"), "끌어서 올림");
      writeFileSync(join(from, "폴더/안/속.txt"), "속");
      asUser("rm -rf ~/dropped && mkdir ~/dropped");
      await browse(`${home}/dropped`);
      pc.input("place 760 40 1100 720");
      const to = await middle(await js("return document.querySelector(arguments[0])", list));
      for (const [name, made] of [["한글 이름.txt", "한글 이름.txt"], ["폴더", "폴더/안/속.txt"]]) {
        const [x, y] = pc.explore(from, name);
        pc.input(`screen; move ${x} ${y}; down; move ${x + 15} ${y + 5}; app; move ${to}; wait 500; move ${to}; up`);
        await until(`${name} 올라감`, () => existsSync(`${home}/dropped/${made}`), 15000);
        await clearJobs();
        pc.closeExplorer(); // 다음에 여는 창이 앱을 가리지 않게 한다.
      }
      assert.equal(readFileSync(`${home}/dropped/한글 이름.txt`, "utf8"), "끌어서 올림");
      await shot("17-real-drop");
      await goTo(home);
    });

    await test("Windows 입력: 한글 입력기로 조합한 글자가 빠지거나 두 번 들어가지 않는다", async () => {
      asUser("rm -rf ~/ime && mkdir ~/ime");
      await browse(`${home}/ime`);
      pc.input("place 760 40 1100 720");
      await ctrl("c");
      await keys("clear; echo ");
      const terminal = await middle(await js("return document.querySelector('.panel:not([hidden]) .xterm-screen')"));
      // 마지막 글자 '요'는 조합이 끝나지 않은 채로 Enter를 누른다.
      pc.input(`app; move ${terminal}; click; keys hangul d k s s u d g k t p d y; wait 300`);
      await shot("17-real-ime");
      pc.input("keys enter");
      await waitScreen("안녕하세요");
      await keys("echo end-$((1+1))\n");
      await waitScreen("end-2");
      const lines = (await screen()).replaceAll("\u00a0", " ").split("\n").map((line) => line.trim());
      assert.ok(lines.includes("안녕하세요"), lines.join("\n"));

      // 창의 입력 칸에서도 조합 중에 Enter를 누른다.
      await click("새 폴더", files);
      await until("이름 칸", () => js("return document.activeElement?.matches('dialog input')"));
      pc.input("keys g k s r m f enter");
      await until("한글 폴더", () => readdirSync(`${home}/ime`).includes("한글")).catch(async (e) => {
        // 조합을 끝내는 Enter와 확인 Enter가 나뉘는 것은 정상이다.
        if (!(await js("return !!document.querySelector('dialog')"))) throw e;
        assert.equal(await js("return document.querySelector('dialog input').value"), "한글");
        pc.input("keys enter");
        await until("한글 폴더", () => readdirSync(`${home}/ime`).includes("한글"));
      });
      assert.deepEqual(readdirSync(`${home}/ime`), ["한글"]);
      pc.input("keys hangul");
      await waitDialogGone();
      await goTo(home);
    });
  }

  await test("탐색 1: 복사·잘라내기·붙여넣기와 같은 이름 처리", async () => {
    asUser("mkdir -p ~/lab/dst/폴더 ~/lab/폴더/안 && cd ~/lab && echo a > a.txt && echo b > '비 고.txt' && echo in > 폴더/안/in.txt && echo keep > dst/폴더/keep && echo old > dst/a.txt && ln -s /etc/hostname link && chmod 750 a.txt");
    await browse(lab);
    await clickRow("a.txt");
    await press(CTRL, "c");
    await press(CTRL, "v");
    await waitText(`${files} tbody`, "a - 복사본.txt");
    assert.equal(statSync(`${lab}/a - 복사본.txt`).mode & 0o777, 0o750);
    await press(CTRL, "a");
    await rightClick("폴더");
    await shot("11-menu");
    assert.equal((await selectedNames()).length, 6, "오른쪽 클릭이 여러 개 선택을 풀면 안 된다");
    await inMenu("복사");
    await goTo(`${lab}/dst`);
    // 폴더를 자기 안으로 복사하는 것만 실패하고 나머지는 된다.
    await rightClick();
    await inMenu("붙여넣기");
    await waitText("dialog", "같은 이름이 이미 있습니다");
    await shot("11-conflict");
    await click("계속", "dialog");
    await waitText("dialog .failures", "그 폴더 안으로");
    await click("닫기", "dialog");
    await until("복사됨", async () => (await rowNames()).includes("a (2).txt"));
    assert.equal(readFileSync(`${lab}/dst/a.txt`, "utf8"), "old\n");
    assert.equal(readFileSync(`${lab}/dst/a (2).txt`, "utf8"), "a\n");
    assert.equal(readFileSync(`${lab}/dst/폴더 (2)/안/in.txt`, "utf8"), "in\n");
    assert.ok(lstatSync(`${lab}/dst/link`).isSymbolicLink());
    // 덮어쓰며 옮기기: 파일은 바뀌고 폴더는 합쳐진다.
    await goTo(lab);
    await clickRow("폴더");
    await press(SHIFT, DOWN);
    assert.deepEqual(await selectedNames(), ["폴더", "dst"]);
    await clickRow("폴더");
    await press(CTRL, "x");
    await until("흐리게", () => js("return !!document.querySelector(arguments[0] + ' tr.cut')", files));
    await goTo(`${lab}/dst`);
    await press(CTRL, "v");
    await waitText("dialog", "같은 이름이 이미 있습니다");
    await s("POST", `/element/${await find("dialog [value=overwrite]")}/click`, {});
    await click("계속", "dialog");
    await waitText(message, "1개를 옮겼습니다");
    assert.ok(!existsSync(`${lab}/폴더`));
    assert.deepEqual(readdirSync(`${lab}/dst/폴더`).sort(), ["keep", "안"]);
    await waitText(`${files} .shown-command`, `mv ${"'"}${lab}/폴더${"'"} ${lab}/dst`);
  });

  await test("탐색 1: 끌어서 폴더로 옮기고, Ctrl을 누르면 복사한다", async () => {
    asUser("rm -rf ~/lab2; mkdir -p ~/lab2/box && cd ~/lab2 && touch one two");
    await browse(`${home}/lab2`);
    await dragTo("one", "box");
    await until("이동", () => existsSync(`${home}/lab2/box/one`) && !existsSync(`${home}/lab2/one`));
    await until("목록", async () => !(await rowNames()).includes("one"));
    await dragTo("two", "box", CTRL);
    await until("복사", () => existsSync(`${home}/lab2/box/two`));
    // 같은 폴더를 가리키는 링크에 덮어쓰며 옮겨도 원본이 지워지지 않는다.
    asUser("echo data > ~/lab2/two && ln -s . ~/lab2/self");
    await press(F5);
    await waitText(`${files} tbody`, "self");
    await dragTo("two", "self");
    await waitText("dialog", "같은 이름이 이미 있습니다");
    await s("POST", `/element/${await find("dialog [value=overwrite]")}/click`, {});
    await click("계속", "dialog");
    await waitText("dialog .failures", "원본과 대상이 같은 파일");
    await click("닫기", "dialog");
    assert.equal(readFileSync(`${home}/lab2/two`, "utf8"), "data\n");
    await sleep(300);
    assert.ok(existsSync(`${home}/lab2/two`));
    // 옮기는 동작이 폴더를 열거나 파일을 여는 클릭으로 이어지지 않는다.
    assert.equal(await js("return document.querySelector(arguments[0] + ' [name=path]').value", files), `${home}/lab2`);
  });

  await test("탐색 1: 다른 디스크로도 옮겨지고, 취소하면 반쪽 파일이 남지 않는다", async () => {
    const disk = join(tmp, "disk");
    mkdirSync(disk);
    run("mount", ["-t", "tmpfs", "-o", `size=4M,uid=${uid}`, "tmpfs", disk]);
    try {
      asUser("rm -rf ~/lab3; mkdir -p ~/lab3/d && cd ~/lab3 && echo x > d/x && ln -s x d/l && echo slow > slow.txt && head -c 6000000 /dev/urandom > big.bin");
      const move = async (name) => {
        await browse(`${home}/lab3`);
        await clickRow(name);
        await press(CTRL, "x");
        await goTo(disk);
        await press(CTRL, "v");
      };
      await move("d");
      await waitText(message, "1개를 옮겼습니다");
      assert.ok(!existsSync(`${home}/lab3/d`) && lstatSync(`${disk}/d/l`).isSymbolicLink());
      await move("big.bin");
      await waitText("dialog .failures", "디스크가 가득 찼습니다");
      await click("닫기", "dialog");
      assert.deepEqual(readdirSync(disk), ["d"]);
      assert.equal(statSync(`${home}/lab3/big.bin`).size, 6000000);
      // 취소할 틈이 있도록 느린 cp를 흉내 낸다.
      writeFileSync("/usr/local/bin/cp", '#!/bin/sh\nfor last; do :; done\necho half > "$last"\nsleep 20\n', { mode: 0o755 });
      await move("slow.txt");
      await waitText(jobs, "slow.txt 옮기기 중");
      assert.ok(readdirSync(disk).some((n) => n.startsWith(".vt-")));
      await click("취소", jobs);
      await waitText(message, "취소했습니다");
      assert.deepEqual(readdirSync(disk), ["d"]);
      assert.equal(readFileSync(`${home}/lab3/slow.txt`, "utf8"), "slow\n");
      assert.throws(() => run("pgrep", ["-u", USER, "-r", "R,S,D", "-x", "sleep"]), "서버의 복사 명령도 멈춰야 한다");
      await js("for (const b of document.querySelectorAll('.transfer button')) b.click()");
      // 다른 디스크의 파일은 휴지통으로 옮길 수 없다고 알려준다.
      await clickRow("d");
      await press(DELETE);
      await waitText("dialog .failures", "휴지통으로 옮길 수 없는 위치");
      await click("닫기", "dialog");
      assert.ok(existsSync(`${disk}/d/x`));
      await goTo(home);
    } finally {
      rmSync("/usr/local/bin/cp", { force: true });
      run("umount", ["-l", disk]);
    }
  });

  await test("탐색 2: 휴지통으로 보내고, 복원하고, 비운다", async () => {
    asUser("rm -rf ~/bin ~/.local/share/Trash; mkdir -p ~/bin/sub/속 && cd ~/bin && echo 1 > '한 글.txt' && echo 2 > b && echo 3 > sub/속/c");
    await browse(`${home}/bin`);
    await press(CTRL, "a");
    await press(DELETE);
    await waitText(message, "3개를 휴지통으로 옮겼습니다");
    assert.deepEqual(readdirSync(`${home}/bin`), []);
    asUser("echo again > ~/bin/b");
    await press(F5);
    await clickRow("b");
    await press(DELETE);
    await waitText(message, "1개를 휴지통으로 옮겼습니다");
    assert.match(readFileSync(`${home}/.local/share/Trash/info/한 글.txt.trashinfo`, "utf8"), /^\[Trash Info\]\nPath=\/home\/vt-e2e\/bin\/%ED%95%9C%20%EA%B8%80\.txt\nDeletionDate=\d{4}-\d\d-\d\dT/);
    assert.equal(statSync(`${home}/.local/share/Trash`).mode & 0o777, 0o700);
    rmSync(`${home}/bin`, { recursive: true }); // 원래 폴더가 없어졌어도 복원된다
    await click("휴지통", files);
    await waitText("dialog .status", "4개");
    await shot("11-trash");
    const pick = (id) => js("const b = document.querySelector(`dialog tbody [value=\"${arguments[0]}\"]`); b.click()", id);
    for (const id of ["한 글.txt", "sub", "b"]) await pick(id);
    await click("복원", "dialog");
    await waitText("dialog .status", "3개 복원함");
    assert.equal(readFileSync(`${home}/bin/sub/속/c`, "utf8"), "3\n");
    assert.equal(readFileSync(`${home}/bin/b`, "utf8"), "2\n");
    await pick("b.2");
    await click("복원", "dialog");
    await waitText("dialog .failures", "원래 위치에 같은 이름이 있습니다");
    await click("닫기", "dialog");
    await click("휴지통 비우기", "dialog");
    await click("영구 삭제", "dialog:last-of-type");
    await waitText("dialog .status", "1개 영구 삭제함");
    assert.deepEqual(readdirSync(`${home}/.local/share/Trash/files`), []);
    assert.deepEqual(readdirSync(`${home}/.local/share/Trash/info`), []);
    await click("닫기", "dialog");
    assert.equal(readFileSync(`${home}/bin/b`, "utf8"), "2\n");
  });

  await test("탐색 3: 뒤로·앞으로와 단축키", async () => {
    asUser("rm -rf ~/nav; mkdir -p ~/nav/a/b && touch ~/nav/f1 ~/nav/f2");
    const at = (path) => until(path, () => js("return document.querySelector(arguments[0] + ' [name=path]').value === arguments[1]", files, path));
    await browse(`${home}/nav`);
    await press(DOWN);
    await press(ENTER);
    await at(`${home}/nav/a`);
    await clickRow("b", 2);
    await at(`${home}/nav/a/b`);
    await press(ALT, LEFT);
    await at(`${home}/nav/a`);
    await click("뒤로");
    await at(`${home}/nav`);
    await press(ALT, RIGHT);
    await at(`${home}/nav/a`);
    await press("\uE003");
    await at(`${home}/nav`);
    assert.ok(await js("return document.querySelector(arguments[0] + ' [aria-label=앞으로]').disabled", files), "새 길로 가면 앞으로는 비워진다");
    await clickRow("f1");
    await press(F2);
    await type("dialog [name=fileName]", "g1");
    await click("변경", "dialog");
    await until("이름 변경", () => existsSync(`${home}/nav/g1`));
    await js("window.__alive = true");
    asUser("touch ~/nav/new");
    await press(F5);
    await waitText(`${files} tbody`, "new");
    // 목록 밖에서 눌러도 앱이 통째로 새로 고쳐지지 않는다.
    await js("document.querySelector('#add-host').focus()");
    await key(F5);
    await key(CTRL, "r");
    await sleep(500);
    assert.ok(await js("return window.__alive === true"));
  });

  await test("탐색 4: 현재 폴더 아래에서 이름으로 찾는다", async () => {
    asUser("rm -rf ~/find; mkdir -p ~/find/깊은/곳 ~/find/.숨은 && cd ~/find && touch 깊은/곳/보고서-1.txt 깊은/REPORT.md 'a*b' axb .숨은/보고서-2.txt && mkdir 보고서");
    await browse(`${home}/find`);
    const search = async (query) => {
      await type(`${files} [name=search]`, query);
      await click("검색", files);
      await waitText(message, `'${query}' 검색`);
      return (await rowNames()).sort();
    };
    assert.deepEqual(await search("report"), ["깊은/REPORT.md"]);
    assert.deepEqual(await search("a*b"), ["a*b"], "별표는 글자 그대로 찾는다");
    assert.deepEqual(await search("보고서"), ["깊은/곳/보고서-1.txt", "보고서"].sort());
    await waitText(message, "숨김 1개");
    await shot("11-search");
    await rightClick("깊은/곳/보고서-1.txt");
    await inMenu("파일 위치로 이동");
    await until("위치", async () => (await selectedNames())[0] === "보고서-1.txt");
    assert.equal(await js("return document.querySelector(arguments[0] + ' [name=path]').value", files), `${home}/find/깊은/곳`);
  });

  await test("탐색 5: 속성에서 정보를 보고 권한을 바꾼다", async () => {
    asUser("rm -rf ~/prop; mkdir -p ~/prop/d && cd ~/prop && head -c 2048 /dev/zero > d/x && echo '#!/bin/sh' > run.sh && chmod 2644 run.sh && ln -s run.sh ln");
    await browse(`${home}/prop`);
    await rightClick("run.sh");
    await inMenu("속성");
    await waitText("dialog", USER);
    await click("권한 적용", "dialog"); // 바꾸지 않으면 그대로다
    assert.equal(statSync(`${home}/prop/run.sh`).mode & 0o7777, 0o2644);
    await clickRow("run.sh");
    await press(ALT, ENTER);
    await s("POST", `/element/${await until("소유자 실행", () => find("dialog [aria-label='소유자 실행']"))}/click`, {});
    await waitText("dialog .command", `chmod 2744 ${home}/prop/run.sh`);
    await shot("11-properties");
    await click("권한 적용", "dialog");
    await waitText(message, "권한을 바꿨습니다");
    assert.equal(statSync(`${home}/prop/run.sh`).mode & 0o7777, 0o2744);
    for (const [name, part] of [["ln", "링크의 권한은 바꿀 수 없습니다"], ["d", "안의 내용 포함"]]) {
      await clickRow(name);
      await press(ALT, ENTER);
      await waitText("dialog", part);
      await click(name === "ln" ? "닫기" : "취소", "dialog");
    }
    await goTo("/etc");
    await clickRow("hostname");
    await press(ALT, ENTER);
    await waitText("dialog", "내 파일이 아니라서");
    await click("닫기", "dialog");
    await goTo(home);
  });

  // ---------- 조각 6 ----------
  const bar = ".panel:not([hidden]) .explorer-bar";
  const tree = ".panel:not([hidden]) .tree";
  const preview = ".panel:not([hidden]) .preview";
  const pathNow = () => js("return document.querySelector(arguments[0] + ' [name=path]').value", files);
  const pathIs = (path) => until(path, async () => (await pathNow()) === path);
  const pressed = (label) => js("return [...document.querySelectorAll(arguments[0] + ' button')].find(b => b.textContent === arguments[1]).ariaPressed === 'true'", bar, label);
  const turn = async (label, on) => { if ((await pressed(label)) !== on) await click(label, bar); assert.equal(await pressed(label), on, label); };
  const twist = (label) => until(`${label} 펼치기`, () => js("const b = [...document.querySelectorAll(arguments[0] + ' .twist')].find(b => b.ariaLabel === arguments[1] + ' 펼치기' && b.offsetParent); b?.click(); return !!b", tree, label));
  const treeHas = (path) => js("return [...document.querySelectorAll(arguments[0] + ' [data-drop]')].some(b => b.dataset.drop === arguments[1] && b.offsetParent)", tree, path);
  const inTree = (path) => js("[...document.querySelectorAll(arguments[0] + ' [data-drop]')].find(b => b.dataset.drop === arguments[1]).click()", tree, path);
  const menuOn = (css, part) => js("const b = [...document.querySelectorAll(arguments[0])].find(b => b.dataset.drop === arguments[1]); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.x + 20, clientY: r.y + 5 }))", css, part);
  const folderTabs = () => js("return [...document.querySelectorAll(arguments[0] + ' .folder-tab .tab-name')].map(b => b.textContent)", bar);

  await test("화면 1: 넓게 보기와 폴더 트리로 이동한다", async () => {
    asUser("rm -rf ~/view; mkdir -p ~/view/가/나/다 ~/view/.숨은 && echo x > ~/view/f.txt");
    await browse(`${home}/view`);
    assert.ok(!(await pressed("트리")), "좁으면 옆 칸을 접는다");
    await click("트리", bar);
    await until("터미널이 접힘", () => js("return !document.querySelector('.panel:not([hidden]) .screen').offsetParent"));
    assert.ok(await pressed("넓게"));
    await twist("view");
    await until("하위 폴더", () => treeHas(`${home}/view/가`));
    assert.ok(!(await treeHas(`${home}/view/.숨은`)));
    await twist("가");
    await until("더 아래", () => treeHas(`${home}/view/가/나`));
    await inTree(`${home}/view/가/나`);
    await pathIs(`${home}/view/가/나`);
    assert.equal(await js("return document.querySelector(arguments[0] + ' .current').dataset.drop", tree), `${home}/view/가/나`);
    // 파일 화면에서 만든 폴더가 트리에도 나온다.
    await inTree(`${home}/view/가`);
    await pathIs(`${home}/view/가`);
    await click("새 폴더", files);
    await type("dialog [name=fileName]", "라");
    await click("만들기", "dialog");
    await until("트리에 새 폴더", () => treeHas(`${home}/view/가/라`));
    // 넓게 본 뒤 돌아와도 터미널이 살아 있고 크기가 맞는다.
    await click("넓게", bar);
    await until("터미널", () => js("return !!document.querySelector('.panel:not([hidden]) .screen').offsetParent"));
    await js("document.querySelector('.panel:not([hidden]) .xterm-helper-textarea').focus()");
    await keys("clear; echo 살아$((1+1))있다\uE007");
    await waitScreen("살아2있다");
  });

  await test("화면 2: 즐겨찾기는 서버에 딸려 있고 앱을 다시 켜도 남는다", async () => {
    await browse(`${home}/view/가`);
    await turn("넓게", true);
    await click("즐겨찾기", files);
    await waitText(`${tree} ul`, "가");
    await goTo(`${home}/view`);
    await rightClick("가"); // 이미 넣은 폴더는 빼는 메뉴가 나온다
    await until("메뉴", () => js("return !!document.querySelector('.menu')?.textContent.includes('즐겨찾기에서 빼기')"));
    await key("\uE00C");
    await closeApp();
    await openApp();
    await browse(home);
    await turn("넓게", true);
    const favorite = `${tree} > ul:first-of-type [data-drop]`;
    await until("즐겨찾기", () => js("return document.querySelector(arguments[0])?.dataset.drop === arguments[1]", favorite, `${home}/view/가`));
    await shot("12-wide");
    await js("document.querySelector(arguments[0]).click()", favorite);
    await pathIs(`${home}/view/가`);
    await menuOn(favorite, `${home}/view/가`);
    await inMenu("즐겨찾기에서 빼기");
    await until("빠짐", () => js("return !document.querySelector(arguments[0])", favorite));
    await until("빈 별", () => js("return document.querySelector(arguments[0] + ' [aria-label=즐겨찾기]').textContent === '☆'", files));
  });

  await test("화면 3: 폴더 탭을 여러 개 열고, 탭 사이에 옮긴다", async () => {
    asUser("rm -rf ~/tabs; mkdir -p ~/tabs/a ~/tabs/b && echo 1 > ~/tabs/a/one && echo 2 > ~/tabs/a/two");
    await browse(`${home}/tabs`);
    await rightClick("a");
    await inMenu("새 탭에서 열기");
    await pathIs(`${home}/tabs/a`);
    assert.deepEqual(await folderTabs(), ["tabs", "a"]);
    await clickRow("one");
    await press(CTRL, "x");
    await click("tabs", bar);
    await clickRow("b", 2);
    await pathIs(`${home}/tabs/b`);
    await press(CTRL, "v");
    await waitText(message, "1개를 옮겼습니다");
    assert.ok(existsSync(`${home}/tabs/b/one`));
    // 다른 탭의 목록도 따라 바뀐다.
    await click("a", bar);
    await until("a의 목록", async () => (await rowNames()).join() === "two");
    // 폴더 탭 위로 끌어다 놓아도 옮겨진다.
    const [from, to] = [
      await js("return document.querySelector(arguments[0] + ' tbody button')", files),
      await js("return document.querySelector(arguments[0] + ' .folder-tab .tab-name')", bar)];
    const mouse = (actions) => s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions }] });
    await mouse([{ type: "pointerMove", origin: from, x: 0, y: 0 }, { type: "pointerDown", button: 0 },
      { type: "pointerMove", origin: from, x: 20, y: 3, duration: 50 }, { type: "pointerMove", origin: to, x: 0, y: 0, duration: 50 }]);
    await mouse([{ type: "pointerUp", button: 0 }]);
    await until("탭으로 이동", () => existsSync(`${home}/tabs/b/two`));
    await press(CTRL, "t");
    await until("탭 셋", async () => (await folderTabs()).length === 3);
    await press(CTRL, "w");
    await press(CTRL, "w");
    await until("탭 하나", async () => (await folderTabs()).length === 1);
    await press(CTRL, "w");
    assert.equal((await folderTabs()).length, 1, "마지막 탭은 닫히지 않는다");
  });

  await test("화면 4: 사진과 글자는 미리 보고, 큰 사진은 묻고 받는다", async () => {
    asUser("rm -rf ~/pre; mkdir -p ~/pre && cd ~/pre && printf '첫 줄\\n<b>굵게</b>\\n' > a.txt && yes 가나다 | head -c 2000000 > big.log && head -c 5000 /dev/urandom > z.bin && mkfifo pipe");
    const png = readFileSync("src-tauri/icons/128x128.png");
    writeFileSync(`${home}/pre/p.jpg`, png); // 확장자가 아니라 내용으로 안다
    writeFileSync(`${home}/pre/huge.png`, Buffer.concat([png, Buffer.alloc(6 << 20)]));
    writeFileSync(`${home}/pre/x.svg`, "<svg xmlns='http://www.w3.org/2000/svg' onload='window.__svg=1'/>");
    await browse(`${home}/pre`);
    await turn("넓게", true);
    await turn("미리보기", true);
    const shows = async (name, part) => { await clickRow(name); await waitText(preview, part); };
    await shows("a.txt", "<b>굵게</b>");
    await shows("big.log", "앞부분만");
    assert.ok((await text(`${preview} pre`)).length < 300000);
    await shows("z.bin", "미리 볼 수 없는 형식");
    await shows("x.svg", "<svg");
    assert.ok(!(await js("return window.__svg")));
    const loaded = () => js("const i = document.querySelector(arguments[0] + ' img'); return !!i && i.complete && i.naturalWidth === 128", preview);
    await clickRow("p.jpg");
    await until("사진", loaded);
    await shot("12-preview");
    await shows("huge.png", "자동으로 받지 않았습니다");
    await click("받아서 보기", preview);
    await until("큰 사진", loaded);
    // 파이프를 골라도 서버의 파일 기능이 멈추지 않는다.
    await shows("pipe", "특수 파일");
    await shows("a.txt", "첫 줄");
  });

  await test("화면 5: 아이콘으로 보고 방향키로 움직인다", async () => {
    asUser("rm -rf ~/ico; mkdir -p ~/ico/폴더 && cd ~/ico && touch $(seq -f 'f%02g' 1 20) '아주 긴 이름을 가진 보고서 최종 진짜최종.txt'");
    await browse(`${home}/ico`);
    await turn("넓게", true);
    await turn("아이콘", true);
    await press("\uE011");
    assert.deepEqual(await selectedNames(), ["폴더"]);
    await press(RIGHT);
    const [second] = await selectedNames();
    const names = await rowNames();
    assert.equal(names.indexOf(second), 1);
    await press(DOWN);
    const [below] = await selectedNames();
    const top = (name) => js("return [...document.querySelectorAll(arguments[0] + ' tbody tr')].find(r => r.dataset.name === arguments[1]).offsetTop", files, name);
    assert.ok(names.indexOf(below) > 2 && (await top(below)) > (await top(second)), "아래 줄로 간다");
    await shot("12-icons");
    await clickRow("폴더", 2);
    await pathIs(`${home}/ico/폴더`);
    await turn("아이콘", false);
  });

  await test("화면 6: zip과 tar.gz로 압축하고, 기존 파일을 덮어쓰지 않고 푼다", async () => {
    asUser("rm -rf ~/arc; mkdir -p ~/arc/자료/속 && cd ~/arc && echo 1 > '자료/속/가 나.txt' && echo 2 > ./-n && echo 3 > 'a[1]*' && chmod 750 -- ./-n && ln -s 속 자료/링크");
    await browse(`${home}/arc`);
    const pack = async (name, format) => {
      await press(CTRL, "a");
      await rightClick("자료");
      await inMenu("압축하기");
      await type("dialog [name=fileName]", name);
      await s("POST", `/element/${await find(`dialog [value=${format}]`)}/click`, {});
      if (name === "묶음") await shot("12-pack");
      await click("압축", "dialog");
    };
    const originals = ["자료", "-n", "a[1]*"];
    for (const [format, extension] of [["zip", "zip"], ["tarGz", "tar.gz"]]) {
      await pack("묶음", format);
      await waitText(message, `'묶음.${extension}'을(를) 만들었습니다`);
      await pack("묶음", format);
      await waitText("dialog .error", "이미 있습니다");
      await click("취소", "dialog");
      for (const folder of ["묶음", "묶음 (2)"]) {
        await clickRow(`묶음.${extension}`);
        await rightClick(`묶음.${extension}`);
        await inMenu("압축 풀기");
        await waitText(message, `'${folder}' 폴더에 풀었습니다`);
        assert.equal(readFileSync(`${home}/arc/${folder}/자료/속/가 나.txt`, "utf8"), "1\n");
        assert.equal(readFileSync(`${home}/arc/${folder}/a[1]*`, "utf8"), "3\n");
        assert.equal(statSync(`${home}/arc/${folder}/-n`).mode & 0o777, 0o750);
        assert.ok(lstatSync(`${home}/arc/${folder}/자료/링크`).isSymbolicLink());
      }
      asUser(`cd ~/arc && rm -r 묶음 '묶음 (2)' '묶음.${extension}'`);
      await press(F5);
      await until("정리", async () => (await rowNames()).length === originals.length);
    }
  });

  await test("화면 6: 한글 Windows의 zip, 깨진 파일, 암호, 바깥 경로를 다룬다", async () => {
    const make = join(tmp, "make.py");
    writeFileSync(make, `
import zipfile, sys
class Z(zipfile.ZipInfo):
    def _encodeFilenameFlags(self): return self.raw, self.flag_bits & ~0x800
z = zipfile.ZipFile('win.zip', 'w'); i = Z('x'); i.raw = '한글 문서.txt'.encode('cp949'); i.create_system = 0; z.writestr(i, 'hi'); z.close()
z = zipfile.ZipFile('evil.zip', 'w'); z.writestr('../../../탈출.txt', 'x'); z.writestr('ok.txt', 'y'); z.close()
`);
    asUser(`rm -rf ~/arc2; mkdir ~/arc2 && cd ~/arc2 && python3 ${make} && echo broken > bad.zip && echo broken > bad.tar.gz && echo s > s && zip -q -P pw lock.zip s && rm s`);
    await browse(`${home}/arc2`);
    const unpack = async (name) => { await rightClick(name); await inMenu("압축 풀기"); };
    await unpack("win.zip");
    await waitText(message, "'win' 폴더에 풀었습니다");
    assert.deepEqual(readdirSync(`${home}/arc2/win`), ["한글 문서.txt"]);
    await unpack("evil.zip");
    await waitText(message, "'evil' 폴더에 풀었습니다");
    assert.deepEqual(readdirSync(`${home}/arc2/evil`).sort(), ["ok.txt", "탈출.txt"].sort());
    for (const [name, part] of [["bad.zip", "처리하지 못했습니다"], ["bad.tar.gz", "처리하지 못했습니다"], ["lock.zip", "암호가 걸린"]]) {
      await unpack(name);
      await waitText("dialog", part);
      await click("닫기", "dialog");
    }
    assert.deepEqual(readdirSync(`${home}/arc2`).sort(), ["bad.tar.gz", "bad.zip", "evil", "evil.zip", "lock.zip", "win", "win.zip"], "찌꺼기가 없다");
    // 취소하면 만들던 것이 남지 않는다. 파이프를 풀게 하면 tar가 내용을 계속 기다린다.
    asUser("mkfifo ~/arc2/slow.tar");
    await press(F5);
    await unpack("slow.tar");
    await waitText(jobs, "압축 풀기 중");
    assert.ok(readdirSync(`${home}/arc2`).some((n) => n.startsWith(".vt-")));
    await click("취소", jobs);
    await waitText(message, "취소했습니다");
    assert.equal(readdirSync(`${home}/arc2`).length, 8);
    await click("지우기", jobs);
    await goTo(home);
  });

  await test("편집 1: 더블클릭으로 열어 한글을 고치고, 권한과 형식을 지키며 저장한다", async () => {
    asUser("mkdir -p ~/docs && cd ~/docs && printf '# 제목\\n둘째 줄\\n' > memo.md && chmod 640 memo.md && ln -s memo.md link.md");
    writeFileSync(`${home}/docs/win.txt`, Buffer.concat([Buffer.from("a\r\n"), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from("\r\n")]));
    chownSync(`${home}/docs/win.txt`, uid, uid);
    await browse(`${home}/docs`);
    await clickRow("link.md", 2);
    await waitText(editor, "둘째 줄");
    await top();
    await write("새 줄 가나다\uE007");
    await waitText(".panel:not([hidden]) .editor-info", "저장 안 됨");
    await shot("10-editor");
    await save();
    await waitText(status, "저장됨");
    assert.equal(readFileSync(`${home}/docs/memo.md`, "utf8"), "새 줄 가나다\n# 제목\n둘째 줄\n");
    assert.equal(statSync(`${home}/docs/memo.md`).mode & 0o777, 0o640);
    assert.ok(lstatSync(`${home}/docs/link.md`).isSymbolicLink());
    await closeTab(false);
    await clickRow("win.txt", 2);
    await waitText(editor, "한글");
    await waitText(".panel:not([hidden]) .editor-info", "EUC-KR · CRLF");
    await top();
    await write("b");
    await click("저장");
    await waitText(status, "저장됨");
    assert.deepEqual([...readFileSync(`${home}/docs/win.txt`)], [...Buffer.from("ba\r\n"), 0xc7, 0xd1, 0xb1, 0xdb, 13, 10]);
    await closeTab(false);
    assert.deepEqual(readdirSync(`${home}/docs`).filter((n) => n.startsWith(".vt")), []);
  });

  await test("편집 2: 그사이 바뀐 파일은 덮어쓰기 전에 묻고, 저장하지 않은 내용은 지켜 준다", async () => {
    await browse(`${home}/docs`);
    await click("새 파일", files);
    await type("dialog [name=fileName]", "new.txt");
    await click("만들고 열기", "dialog");
    await write("mine");
    asUser("echo theirs > ~/docs/new.txt");
    await save();
    await waitText("dialog", "서버의 파일이 바뀌었습니다");
    await shot("10-conflict");
    await click("취소", "dialog");
    assert.equal(readFileSync(`${home}/docs/new.txt`, "utf8"), "theirs\n");
    // 접속이 끊겨도 내용이 남고, 다시 접속하면 저장된다.
    run("pkill", ["-KILL", "-u", USER, "sshd"]);
    await save();
    await waitText(status, "접속되어 있지 않습니다");
    await toFiles();
    await click("다시 접속");
    await until("접속됨", () => js("return document.querySelector('.tab.active').dataset.state === 'connected'"));
    await js("document.querySelector('.tab.document .tab-name').click()");
    await save();
    await click("내 내용으로 덮어쓰기", "dialog");
    await waitText(status, "저장됨");
    assert.equal(readFileSync(`${home}/docs/new.txt`, "utf8"), "mine");
    await write("!");
    await closeWindow();
    await waitText("dialog", "new.txt: 앱을 닫으면");
    await click("취소", "dialog");
    await click("new.txt 탭 닫기");
    await waitText("dialog", "저장하지 않고 닫을까요");
    await click("취소", "dialog");
    await waitText(editor, "mine");
    await click("new.txt 탭 닫기");
    await click("저장하지 않고 닫기", "dialog");
    await until("닫힘", () => js("return !document.querySelector('.tab.document')"));
  });

  await test("편집 3: 글자 파일이 아니면 열지 않는다", async () => {
    asUser("cd ~/docs && head -c 100 /dev/zero > zero.dat && head -c 6000000 /dev/zero | tr '\\\\0' a > big.log && mkfifo -m 600 p.txt");
    await browse(`${home}/docs`);
    for (const [name, message] of [["zero.dat", "글자 파일이 아니거나"], ["big.log", "5 MB보다 큰"], ["p.txt", "일반 파일이 아니라서"]]) {
      await toFiles();
      await clickRow(name, 2);
      await waitText(".panel:not([hidden]) .editor-empty", message);
      await closeTab(false);
    }
  });

  await test("편집 4: 관리자 파일은 비밀번호를 확인하고, 백업한 뒤 저장한다", async () => {
    mkdirSync(etc);
    writeFileSync(`${etc}/app.conf`, "port=1\n");
    writeFileSync(`${etc}/secret.conf`, "token=가\n", { mode: 0o600 });
    chownSync(`${etc}/app.conf`, 0, uid);
    chmodSync(`${etc}/app.conf`, 0o640);
    await browse(etc);
    await clickRow("app.conf", 2);
    await waitText(editor, "port=1");
    await top();
    await write("# ");
    await save();
    await type("dialog [name=sudo]", "틀림");
    await click("저장", "dialog");
    await waitText("dialog .error", "sudo 비밀번호가 맞지 않습니다");
    assert.equal(readFileSync(`${etc}/app.conf`, "utf8"), "port=1\n");
    await shot("10-admin");
    await type("dialog [name=sudo]", PASSWORD);
    await click("저장", "dialog");
    await waitText(status, "원본 백업: /var/backups/visualterminal/etc/vt-e2e/app.conf.");
    await shot("10-admin-saved");
    assert.equal(readFileSync(`${etc}/app.conf`, "utf8"), "# port=1\n");
    const saved = statSync(`${etc}/app.conf`);
    assert.deepEqual([saved.uid, saved.gid, saved.mode & 0o777], [0, uid, 0o640]);
    const backups = `/var/backups/visualterminal${etc}`;
    assert.equal(readFileSync(`${backups}/${readdirSync(backups)[0]}`, "utf8"), "port=1\n");
    assert.equal(statSync("/var/backups/visualterminal").mode & 0o777, 0o700);
    await closeTab(false);
    // 15분 안에는 비밀번호를 다시 묻지 않고, 저장은 매번 확인받는다.
    await clickRow("secret.conf", 2);
    await click("관리자 권한으로 열기");
    await waitText(editor, "token=가");
    writeFileSync(`${etc}/secret.conf`, "token=other\n");
    await top();
    await write("x");
    await save();
    await waitText("dialog", "관리자 권한으로 저장할까요");
    assert.equal(await js("return document.querySelector('dialog [name=sudo]')"), null);
    await click("저장", "dialog");
    await waitText("dialog", "서버의 파일이 바뀌었습니다");
    await click("내 내용으로 덮어쓰기", "dialog");
    await waitText(status, "저장됨");
    assert.equal(readFileSync(`${etc}/secret.conf`, "utf8"), "xtoken=가\n");
    assert.deepEqual(readdirSync(etc).sort(), ["app.conf", "secret.conf"]);
    await closeTab(false);
  });

  await test("편집 5: 문법이 틀린 sudoers는 막고, 문제 있는 fstab은 경고한다", async () => {
    const sudoers = "/etc/sudoers";
    const before = [readFileSync(sudoers, "utf8"), readFileSync("/etc/fstab", "utf8")];
    await browse("/etc");
    await clickRow("fstab", 2);
    await top();
    await write("broken line here\uE007");
    await save();
    await click("저장", "dialog");
    await waitText("dialog", "설정에 문제가 있습니다");
    await shot("10-check");
    await click("취소", "dialog");
    await click("fstab 탭 닫기");
    await click("저장하지 않고 닫기", "dialog");
    await browse("/etc");
    await clickRow("sudoers", 2);
    await click("관리자 권한으로 열기");
    await waitText(editor, "Defaults");
    await top();
    await write("broken ");
    await save();
    await click("저장", "dialog");
    await waitText(status, "문법이 틀려 저장하지 않았습니다");
    assert.deepEqual([readFileSync(sudoers, "utf8"), readFileSync("/etc/fstab", "utf8")], before);
    assert.ok(!readdirSync("/etc").some((n) => n.startsWith(".vt")));
    await click("sudoers 탭 닫기");
    await click("저장하지 않고 닫기", "dialog");
  });

  await test("편집 6: 비밀번호 없이 sudo를 쓰는 서버에서도 파일에 다른 글자가 섞이지 않는다", async () => {
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) NOPASSWD: ALL\n`);
    await browse(etc);
    await closeTab(true);
    await browse(etc);
    await clickRow("app.conf", 2);
    await waitText(editor, "port=1");
    await top();
    await write("ok ");
    await save();
    await waitText("dialog", "비워 두세요");
    await click("저장", "dialog");
    await waitText(status, "저장됨");
    assert.equal(readFileSync(`${etc}/app.conf`, "utf8"), "ok # port=1\n");
    await closeTab(false);
  });

  await test("편집 6: 다른 계정의 폴더에서는 root로 저장하지 않는다", async () => {
    const site = "/srv/vt-e2e";
    const www = Number(run("id", ["-u", "www-data"]));
    mkdirSync(site);
    writeFileSync(`${site}/site.conf`, "a=1\n", { mode: 0o600 });
    writeFileSync(`${site}/root.conf`, "a=1\n");
    chownSync(site, www, www);
    chownSync(`${site}/site.conf`, www, www);
    const inode = statSync(`${site}/site.conf`).ino;
    await browse(site);
    await clickRow("site.conf", 2);
    await click("관리자 권한으로 열기");
    await sleep(500);
    if (await js("return !!document.querySelector('dialog [name=sudo]')")) await click("열기", "dialog");
    await waitText(editor, "a=1");
    await top();
    await write("# ");
    await save();
    await click("저장", "dialog");
    await waitText(status, "원본 백업");
    assert.equal(readFileSync(`${site}/site.conf`, "utf8"), "# a=1\n");
    const saved = statSync(`${site}/site.conf`);
    assert.deepEqual([saved.uid, saved.mode & 0o777, saved.ino], [www, 0o600, inode]);
    await closeTab(false);
    await clickRow("root.conf", 2);
    await waitText(editor, "a=1");
    await top();
    await write("# ");
    await save();
    await click("저장", "dialog");
    await waitText(status, "안전하게 저장할 수 없어");
    await shot("13-foreign-folder");
    assert.equal(readFileSync(`${site}/root.conf`, "utf8"), "a=1\n");
    assert.deepEqual(readdirSync(site).sort(), ["root.conf", "site.conf"]);
    await click("root.conf 탭 닫기");
    await click("저장하지 않고 닫기", "dialog");
  });

  const ADMIN_UP = "관리자 권한으로 올리기", ADMIN_MAKE = "관리자 권한으로 만들기";
  const site = "/srv/vt-e2e";
  const owned = (path) => { const s = statSync(path); return [s.uid, s.mode & 0o777]; };
  const makeNew = async (what, name) => {
    await click(what, files);
    await type("dialog [name=fileName]", name);
    await click(what === "새 파일" ? "만들고 열기" : "만들기", "dialog");
    await waitText("dialog", "관리자 권한으로 만들까요");
  };

  await test("관리자 1·2·3·7: 거절되면 확인받고 만들며, 주인은 폴더 주인과 같다", async () => {
    cleanAdminFiles();
    mkdirSync(etc);
    await browse(etc); // 비밀번호를 기억하는 접속을 끊고 새로 접속한다
    await closeTab(true);
    await browse(etc);
    await makeNew("새 파일", "a.conf");
    await type("dialog [name=sudo]", PASSWORD);
    await click(ADMIN_MAKE, "dialog");
    await waitText("dialog .error", "관리자 권한(sudo)을 쓸 수 없습니다");
    await click("취소", "dialog");
    await waitDialogGone();
    assert.deepEqual(readdirSync(etc), []);
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) ALL\n`, { mode: 0o440 });
    await makeNew("새 파일", "a.conf");
    await type("dialog [name=sudo]", "틀림");
    await click(ADMIN_MAKE, "dialog");
    await waitText("dialog .error", "sudo 비밀번호가 맞지 않습니다");
    assert.deepEqual(readdirSync(etc), []);
    await type("dialog [name=sudo]", PASSWORD);
    await shot("16-make");
    await click(ADMIN_MAKE, "dialog");
    await until("편집기", () => js("return !!document.querySelector('.tab.document')"));
    assert.deepEqual(owned(`${etc}/a.conf`), [0, 0o644]);
    await click("a.conf 탭 닫기");
    // 비밀번호는 기억해도 확인은 매번 받는다.
    await makeNew("새 폴더", "새 '폴더");
    assert.equal(await js("return document.querySelector('dialog [name=sudo]')"), null);
    await click(ADMIN_MAKE, "dialog");
    await waitText(`${files} tbody`, "새 '폴더");
    await waitText(`${files} .shown-command`, "sudo mkdir");
    assert.deepEqual(owned(`${etc}/새 '폴더`), [0, 0o755]);
  });

  await test("관리자 1·3·4: 폴더째 올리고, 덮어쓸 때 백업하고 주인과 권한을 지킨다", async () => {
    await browse(etc);
    const folder = join(pc.files, "admin-up");
    mkdirSync(join(folder, "안/빈"), { recursive: true });
    const blob = randomBytes(3 << 20);
    writeFileSync(join(folder, "안/blob"), blob, { mode: 0o755 });
    writeFileSync(join(folder, "empty"), "");
    await drop([folder]);
    await waitText("dialog", "관리자 권한으로 올릴까요");
    await shot("16-upload");
    await click("취소", "dialog");
    await waitText("dialog .failures", "권한이 없습니다");
    await click("닫기", "dialog");
    await clearJobs();
    assert.ok(!existsSync(`${etc}/admin-up`));
    await drop([folder]);
    await waitText("dialog", "관리자 권한으로 올릴까요");
    if (await js("return !!document.querySelector('dialog [name=sudo]')")) await type("dialog [name=sudo]", PASSWORD);
    await click(ADMIN_UP, "dialog");
    await until("올라감", () => existsSync(`${etc}/admin-up/empty`) && existsSync(`${etc}/admin-up/안/빈`) && existsSync(`${etc}/admin-up/안/blob`));
    await waitText(`${files} .shown-command`, "sudo cp -r");
    assert.equal(sha(`${etc}/admin-up/안/blob`), sha(join(folder, "안/blob")));
    assert.deepEqual(owned(`${etc}/admin-up/안/blob`), [0, 0o644]);
    assert.deepEqual(owned(`${etc}/admin-up/안/빈`), [0, 0o755]);
    await clearJobs();

    writeFileSync(`${etc}/app.conf`, "old", { mode: 0o640 });
    chownSync(`${etc}/app.conf`, 0, uid);
    writeFileSync(join(pc.files, "app.conf"), "새 내용");
    await drop([join(pc.files, "app.conf")]);
    await click("덮어쓰기", "dialog");
    await waitText("dialog", "/var/backups/visualterminal에 백업");
    await shot("16-overwrite");
    await click(ADMIN_UP, "dialog");
    await until("바뀜", () => readFileSync(`${etc}/app.conf`, "utf8") === "새 내용");
    assert.deepEqual([...owned(`${etc}/app.conf`), statSync(`${etc}/app.conf`).gid], [0, 0o640, uid]);
    const backup = readdirSync(`/var/backups/visualterminal${etc}`).find((n) => n.startsWith("app.conf."));
    assert.equal(readFileSync(`/var/backups/visualterminal${etc}/${backup}`, "utf8"), "old");
    await waitDialogGone();
    await clearJobs();
  });

  await test("관리자 5: 취소하거나 접속이 끊겨도 반쪽 파일이 없고 원본이 남는다", async () => {
    const www = Number(run("id", ["-u", "www-data"]));
    mkdirSync(site, { recursive: true });
    chownSync(site, www, www);
    const huge = join(pc.files, "huge.bin");
    run("truncate", ["-s", "3G", huge]);
    const start = async (dir, replacing) => {
      await browse(dir);
      await drop([huge]);
      if (replacing) await click("덮어쓰기", "dialog");
      await waitText("dialog", "관리자 권한으로 올릴까요");
      if (await js("return !!document.querySelector('dialog [name=sudo]')")) await type("dialog [name=sudo]", PASSWORD);
      await click(ADMIN_UP, "dialog");
      await waitText(jobs, "MB /");
    };
    const clean = (dir, left) => until(`${dir}에 찌꺼기 없음`, () =>
      JSON.stringify(readdirSync(dir).filter((n) => n === "huge.bin" || n.startsWith(".vt-"))) === JSON.stringify(left));
    for (const [dir, owner] of [[etc, 0], [site, www]]) {
      for (const replacing of [false, true]) {
        if (replacing) {
          writeFileSync(`${dir}/huge.bin`, "원본");
          chownSync(`${dir}/huge.bin`, owner, owner);
        }
        await start(dir, replacing);
        if (dir === etc && !replacing) await shot("16-progress");
        await click("취소", jobs);
        await waitText(jobs, "취소됨");
        await clean(dir, replacing ? ["huge.bin"] : []);
        await clearJobs();
      }
      assert.equal(readFileSync(`${dir}/huge.bin`, "utf8"), "원본");
      // 네트워크가 끊긴 것처럼 서버 쪽 접속을 끊는다.
      await start(dir, true);
      run("pkill", ["-KILL", "-u", USER, "sshd"]);
      await clean(dir, ["huge.bin"]);
      assert.equal(readFileSync(`${dir}/huge.bin`, "utf8"), "원본");
      await closeApp();
      await openApp();
    }
    assert.ok(readdirSync("/var/backups/visualterminal").every((n) => !n.startsWith(".vt-")));
    rmSync(huge);
  });

  await test("관리자 6: 남의 폴더에는 폴더 주인의 권한으로 쓰고, 위험한 곳은 이유를 알려준다", async () => {
    const www = Number(run("id", ["-u", "www-data"]));
    mkdirSync(`${site}/rooted`, { recursive: true });
    chownSync(site, www, www);
    writeFileSync(join(pc.files, "page.html"), "<p>");
    writeFileSync(join(pc.files, "fstab"), "broken");
    const fstab = readFileSync("/etc/fstab", "utf8");
    const send = async (dir, name, replacing) => {
      await browse(dir);
      await drop([join(pc.files, name)]);
      if (replacing) await click("덮어쓰기", "dialog");
      await waitText("dialog", "관리자 권한으로 올릴까요");
      if (await js("return !!document.querySelector('dialog [name=sudo]')")) await type("dialog [name=sudo]", PASSWORD);
      await click(ADMIN_UP, "dialog");
    };
    await send(site, "page.html", false);
    await until("올라감", () => existsSync(`${site}/page.html`));
    assert.deepEqual(owned(`${site}/page.html`), [www, 0o644]);
    await send(`${site}/rooted`, "page.html", false);
    await waitText("dialog .failures", "안전하게 쓸 수 없어 멈췄습니다");
    await shot("16-refused");
    await click("닫기", "dialog");
    assert.deepEqual(readdirSync(`${site}/rooted`), []);
    await send("/etc", "fstab", true);
    await waitText("dialog .failures", "앱의 편집기로 열어 고치면");
    await click("닫기", "dialog");
    assert.equal(readFileSync("/etc/fstab", "utf8"), fstab);
  });

  await test("관리자 8: 폴더에 쓸 수 없어도 내 파일은 올려서 덮어쓴다", async () => {
    const mine = `${etc}/mine.txt`;
    writeFileSync(mine, "old", { mode: 0o640 });
    chownSync(mine, uid, uid);
    const inode = statSync(mine).ino;
    writeFileSync(join(pc.files, "mine.txt"), "new content");
    await browse(etc);
    await drop([join(pc.files, "mine.txt")]);
    await click("덮어쓰기", "dialog");
    await until("바뀜", () => readFileSync(mine, "utf8") === "new content");
    await until("임시 파일 정리", () => !readdirSync(home).some((n) => n.startsWith(".vt-")));
    await clearJobs();
    await waitDialogGone();
    assert.deepEqual([...owned(mine), statSync(mine).ino], [uid, 0o640, inode]);
    cleanAdminFiles();
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) NOPASSWD: ALL\n`, { mode: 0o440 });
  });

  await test("편집 7: 문서는 PC 프로그램으로 열고, 저장하면 서버에 올라간다", async () => {
    asUser("cd ~/docs && echo v1 > 보고서.docx && ln -s /bin/true run.docx");
    await browse(`${home}/docs`);
    await clickRow("보고서.docx", 2);
    const local = await until("프로그램 실행", () => openedFiles()[0]);
    assert.equal(readFileSync(local, "utf8"), "v1\n");
    writeFileSync(local, "v2 저장");
    await waitText(status, "서버에 저장됨");
    await shot("10-external");
    assert.equal(readFileSync(`${home}/docs/보고서.docx`, "utf8"), "v2 저장");
    asUser("echo other-version > ~/docs/보고서.docx");
    writeFileSync(local, "v3");
    await waitText("dialog", "서버의 파일이 바뀌었습니다");
    await click("취소", "dialog");
    assert.equal(readFileSync(`${home}/docs/보고서.docx`, "utf8"), "other-version\n");
    await click("지금 올리기");
    await click("내 내용으로 덮어쓰기", "dialog");
    await waitText(status, "서버에 저장됨");
    assert.equal(readFileSync(`${home}/docs/보고서.docx`, "utf8"), "v3");
    await click("편집 끝내기");
    await waitText("dialog", "편집을 끝낼까요");
    await click("편집 끝내기", "dialog");
    await until("PC의 사본 삭제", () => !existsSync(local));
    // 문서처럼 보이는 링크로 다른 종류의 파일을 실행시키지 못한다.
    await clickRow("run.docx", 2);
    await waitText(status, "바로 열지 않습니다");
    assert.equal(openedFiles().length, 1);
    await closeTab(false);
    await click("편집 서버 탭 닫기");
    await click("접속 끊기", "dialog");
  });

  await test("편집 8: 저장할 것이 없으면 창이 바로 닫힌다", async () => {
    await closeWindow().catch(() => {});
    await until("앱 종료", async () => { try { await find("body"); return false; } catch { return true; } });
    await closeApp().catch(() => {});
    await openApp();
  });

  await test("편집 9: 문서를 연 채 앱을 닫으면 PC의 사본이 지워진다", async () => {
    asUser("mkdir -p ~/docs && echo v1 > ~/docs/닫기.docx");
    await browse(`${home}/docs`);
    const before = openedFiles().length;
    await clickRow("닫기.docx", 2);
    const local = await until("프로그램 실행", () => openedFiles()[before]);
    await waitText(status, "아직 고친 내용이 없습니다");
    assert.ok(existsSync(local));
    await closeWindow().catch(() => {});
    await waitText("dialog", "편집 중인 문서가 있습니다");
    await click("앱 닫기", "dialog").catch(() => {});
    await until("PC의 사본 삭제", () => !existsSync(local));
    await closeApp().catch(() => {});
    await openApp();
  });

  // ---------- 조각 7 ----------
  const monitor = ".panel:not([hidden]) .monitor-pane";
  const fakes = `${home}/fake`;
  const calls = () => (existsSync(`${fakes}/calls`) ? readFileSync(`${fakes}/calls`, "utf8").trim().split("\n").map(Number) : []);
  /** 서버의 명령이 내놓는 값을 바꾼다. null이면 원래대로 돌린다. */
  const pretend = (name, output) => {
    if (output === null) return rmSync(`${fakes}/${name}.out`, { force: true });
    writeFileSync(`${fakes}/${name}.out`, output, { mode: 0o755 });
  };
  const openMonitor = async () => {
    if (await js("return document.querySelector(arguments[0])?.hidden ?? true", monitor)) {
      await browse(home);
      await click("시스템");
    }
    await waitText(`${monitor} .usage-value`, "%", 15000);
  };
  const processRows = () => js(`return [...document.querySelectorAll(arguments[0] + " tbody tr")].map(r => [...r.cells].map(c => c.textContent))`, monitor);
  const pickProcess = async (pid) => {
    const el = await until(`프로세스 ${pid}`, () => js("return document.querySelector(arguments[0] + ` tr[data-pid='${arguments[1]}'] button`)", monitor, String(pid)));
    await js("arguments[0].scrollIntoView({ block: 'center' })", el);
    await js("arguments[0].click()", el);
  };
  const endButton = () => js("return [...document.querySelectorAll(arguments[0] + ' .process-tools button')][0].disabled", monitor);
  const alive = (pid) => { try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
  const start = (name, args, options = {}) => {
    const child = spawn(name, args, { stdio: "ignore", ...options });
    children.push(child);
    return child;
  };
  if (!only || only.startsWith("시스템")) {
    mkdirSync(fakes);
    // df, ps, cat이 원래 명령을 부르되, .out이 있으면 그것을 실행한다.
    for (const [name, note] of [["df", `date +%s.%N >> ${fakes}/calls`], ["ps", ":"], ["cat", '[ "$1" = /proc/meminfo ] || exec /usr/bin/cat "$@"']]) {
      writeFileSync(`${fakes}/${name}`, `#!/bin/sh\n${note}\n[ ! -e ${fakes}/${name}.out ] || exec ${fakes}/${name}.out\nexec /usr/bin/${name} "$@"\n`, { mode: 0o755 });
    }
    writeFileSync(`${home}/.bashrc`, `${readFileSync(`${home}/.bashrc`, "utf8")}PATH=${fakes}:$PATH\n`);
    chownSync(fakes, uid, uid);
  }

  await test("시스템 1: CPU·메모리·디스크·네트워크·켜진 시간이 서버에서 잰 값과 맞는다", async () => {
    await openMonitor();
    // CPU 절반쯤과 네트워크를 일부러 쓴다. 192.0.2.1은 문서용으로 비워 둔 주소다.
    const cores = Number(run("nproc", []));
    for (let i = 0; i < Math.ceil(cores / 2); i++) start("sh", ["-c", "while :; do :; done"]);
    start(process.execPath, ["-e", `
      const socket = require("dgram").createSocket("udp4");
      setInterval(() => { for (let i = 0; i < 20; i++) socket.send(Buffer.alloc(1200), 9, "192.0.2.1", () => {}); }, 20);`]);
    await sleep(4000);
    const read = () => {
      const cpu = readFileSync("/proc/stat", "utf8").split("\n")[0].split(/\s+/).slice(1, 9).map(Number);
      const total = cpu.reduce((a, b) => a + b);
      const sent = readdirSync("/sys/class/net").filter((n) => existsSync(`/sys/class/net/${n}/device`))
        .reduce((sum, n) => sum + Number(readFileSync(`/sys/class/net/${n}/statistics/tx_bytes`, "utf8")), 0);
      return { busy: total - cpu[3] - cpu[4], total, sent, at: Date.now() };
    };
    const [before, count] = [read(), calls().length];
    await until("세 번 갱신", () => calls().length >= count + 3, 15000);
    await sleep(500);
    const after = read();
    const shown = await text(monitor);
    const cpu = ((after.busy - before.busy) / (after.total - before.total)) * 100;
    const shownCpu = parseInt(await text(`${monitor} .usage:first-child .usage-value`));
    console.log(`      CPU 화면 ${shownCpu}%, 서버 ${cpu.toFixed(1)}%`);
    assert.ok(Math.abs(shownCpu - cpu) <= 12, "CPU 사용률이 다르다");

    const units = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
    const [, size, unit] = shown.match(/보내기 ([\d.]+) (\w+)\/초/);
    const [shownSent, sent] = [size * units[unit], ((after.sent - before.sent) / (after.at - before.at)) * 1000];
    console.log(`      보내기 화면 ${Math.round(shownSent)}, 서버 ${Math.round(sent)} B/초`);
    assert.ok(sent > 100_000 && Math.abs(shownSent / sent - 1) < 0.35, "네트워크 속도가 다르다");

    const [, total, used] = run("free", ["-b"]).split("\n")[1].split(/\s+/).map(Number);
    const shownMemory = parseInt(await text(`${monitor} .usage:nth-child(2) .usage-value`));
    assert.ok(Math.abs(shownMemory - (used / total) * 100) <= 3, `메모리 화면 ${shownMemory}%, free ${(used / total) * 100}%`);

    const disk = await js("return [...document.querySelectorAll(arguments[0] + ' .disk')].find(d => d.querySelector('strong').textContent === '/').querySelector('span').textContent", monitor);
    assert.ok(Math.abs(parseInt(disk) - parseInt(run("df", ["--output=pcent", "/"]).split("\n")[1])) <= 1);
    const minutes = Math.floor(parseFloat(readFileSync("/proc/uptime", "utf8")) / 60);
    const uptime = shown.match(/켜져 있던 시간(?:(\d+)일 )?(?:(\d+)시간)?\s?(?:(\d+)분)?/).slice(1).map((n) => Number(n ?? 0));
    const shownMinutes = uptime[0] * 1440 + uptime[1] * 60 + uptime[2];
    assert.ok(minutes - shownMinutes <= (uptime[0] ? 60 : 1) && shownMinutes <= minutes, `켜진 시간 ${shownMinutes}분, 서버 ${minutes}분`);
    await shot("12-monitor");
  });

  await test("시스템 2: 3초마다 갱신하고, 보지 않을 때는 묻지 않는다", async () => {
    await openMonitor();
    const count = calls().length;
    await until("네 번 갱신", () => calls().length >= count + 4, 20000);
    const times = calls().slice(-3);
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      assert.ok(gap > 2.8 && gap < 5, `간격 ${gap}초`);
    }
    const points = () => js("return document.querySelector(arguments[0] + ' .usage-line').getAttribute('d').split(/[ML]/).length - 1", monitor);
    assert.ok((await points()) >= 3);
    const quiet = async (what) => {
      await sleep(1500); // 이미 보낸 조회는 끝나게 둔다
      const before = calls().length;
      await sleep(5000);
      assert.equal(calls().length, before, `${what} 묻지 않아야 한다`);
    };
    await click("시스템");
    await quiet("화면을 닫으면");
    await click("시스템");
    await waitText(`${monitor} .usage-value`, "%");
    await hostButton("편집 서버", "접속");
    await waitScreen("$");
    await quiet("다른 탭으로 가면");
    await closeTab(true);
    await waitText(`${monitor} .usage-value`, "%");
    await waitText(`${monitor} .usage:first-child .usage-value`, "%"); // CPU는 두 번째 조회부터 나온다
    const plot = await js("return document.querySelector(arguments[0] + ' .usage-plot')", monitor);
    const half = await js("return Math.floor(arguments[0].clientWidth / 2) - 12", plot); // 오른쪽 끝은 스크롤 막대가 덮는다
    await s("POST", "/actions", { actions: [{ type: "pointer", id: "mouse", actions: [{ type: "pointerMove", origin: plot, x: half, y: 0 }] }] });
    await waitText(`${monitor} .usage-tip`, "%");
    await shot("12-tip");
  });

  await test("시스템 3: 디스크와 메모리가 모자라면 색과 글로 알린다", async () => {
    await openMonitor();
    pretend("df", "#!/bin/sh\necho 'Type 1B-blocks Used Avail Mounted on\next4 1000000000 890000000 110000000 /\next4 1000000000 900000000 100000000 /mnt/내 자료'\n");
    pretend("cat", "#!/bin/sh\necho 'MemTotal: 1000000 kB\nMemAvailable: 99000 kB'\n");
    await waitText(`${monitor} .disk .warning`, "디스크가 거의 찼습니다. 95 MB 남았습니다.");
    await waitText(`${monitor} .usage .warning`, "메모리가 부족합니다. 97 MB 남았습니다.");
    const bad = await js("return [...document.querySelectorAll(arguments[0] + ' .disk')].map(d => [d.querySelector('strong').textContent, !!d.querySelector('.bad, .warning')])", monitor);
    assert.deepEqual(bad, [["/", false], ["/mnt/내 자료", true]]);
    await shot("12-warnings");
    pretend("df", null);
    pretend("cat", "#!/bin/sh\necho 'MemTotal: 1000000 kB\nMemAvailable: 100000 kB'\n");
    await until("경고 사라짐", async () => !(await text(`${monitor} .usage .warning`)));
    pretend("cat", null);
  });

  await test("시스템 4: 프로세스를 CPU나 메모리 순으로 보고 이름으로 찾는다", async () => {
    run("cp", ["/bin/sh", `${home}/vt-busy`]);
    const busy = start(`${home}/vt-busy`, ["-c", "while :; do :; done", "비밀번호=절대-보이면-안됨"], { uid, gid: uid });
    const big = start(process.execPath, ["-e", "globalThis.a = Buffer.alloc(3e8, 1); process.title = 'vt-big'; setInterval(() => {}, 1000)"], { uid, gid: uid });
    await openMonitor();
    const number = (value) => { const [n, unit] = value.split(" "); return parseFloat(n) * 1024 ** ["B", "KB", "MB", "GB"].indexOf(unit); };
    await until("바쁜 프로세스", async () => {
      const row = (await processRows()).slice(0, 6).find((r) => r[1] === String(busy.pid));
      return row && parseFloat(row[3]) > 2;
    }, 15000);
    const cpu = (await processRows()).map((r) => parseFloat(r[3])).filter((n) => !Number.isNaN(n));
    assert.deepEqual(cpu, cpu.toSorted((a, b) => b - a));
    await js("document.querySelector(arguments[0] + ' .processes').scrollIntoView()", monitor);
    await shot("12-processes");
    await click("메모리", monitor);
    const memory = (await processRows()).map((r) => number(r[4]));
    assert.deepEqual(memory, memory.toSorted((a, b) => b - a));
    const shown = (await processRows()).find((r) => r[1] === String(big.pid));
    assert.ok(number(shown[4]) > 2.8e8, shown.join());
    await type(`${monitor} input`, "VT-B");
    await until("찾기", async () => (await processRows()).every((r) => r[0].startsWith("vt-b")) && (await processRows()).length === 2);
    assert.ok(!(await js("return document.body.innerHTML")).includes("절대-보이면"));
    await pickProcess(busy.pid);
    await shot("12-search");
    await s("POST", `/element/${await find(`${monitor} input`)}/clear`, {});
    await click("CPU", monitor);
    busy.kill("SIGKILL");
    big.kill("SIGKILL");
  });

  await test("시스템 5: 내 프로세스만 확인받고 종료하고, 안 끝나면 강제 종료를 따로 묻는다", async () => {
    await openMonitor();
    for (const name of ["vt-gentle", "vt-stubborn", "vt-other"]) run("cp", ["/bin/sh", `${home}/${name}`]);
    const loop = "while :; do sleep 1; done";
    const gentle = start(`${home}/vt-gentle`, ["-c", loop], { uid, gid: uid });
    const stubborn = start(`${home}/vt-stubborn`, ["-c", `trap '' TERM; ${loop}`], { uid, gid: uid });
    const other = start(`${home}/vt-other`, ["-c", loop]);
    await type(`${monitor} input`, "vt-");
    await pickProcess(other.pid);
    await waitText(`${monitor} .processes > span`, "다른 계정의 프로세스");
    assert.equal(await endButton(), true);

    await pickProcess(gentle.pid);
    await click("종료", monitor);
    await waitText("dialog .command", `kill -TERM ${gentle.pid}`);
    await shot("12-kill");
    await click("취소", "dialog");
    assert.ok(alive(gentle.pid), "취소하면 그대로 있어야 한다");
    await click("종료", monitor);
    await click("종료", "dialog");
    await until("종료됨", () => !alive(gentle.pid));
    await until("창 닫힘", () => js("return !document.querySelector('dialog')"));

    await pickProcess(stubborn.pid);
    await click("종료", monitor);
    await click("종료", "dialog");
    await waitText("dialog", "강제 종료할까요", 15000);
    await waitText("dialog .command", `kill -KILL ${stubborn.pid}`);
    assert.ok(alive(stubborn.pid), "묻기 전에 강제 종료하면 안 된다");
    await shot("12-force");
    await click("강제 종료", "dialog");
    await until("강제 종료됨", () => !alive(stubborn.pid));
    await until("창 닫힘", () => js("return !document.querySelector('dialog')"));
    assert.ok(alive(other.pid));
    await s("POST", `/element/${await find(`${monitor} input`)}/clear`, {});
  });

  await test("시스템 6: 일부 값을 못 읽거나 연결이 끊기면 이유를 보여주고 옛 값을 지운다", async () => {
    await openMonitor();
    pretend("df", "#!/bin/sh\nsleep 30\n");
    pretend("ps", "#!/bin/sh\nexit 1\n");
    pretend("cat", "#!/bin/sh\nexit 1\n");
    await waitText(`${monitor} .disks`, "디스크 정보를 읽지 못했습니다", 15000);
    await waitText(`${monitor} .processes`, "프로세스 목록을 읽지 못했습니다");
    await waitText(`${monitor} .usage:nth-child(2)`, "/proc/meminfo를 읽지 못했습니다");
    assert.equal(await js("return document.querySelectorAll(arguments[0] + ' :is(.disk, tbody tr)').length", monitor), 0);
    assert.match(await text(`${monitor} .usage-value`), /%/, "읽은 값은 계속 보여야 한다");
    await shot("12-partial");
    for (const name of ["df", "ps", "cat"]) pretend(name, null);
    await waitText(`${monitor} .disk`, "사용", 15000);

    run("pkill", ["-KILL", "-u", USER, "sshd"]);
    await waitText(".panel:not([hidden]) .banner", "연결이 끊어졌습니다");
    await waitText(`${monitor} .status`, "접속하면");
    assert.equal(await text(`${monitor} .usage-value`), "");
    await shot("12-lost");
    await click("다시 접속");
    await waitText(`${monitor} .usage-value`, "%", 15000);
    await closeTab(true);
  });

  // ---------- 조각 8 ----------
  const apps = ".panel:not([hidden]) .packages-pane";
  const jobDir = "/var/lib/visualterminal";
  const version = (name) => { try { return run("dpkg-query", ["-W", "-f", "${db:Status-Status} ${Version}", name], { stdio: "pipe" }); } catch { return ""; } };
  const appRows = () => js(`return [...document.querySelectorAll(arguments[0] + " tbody tr")].map(r => [...r.cells].map(c => c.textContent))`, apps);
  /** 시험용 저장소에 패키지를 올린다. 실제 Ubuntu 저장소는 쓰지 않는다. */
  const publish = (suite, packages) => {
    const dir = `${APT}/${suite}`;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const { name, version = "1.0", control = "", postinst, conf } of packages) {
      const root = join(tmp, "deb");
      rmSync(root, { recursive: true, force: true });
      mkdirSync(`${root}/DEBIAN`, { recursive: true });
      writeFileSync(`${root}/DEBIAN/control`, `Package: ${name}\nVersion: ${version}\nArchitecture: all\nMaintainer: t <t@example.com>\nInstalled-Size: 2048\n${control}Description: test program ${name}\n`);
      if (postinst) writeFileSync(`${root}/DEBIAN/postinst`, `#!/bin/sh\n${postinst}\n`, { mode: 0o755 });
      if (conf) {
        mkdirSync(`${root}/etc`);
        writeFileSync(`${root}/etc/${name}.conf`, conf);
        writeFileSync(`${root}/DEBIAN/conffiles`, `/etc/${name}.conf\n`);
      }
      run("dpkg-deb", ["--root-owner-group", "-b", root, `${dir}/${name}_${version}.deb`], { stdio: "pipe" });
    }
    const index = packages.map(({ name, version = "1.0" }) => {
      const file = `${name}_${version}.deb`;
      return `${run("dpkg-deb", ["-f", `${dir}/${file}`]).trim()}\nFilename: ./${file}\nSize: ${statSync(`${dir}/${file}`).size}\nSHA256: ${sha(`${dir}/${file}`)}\n\n`;
    }).join("");
    writeFileSync(`${dir}/Packages`, index);
    writeFileSync(`${dir}/Release`, `Origin: Test\nSuite: ${suite}\nCodename: ${suite}\nDate: ${new Date().toUTCString()}\nSHA256:\n ${sha(`${dir}/Packages`)} ${Buffer.byteLength(index)} Packages\n`);
  };
  const sources = (extra = "") =>
    writeFileSync(`${APT}/sources/vt.list`, `deb [trusted=yes] file:${APT}/noble ./\ndeb [trusted=yes] file:${APT}/noble-security ./\n${extra}`);
  const openApps = async (view) => {
    if (await js("return document.querySelector(arguments[0])?.hidden ?? true", apps)) {
      await browse(home);
      await click("앱");
    }
    await until("앱 목록", () => js("return document.querySelector(arguments[0] + ' .packages-body').getClientRects().length > 0", apps), 30000);
    await js("[...document.querySelectorAll(arguments[0] + ' .views button')][arguments[1]].click()", apps, ["installed", "updates", "find"].indexOf(view));
  };
  const pickApp = async (name) => {
    // 찾은 뒤 누르기 전에 목록이 새로 그려질 수 있어 한 번에 한다.
    await until(`'${name}' 앱`, () => js("const b = document.querySelector(arguments[0] + ` tr[data-name='${arguments[1]}'] button`); b?.scrollIntoView({ block: 'center' }); b?.click(); return !!b", apps, name), 30000);
  };
  const findApp = async (query) => {
    await openApps("find");
    await type(`${apps} input[type=search]`, query);
    await click("찾기", apps);
    await until("찾기 끝남", async () => !(await text(apps)).includes("찾는 중입니다"), 30000);
  };
  /** 처음 한 번만 비밀번호를 묻는다. */
  const agree = async (label) => {
    await until("확인 창", () => js("return !!document.querySelector('dialog button[type=submit]')"), 30000);
    if (await js("return !!document.querySelector('dialog [name=sudo]')")) await type("dialog [name=sudo]", PASSWORD);
    await click(label, "dialog");
    await until("창 닫힘", () => js("return !document.querySelector('dialog')"), 30000);
  };
  const finished = async (part) => {
    await waitText(`${apps} .job > strong`, part, 90000);
    await click("닫기", apps);
    await until("목록 새로 읽음", () => js("return document.querySelector(arguments[0] + ' .job').hidden", apps));
  };
  const dialogText = async (part) => { await waitText("dialog", part, 30000); return text("dialog"); };
  if (!only || "앱 1".match(only)) {
    cleanApps();
    // 앞의 시험이 비밀번호 없는 sudo로 바꾸고, 비밀번호를 확인한 접속을 남겨 두었을 수 있다.
    await closeApp();
    await openApp();
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) ALL\n`, { mode: 0o440 });
    mkdirSync(`${APT}/sources`, { recursive: true });
    writeFileSync("/etc/apt/apt.conf.d/99vt-e2e", `Dir::Etc::SourceList "/dev/null";\nDir::Etc::SourceParts "${APT}/sources";\nDir::State::Lists "${APT}/lists";\nDir::Cache::pkgcache "";\nDir::Cache::srcpkgcache "";\n`);
    mkdirSync(`${APT}/lists/partial`, { recursive: true });
    publish("noble", [
      { name: "vt-e2e-app", control: "Depends: vt-e2e-part\n", conf: "port=1\n" },
      { name: "vt-e2e-part" }, { name: "vt-e2e-sec" }, { name: "vt-e2e-c++" },
      { name: "vt-e2e-slow", postinst: "echo slow-start; sleep 12; echo slow-end" },
      { name: "vt-e2e-bad", postinst: "echo 일부러 실패; exit 3" },
      { name: "vt-e2e-junk" }, { name: "vt-e2e-block" },
      { name: "vt-e2e-clash", control: "Conflicts: vt-e2e-app\n" },
    ]);
    publish("noble-security", []);
    sources();
  }

  await test("앱 1: 업데이트를 확인하고, 설치된 앱을 보고 찾는다", async () => {
    await openApps("find");
    await waitText(apps, "먼저 '서버 업데이트 확인'을 누르세요");
    await click("서버 업데이트 확인", apps);
    await waitText("dialog .command", "sudo apt-get update");
    await type("dialog [name=sudo]", "틀림");
    await click("확인하기", "dialog");
    await waitText("dialog .error", "sudo 비밀번호가 맞지 않습니다");
    await agree("확인하기");
    await finished("업데이트 확인 완료");
    await until("확인한 때", async () => (await text(`${apps} .checked`)).includes("마지막 확인"));
    await openApps("installed");
    const count = async () => parseInt((await text(`${apps} .packages-body > .status`)).match(/(\d+)개/)[1]);
    const few = await count();
    await s("POST", `/element/${await find(`${apps} .packages-body > .choice input`)}/click`, {});
    assert.ok((await count()) > few);
    assert.equal(await count(), run("dpkg-query", ["-W", "-f", "${db:Status-Status}\n"]).split("\n").filter((l) => l === "installed").length);
    await type(`${apps} input[type=search]`, "openssh-server");
    const row = (await appRows()).find((r) => r[0] === "openssh-server");
    assert.equal(row[1], run("dpkg-query", ["-W", "-f", "${Version}", "openssh-server"]));
    await pickApp("openssh-server");
    await waitText(`${apps} .package-detail`, "secure shell (SSH) server");
    await shot("13-installed");
  });

  await test("앱 2: 찾아서 함께 설치될 것을 확인하고 설치한다", async () => {
    await findApp("vt-e2e-c++");
    await until("기호가 든 이름", async () => (await appRows()).length === 1);
    await findApp("test program vt-e2e");
    await until("설명으로 찾기", async () => (await appRows()).length === 9);
    await pickApp("vt-e2e-app");
    await click("설치", apps);
    const shown = await dialogText("vt-e2e-part 1.0");
    for (const part of ["함께 설치되는 부품 1개", "더 사용", "취소할 수 없습니다", "install -- vt-e2e-app"]) assert.ok(shown.includes(part), part);
    await shot("13-install");
    await click("취소", "dialog");
    assert.equal(version("vt-e2e-app"), "");
    await click("설치", apps);
    await agree("설치");
    await finished("vt-e2e-app 설치 완료");
    assert.deepEqual([version("vt-e2e-app"), version("vt-e2e-part")], ["installed 1.0", "installed 1.0"]);
    await openApps("installed");
    await type(`${apps} input[type=search]`, "vt-e2e");
    await until("목록에 나타남", async () => (await appRows()).some((r) => r[0] === "vt-e2e-app" && r[1] === "1.0" && r[2] === "2.0 MB"), 20000);
    // 이미 있는 앱을 지워야 하는 설치는 하지 않는다.
    await findApp("vt-e2e-clash");
    await pickApp("vt-e2e-clash");
    await click("설치", apps);
    await dialogText("지워야만 할 수 있어 멈췄습니다");
    await click("닫기", "dialog");
  });

  await test("앱 3: 제거할 때 함께 지워질 것을 보여주고, SSH와 sudo는 막는다", async () => {
    await openApps("installed");
    if (!(await js("return document.querySelector(arguments[0] + ' .packages-body > .choice input').checked", apps))) {
      await s("POST", `/element/${await find(`${apps} .packages-body > .choice input`)}/click`, {});
    }
    for (const [name, why] of [["openssh-server", "SSH 접속"], ["sudo", "관리자 권한"]]) {
      await type(`${apps} input[type=search]`, name);
      await pickApp(name);
      await click("제거", apps);
      const shown = await dialogText("제거할 수 없습니다");
      assert.ok(shown.includes(why), shown);
      assert.equal(await js("return document.querySelector('dialog button[type=submit]')"), null);
      if (name === "openssh-server") await shot("13-guard");
      await click("닫기", "dialog");
    }
    writeFileSync("/etc/vt-e2e-app.conf", "port=9\n");
    await type(`${apps} input[type=search]`, "vt-e2e-part");
    await pickApp("vt-e2e-part");
    await click("제거", apps);
    const shown = await dialogText("함께 지워지는 앱과 부품 1개");
    assert.ok(shown.includes("vt-e2e-app"));
    await shot("13-remove");
    await agree("제거");
    await finished("vt-e2e-part 제거 완료");
    assert.ok(!version("vt-e2e-app").startsWith("installed") && !version("vt-e2e-part").startsWith("installed"));
    assert.equal(readFileSync("/etc/vt-e2e-app.conf", "utf8"), "port=9\n", "설정 파일은 남아야 한다");
  });

  await test("앱 4·7: 보안을 구분해 고른 것만, 그다음 모두 업데이트하고 고친 설정을 지킨다", async () => {
    run("apt-get", ["install", "-y", "-o", "Dpkg::Options::=--force-confold", "vt-e2e-app", "vt-e2e-sec", "vt-e2e-junk", "vt-e2e-block"], { stdio: "pipe" });
    run("apt-mark", ["auto", "vt-e2e-sec"], { stdio: "pipe" });
    publish("noble", [
      { name: "vt-e2e-app", version: "2.0", control: "Depends: vt-e2e-part, vt-e2e-new\n", conf: "port=2\n" },
      { name: "vt-e2e-part", version: "1.1" }, { name: "vt-e2e-new" },
      { name: "vt-e2e-block", version: "2.0", control: "Conflicts: vt-e2e-junk\n" },
      { name: "vt-e2e-slow", postinst: "echo slow-start; sleep 12; echo slow-end" },
      { name: "vt-e2e-bad", postinst: "echo 일부러 실패; exit 3" },
    ]);
    publish("noble-security", [{ name: "vt-e2e-sec", version: "1.1" }]);
    writeFileSync("/run/reboot-required", "");
    await openApps("updates");
    await click("서버 업데이트 확인", apps);
    await until("비밀번호 창", async () => (await js("return !!document.querySelector('dialog')")) || (await text(`${apps} .job`)));
    if (await js("return !!document.querySelector('dialog')")) await agree("확인하기");
    await finished("업데이트 확인 완료");
    await until("업데이트 4개", async () => (await appRows()).length === 4, 20000);
    const rows = await appRows();
    assert.deepEqual(rows[0], ["vt-e2e-sec보안", "1.0", "1.1"]);
    assert.deepEqual(rows.find((r) => r[0] === "vt-e2e-block"), ["vt-e2e-block", "1.0", "설치 안 함"]);
    await waitText(apps, "서버를 재부팅해야 합니다");
    await shot("13-updates");
    await s("POST", `/element/${await find(`${apps} tr[data-name=vt-e2e-sec] input`)}/click`, {});
    await click("고른 1개만 업데이트", apps);
    await dialogText("vt-e2e-sec 1.0 → 1.1");
    await agree("업데이트");
    await finished("vt-e2e-sec 업데이트 완료");
    assert.deepEqual([version("vt-e2e-sec"), version("vt-e2e-app")], ["installed 1.1", "installed 1.0"]);
    assert.equal(run("apt-mark", ["showauto", "vt-e2e-sec"]).trim(), "vt-e2e-sec", "부품이 '직접 설치함'으로 바뀌면 안 된다");
    await until("3개 남음", async () => (await appRows()).length === 3, 20000);
    // 확인하는 사이에 바뀔 내용이 달라지면 멈춘다.
    await click("모두 업데이트", apps);
    await dialogText("vt-e2e-app 1.0 → 2.0");
    await shot("13-upgrade");
    run("apt-get", ["install", "-y", "--only-upgrade", "vt-e2e-part"], { stdio: "pipe" });
    await click("업데이트", "dialog");
    await waitText("dialog .error", "달라져 시작하지 않았습니다", 30000);
    assert.equal(version("vt-e2e-app"), "installed 1.0");
    await click("취소", "dialog");
    await click("모두 업데이트", apps);
    await agree("업데이트");
    await finished("전체 업데이트 완료");
    assert.deepEqual([version("vt-e2e-app"), version("vt-e2e-new"), version("vt-e2e-block"), version("vt-e2e-junk")],
      ["installed 2.0", "installed 1.0", "installed 1.0", "installed 1.0"]);
    assert.equal(readFileSync("/etc/vt-e2e-app.conf", "utf8"), "port=9\n", "고친 설정을 덮어쓰면 안 된다");
    rmSync("/run/reboot-required");
  });

  await test("앱 6: 설치하는 중에 접속이 끊겨도 끝까지 설치되고, 다시 접속하면 결과가 보인다", async () => {
    await findApp("vt-e2e-slow");
    await pickApp("vt-e2e-slow");
    await click("설치", apps);
    await agree("설치");
    await waitText(`${apps} .job`, "vt-e2e-slow 설치 진행 중");
    await until("설치 시작", () => readFileSync(`${jobDir}/log`, "utf8").includes("slow-start"), 60000);
    await waitText(`${apps} .job`, "서버에 적용하는 중");
    await shot("13-running");
    // 두 번째 작업은 시작되지 않는다.
    assert.equal(await js("return [...document.querySelectorAll(arguments[0] + ' .package-detail button')][0]?.disabled", apps), true);
    if (existsSync("/run/systemd/system")) assert.match(run("systemctl", ["list-units", "--type=scope", "--no-legend"]), /visualterminal-/);
    run("pkill", ["-KILL", "-u", USER]);
    await waitText(".panel:not([hidden]) .banner", "연결이 끊어졌습니다");
    await waitText(`${apps} > .status`, "작업은 서버에서 계속됩니다");
    assert.ok(!existsSync(`${jobDir}/status`), "아직 끝나지 않았어야 한다");
    await click("다시 접속");
    await waitText(`${apps} .job`, "vt-e2e-slow 설치 진행 중", 15000);
    // 이번에는 앱을 끈다.
    await closeApp();
    await until("서버에서 끝남", () => existsSync(`${jobDir}/status`), 40000);
    assert.equal(version("vt-e2e-slow"), "installed 1.0");
    assert.ok(readFileSync(`${jobDir}/log`, "utf8").includes("slow-end"));
    await openApp();
    await browse(home);
    await until("단추의 표시", () => js("return !!document.querySelector('.panel:not([hidden]) .toggle.marked')"));
    await openApps("installed");
    await shot("13-result");
    await finished("vt-e2e-slow 설치 완료");
    assert.equal(statSync(jobDir).uid, 0);
    assert.equal(statSync(`${jobDir}/log`).mode & 0o777, 0o640);
  });

  await test("앱 9: 실패하면 이유를 알리고, 설치하다 만 패키지와 멈춘 작업을 알려준다", async () => {
    const holder = start("python3", ["-c", "import fcntl,time; f=open('/var/lib/dpkg/lock-frontend','w'); fcntl.lockf(f, fcntl.LOCK_EX); time.sleep(300)"]);
    await findApp("vt-e2e-bad");
    await pickApp("vt-e2e-bad");
    // 60초를 다 기다리지 않게, 기다리는 것만 확인하고 풀어 준다.
    await click("설치", apps);
    await agree("설치");
    await until("다른 설치를 기다림", () => readFileSync(`${jobDir}/log`, "utf8").includes("Waiting for cache lock"), 30000);
    assert.ok(alive(holder.pid), "다른 설치를 끄면 안 된다");
    holder.kill("SIGKILL");
    await waitText(`${apps} .job`, "설치 프로그램이 실패했습니다", 60000);
    await waitText(`${apps} .job code`, "일부러 실패");
    await waitText(`${apps} .notices`, "설치하다 만 패키지가 있습니다: vt-e2e-bad", 20000);
    await shot("13-failed");
    await click("닫기", apps);
    run("dpkg", ["--purge", "vt-e2e-bad"], { stdio: "pipe" });

    sources("deb [trusted=yes] http://127.0.0.1:9/none ./\n");
    await openApps("updates");
    await click("서버 업데이트 확인", apps);
    await until("확인 시작", async () => (await js("return !!document.querySelector('dialog')")) || (await text(`${apps} .job`)));
    if (await js("return !!document.querySelector('dialog')")) await agree("확인하기");
    await waitText(`${apps} .job`, "일부 저장소를 확인하지 못했습니다", 60000);
    await click("닫기", apps);
    sources();

    // 서버가 꺼진 것처럼, 끝났다는 기록 없이 사라진 작업
    rmSync(`${jobDir}/status`);
    writeFileSync(`${jobDir}/job`, "gone\ninstall\n1\nvt-e2e-app\n");
    await closeApp();
    await openApp();
    await openApps("installed");
    await waitText(`${apps} .job`, "작업이 도중에 멈췄습니다");
    await click("닫기", apps);
    await closeTab(true);
  });

  // ---------- 조각 10 ----------
  const aiSettings = "dialog.ai-settings";
  const aiAsk = "dialog.ai-ask";
  const ais = [];
  const newAi = async (options) => {
    const ai = await connectAi(pc.bridge, { env: pc.bridgeEnv, ...options });
    ais.push(ai);
    return ai;
  };
  /** 확인 창의 단추. 창이 뜬 뒤 1초 동안은 눌리지 않는다. */
  const decide = async (label) => {
    await until(`'${label}' 켜짐`, () => js("return [...document.querySelectorAll(arguments[0] + ' .actions button')].find(b => b.textContent === arguments[1])?.disabled === false", aiAsk, label));
    await click(label, aiAsk);
    await until("확인 창 닫힘", () => js("return !document.querySelector(arguments[0])", aiAsk));
  };
  const openAi = async () => {
    await click("AI 연결", "#ai");
    await until("AI 설정", () => js("return !!document.querySelector(arguments[0])", aiSettings));
  };
  const closeAi = () => click("닫기", aiSettings);
  const toggleBox = (selector) => js("document.querySelector(arguments[0]).click()", selector);
  const chooseCommands = (value) => js("const s = document.querySelector(arguments[0] + ' [name=commands]'); s.value = arguments[1]; s.dispatchEvent(new Event('change'))", aiSettings, value);
  const chooseFiles = (value) => js("const s = document.querySelector(arguments[0] + ' [name=files]'); s.value = arguments[1]; s.dispatchEvent(new Event('change'))", aiSettings, value);
  const lastLog = () => JSON.parse(readFileSync(join(pc.data, "ai-log.json"), "utf8")).at(-1);
  let ai;
  const S = { server: "편집 서버" };
  const servers = async (from) => JSON.parse((await from.call("list_servers")).text);
  const seeBox = (name) => js("[...document.querySelectorAll(arguments[0] + ' .ai-hosts li')].find(l => l.querySelector('strong').textContent === arguments[1]).querySelector('[name=see]').click()", aiSettings, name);
  const waitSeen = (name, state) => until(`${name}: ${state}`, () => js("return [...document.querySelectorAll(arguments[0] + ' .ai-hosts li')].find(l => l.querySelector('strong').textContent === arguments[1]).querySelector('small').textContent === arguments[2]", aiSettings, name, state));

  await test("AI 1·3: 꺼져 있으면 볼 수 없고, 켜도 연결마다 허용받고 허용한 서버만 보인다", async () => {
    await browse(home);
    ai = await newAi();
    assert.deepEqual((await ai.tools()).filter((t) => !t.annotations.readOnlyHint).map((t) => t.name), ["run_command"]);
    assert.match((await ai.call("list_servers")).text, /'AI 연결'을 켜/);

    assert.ok((await text("#ai")).includes("꺼짐"));
    await openAi();
    await toggleBox(`${aiSettings} [name=enabled]`);
    await waitText("#ai", "켜짐");
    await closeAi();
    let call = ai.call("list_servers");
    await waitText(aiAsk, "시험 AI");
    await shot("16-connect");
    await decide("거절");
    assert.match((await call).text, /거절했습니다/);
    assert.match((await ai.call("list_servers")).text, /거절했습니다/, "거절한 연결이 다시 묻지 않아야 한다");

    await openAi();
    await click("허용", aiSettings);
    await waitText("#ai", "1개 연결됨");
    const none = await servers(ai);
    assert.deepEqual([none.servers, none.not_connected], [[], []]);
    assert.match(none.note, /허용한 서버가 없습니다/);
    assert.match((await ai.call("server_status", S)).text, /그런 서버가 없습니다/);
    await js("[...document.querySelectorAll(arguments[0] + ' .ai-hosts li')].find(l => l.textContent.includes('편집 서버')).querySelector('[name=see]').click()", aiSettings);
    await waitText(aiSettings, "명령 요청");
    assert.deepEqual((await servers(ai)).servers.map((s) => [s.name, s.user, s.commands, s.folders]), [["편집 서버", USER, false, []]]);
    await closeAi();

    // 새 연결은 다시 묻는다. 새 규격(2026-07-28)으로 말하는 AI 앱도 된다.
    const other = await newAi({ name: "새 규격", modern: true });
    assert.equal((await other.tools()).length, 8);
    call = other.call("list_servers");
    await waitText(aiAsk, "새 규격");
    await decide("허용");
    assert.ok(!(await call).error);
    await openAi();
    await js("[...document.querySelectorAll(arguments[0] + ' .ai-list .row')].find(r => r.textContent.includes('새 규격')).querySelector('button:last-child').click()", aiSettings);
    await until("끊김", async () => !(await text(`${aiSettings} .ai-list .row`)).includes("새 규격"));
    await closeAi();
    other.close();
  });

  await test("AI 14·15·16: 접속해야 보인다고 알리고, 접속하지 않은 서버는 이름만, 허용하지 않은 서버는 아무것도 알려 주지 않는다", async () => {
    const [seen, away, off] = ["지금 AI가 볼 수 있음", "허용했지만 접속하지 않아 안 보임", "허용 안 함"];
    const hinted = (on) => until(`접속 안내 ${on}`, () => js("return !document.querySelector('#ai .ai-away').hidden === arguments[0]", on));
    await waitText("#ai", "AI 앱 1개 연결됨 · 서버 1대 보임");
    await openAi();
    await seeBox("Ed25519 키");
    await waitSeen("Ed25519 키", away);
    await waitSeen("편집 서버", seen);
    await waitSeen("RSA 키", off);
    await shot("16-visible");
    const reply = (await ai.call("list_servers")).text;
    const list = JSON.parse(reply);
    assert.deepEqual([list.servers.map((s) => s.name), list.not_connected], [["편집 서버"], ["Ed25519 키"]]);
    assert.match(list.note, /접속해 달라고/);
    assert.ok(!reply.includes("RSA 키") && !reply.includes("127.0.0.1"), reply);
    const refused = (server) => ai.call("server_status", { server }).then((r) => (assert.ok(r.error), r.text));
    assert.match(await refused("Ed25519 키"), /'Ed25519 키' 서버는 허용됐지만 지금 접속해 있지 않아/);
    assert.equal(await refused("RSA 키"), await refused("없는 서버"), "허용하지 않은 서버가 있다는 사실도 알 수 없어야 한다");

    // 창을 열어 둔 채 연결이 끊겨도 바로 바뀐다.
    await hinted(false);
    run("pkill", ["-KILL", "-u", USER, "sshd"]);
    await waitSeen("편집 서버", away);
    await waitText("#ai", "서버 0대 보임");
    await hinted(true);
    assert.deepEqual((await servers(ai)).not_connected.toSorted(), ["Ed25519 키", "편집 서버"]);
    await seeBox("Ed25519 키");
    await waitSeen("Ed25519 키", off);
    await closeAi();
    await shot("16-away");

    await click("다시 접속");
    await waitText("#ai", "서버 1대 보임");
    await hinted(false);
    await closeTab(true);
    await waitText("#ai", "서버 0대 보임");
    await browse(home);
    await waitText("#ai", "서버 1대 보임");
  });

  await test("AI 4·17·18: 상태, 서비스, 로그, 설치된 앱을 본다", async () => {
    const aiBin = `${home}/ai-bin`;
    mkdirSync(aiBin, { recursive: true });
    // 시험 환경에는 systemd가 없어 받은 인자를 보여주는 가짜를 쓴다.
    for (const name of ["systemctl", "journalctl"]) writeFileSync(`${aiBin}/${name}`, `#!/bin/sh\necho "${name} $*"\n`, { mode: 0o755 });
    const units = ["ssh.service loaded active running OpenSSH", "ghost.service not-found inactive dead ghost.service", "off.service loaded inactive dead 꺼 둔 것"];
    writeFileSync(`${aiBin}/systemctl`, `#!/bin/sh\necho "systemctl $*"\n[ "$1" != list-units ] || printf '%s\\n' ${units.map((u) => `'${u}'`).join(" ")}\n`);
    writeFileSync(`${home}/.bashrc`, `${readFileSync(`${home}/.bashrc`, "utf8")}PATH=${aiBin}:$PATH\n`);
    const status = await ai.call("server_status", S);
    const value = JSON.parse(status.text.slice(status.text.indexOf("\n")));
    const total = Number(run("free", ["-b"]).split("\n")[1].split(/\s+/)[1]);
    assert.equal(value.memory.total_bytes, total);
    assert.ok(value.cpu_percent >= 0 && value.cpu_percent <= 100 && value.top_by_memory.length > 0 && value.disks.length > 0, status.text);
    // 상태를 재는 사이에 AI의 다른 조회가 돌면 그 부하까지 CPU 사용률에 들어간다. 언제 돌았는지 적는 가짜로 확인한다.
    const mark = (name) => `echo "${name} $(date +%s%N)" >> ~/ai-times`;
    writeFileSync(`${aiBin}/getconf`, `#!/bin/sh\n${mark("cpu")}\nexec /usr/bin/getconf "$@"\n`, { mode: 0o755 });
    writeFileSync(`${aiBin}/journalctl`, `#!/bin/sh\n${mark("start")}\ntimeout 1.5 sh -c 'while :; do :; done'\n${mark("end")}\n`, { mode: 0o755 });
    const cpu = async (reply) => JSON.parse((await reply).text.split("\n").slice(1).join("\n")).cpu_percent;
    const alone = await cpu(ai.call("server_status", S));
    rmSync(`${home}/ai-times`);
    const logsNow = () => ai.call("service_logs", { ...S, service: "nginx.service" });
    const [, together] = await Promise.all([logsNow(), cpu(ai.call("server_status", S)), logsNow(), logsNow()]);
    console.log(`      CPU 혼자 잴 때 ${alone}%, 다른 조회 셋과 함께 ${together}%`);
    const times = readFileSync(`${home}/ai-times`, "utf8").trim().split("\n").map((l) => l.split(" "));
    const when = (name) => times.filter(([n]) => n === name).map(([, t]) => Number(t)).sort((x, y) => x - y);
    const [from, to] = when("cpu");
    const busy = times.filter(([n]) => n === "start").length;
    assert.equal(busy, 3);
    // 재기 시작할 때 끝나지 않은 조회도, 재는 사이에 시작한 조회도 없어야 한다.
    const before = (name, t) => when(name).filter((x) => x < t).length;
    assert.equal(before("start", to), before("end", from), JSON.stringify(times));
    writeFileSync(`${aiBin}/journalctl`, '#!/bin/sh\necho "journalctl $*"\n', { mode: 0o755 });
    const services = (await ai.call("list_services", { ...S, failed_only: true })).text;
    assert.match(services, /--type=service.*--state=failed/);
    assert.match(services, /설치되지 않은 서비스 1개는 뺐습니다/);
    assert.ok(services.includes("ssh.service") && services.includes("off.service") && !services.includes("ghost"), services);
    const logs = (await ai.call("service_logs", { ...S, service: "nginx.service", lines: 20, errors_only: true })).text;
    assert.match(logs, /systemctl show .* -- nginx\.service/);
    assert.match(logs, /journalctl .*-n 20 -u nginx\.service -p err/);
    assert.ok((await ai.call("service_logs", { ...S, service: "--output=cat" })).error);
    assert.match((await ai.call("list_packages", { ...S, show: "installed", query: "openssh-server" })).text, /"name":"openssh-server"/);
    assert.match((await ai.call("list_packages", { ...S, show: "updates" })).text, /"reboot_required"/);
  });

  await test("AI 5: 허용한 폴더 안의 파일만 보고, 링크와 비밀 파일은 막는다", async () => {
    const box = `${home}/ai box`;
    mkdirSync(box);
    writeFileSync(`${box}/읽기.txt`, "안녕 AI\n");
    writeFileSync(`${box}/긴 글.log`, `${"가".repeat(30000)}\n끝줄\n`);
    writeFileSync(`${box}/.env`, "TOKEN=1");
    writeFileSync(`${box}/memo`, readFileSync(userKeys.plain));
    writeFileSync(`${box}/binary`, Buffer.from([1, 0, 2]));
    symlinkSync("/etc/passwd", `${box}/밖`);
    symlinkSync("/etc", `${box}/밖 폴더`);
    const read = (path, more) => ai.call("read_file", { ...S, path, ...more });
    assert.match((await read(`${box}/읽기.txt`)).text, /허용한 폴더 밖/);
    await openAi();
    const add = async (path) => {
      await type(`${aiSettings} [name=folder]`, path);
      await click("폴더 추가", aiSettings);
    };
    await add("/");
    await waitText(`${aiSettings} .error`, "서버 전체(/)는 허용할 수 없습니다");
    assert.ok(await js("const e = document.querySelector(arguments[0]).getBoundingClientRect(), d = document.querySelector(arguments[1]).getBoundingClientRect(); return e.top >= d.top && e.bottom <= d.bottom", `${aiSettings} .error`, aiSettings), "거절한 이유가 보여야 한다");
    await add(box);
    await waitText(`${aiSettings} .ai-folder`, box);
    await shot("16-settings");
    await closeAi();

    assert.match((await read(`${box}/읽기.txt`)).text, /안녕 AI/);
    const long = (await read(`${box}/긴 글.log`, { offset: -100 })).text;
    assert.ok(long.endsWith("가\n끝줄\n") && !long.includes("\ufffd"), long);
    assert.ok((await read(`${box}/긴 글.log`)).text.length < 20000);
    for (const [path, why] of [
      [`${box}/밖`, /허용한 폴더 밖/], [`${box}/밖 폴더/hostname`, /허용한 폴더 밖/], [`${box}/../.bashrc`, /전체 경로/],
      [`${box}/.env`, /알려진 파일/], [`${box}/memo`, /알려진 파일/], [`${box}/binary`, /글자 파일이 아니라서/], [`${box}/없음`, /없는 파일/], ["/etc/passwd", /허용한 폴더 밖/],
    ]) {
      const answer = await read(path);
      assert.ok(answer.error && why.test(answer.text), `${path}: ${answer.text}`);
    }
    assert.equal(lastLog().detail, "/etc/passwd");
    assert.match(lastLog().result, /허용한 폴더 밖/);
    const list = (await ai.call("list_folder", { ...S, path: box })).text;
    const { entries } = JSON.parse(list.slice(list.indexOf("\n")));
    assert.deepEqual(entries.filter((e) => e.blocked).map((e) => e.name), [".env"]);
    assert.deepEqual(entries.find((e) => e.name === "밖 폴더").link, true);
    assert.ok((await ai.call("list_folder", { ...S, path: `${box}/밖 폴더` })).error);
  });

  await test("AI 19·20·22·24: 허용한 폴더 밖은 물어보고, 실제 위치를 보여주고, 허락한 것만 보여준다", async () => {
    const out = `${home}/out box`;
    mkdirSync(out);
    for (const name of ["a", "b", "c"]) writeFileSync(`${out}/${name}.txt`, `내용 ${name}\n`);
    writeFileSync(`${out}/.env`, "TOKEN=1");
    symlinkSync(`${out}/a.txt`, `${home}/링크`);
    const read = (path) => ai.call("read_file", { ...S, path });
    const asking = () => js("return !!document.querySelector(arguments[0])", aiAsk);
    await openAi();
    await chooseFiles("ask");
    await until("저장", async () => (await servers(ai)).servers[0].files === "ask");
    await closeAi();

    // 물어볼 것도 없이 막는 것과 없는 파일은 창을 띄우지 않는다.
    for (const [path, why] of [[`${out}/.env`, /알려진 파일/], ["/proc/self/environ", /\/proc/], [`${out}/없음`, /없는 파일/]]) {
      const answer = await read(path);
      assert.ok(answer.error && why.test(answer.text), `${path}: ${answer.text}`);
    }
    assert.ok(!(await asking()));

    let call = read(`${home}/링크`);
    await waitText(aiAsk, "이 파일을 보여 줄까요");
    await waitText(`${aiAsk} .ai-command`, `${out}/a.txt`);
    await waitText(aiAsk, `${home}/링크 (아래 위치를 가리키는 링크)`);
    assert.ok(await js("return [...document.querySelectorAll(arguments[0] + ' .actions button')].slice(1).every(b => b.disabled)", aiAsk), "뜨자마자는 눌리지 않아야 한다");
    await shot("18-ask-file");
    await decide("거절");
    assert.match((await call).text, /보여주지 않기로 했습니다/);
    assert.deepEqual([lastLog().detail, lastLog().result], [`${home}/링크`, "거절"]);

    call = read(`${home}/링크`);
    await waitText(aiAsk, out);
    await decide("이번만 보여 주기");
    assert.match((await call).text, /내용 a/);
    assert.deepEqual([lastLog().detail, lastLog().result], [`${home}/링크 → ${out}/a.txt`, "성공 (이번만 허용)"]);

    // 확인하는 사이에 파일을 다른 곳을 가리키는 링크로 바꿔도 보여주지 않는다.
    call = read(`${out}/c.txt`);
    await waitText(aiAsk, `${out}/c.txt`);
    rmSync(`${out}/c.txt`);
    symlinkSync("/etc/passwd", `${out}/c.txt`);
    await decide("이번만 보여 주기");
    assert.match((await call).text, /허용한 폴더 밖/);

    // 여러 파일을 한꺼번에 요청해도, 폴더를 허용하면 나머지는 다시 묻지 않는다.
    const both = Promise.all([read(`${out}/a.txt`), read(`${out}/b.txt`)]);
    await waitText(aiAsk, `계속 허용하면 ${out} 안의 모든`);
    await decide("이 폴더 계속 허용");
    const [a, b] = await both;
    assert.ok(a.text.includes("내용 a") && b.text.includes("내용 b"), a.text + b.text);
    assert.ok(!(await asking()));
    assert.ok((await servers(ai)).servers[0].folders.includes(out));
    call = ai.call("list_folder", { ...S, path: "/" });
    await waitText(aiAsk, "이 폴더의 목록을 보여 줄까요");
    assert.ok(!(await text(aiAsk)).includes("계속 허용"), "서버 전체는 계속 허용할 수 없다");
    await decide("이번만 보여 주기");
    assert.ok(!(await call).error);
  });

  await test("AI 21·22: 경고를 확인하고 켜면 모든 폴더를 묻지 않고 보지만, 비밀 파일은 계속 막는다", async () => {
    const read = (path) => ai.call("read_file", { ...S, path });
    await openAi();
    await chooseFiles("all");
    await waitText("dialog", "모든 폴더를 보여 줄까요?");
    await click("취소", "dialog");
    await until("되돌아감", () => js("return document.querySelector(arguments[0] + ' [name=files]').value === 'ask'", aiSettings));
    await chooseFiles("all");
    await waitText("dialog", "server.properties");
    await click("모두 보여 주기", "dialog");
    await until("저장", async () => (await servers(ai)).servers[0].files === "all");
    await until("폴더 고르기 숨김", () => js("return !document.querySelector(arguments[0] + ' [name=folder]')", aiSettings));
    await shot("18-files");
    await closeAi();
    assert.match((await read("/etc/passwd")).text, /root:/);
    const list = (await ai.call("list_folder", { ...S, path: "/" })).text;
    const { entries } = JSON.parse(list.slice(list.indexOf("\n")));
    assert.ok(entries.find((e) => e.name === "proc").blocked && !entries.find((e) => e.name === "etc").blocked);
    symlinkSync("/proc/self/environ", `${home}/환경`);
    for (const path of ["/proc/self/environ", `${home}/환경`, `${home}/out box/.env`, "/etc/shadow"]) assert.ok((await read(path)).error, path);
    await openAi();
    await chooseFiles("listed");
    await until("저장", async () => (await servers(ai)).servers[0].files === "listed");
    await closeAi();
    assert.match((await read("/etc/passwd")).text, /허용한 폴더 밖/);
  });

  await test("AI 7·8·11: 명령은 켠 서버에서만, 전체를 보여주고 확인받아 실행한다", async () => {
    const command = (text, reason = "시험") => ai.call("run_command", { ...S, command: text, reason });
    assert.match((await command("id")).text, /명령 요청을 켜지 않았습니다/);
    await openAi();
    await chooseCommands("ask");
    await until("저장", async () => (await servers(ai)).servers[0].commands);
    await closeAi();

    let call = command(`rm -f ${home}/ai-gone; echo 됐다; echo 오류 >&2; exit 3`, "안 쓰는 파일을\n지우려고");
    writeFileSync(`${home}/ai-gone`, "");
    await waitText(aiAsk, "파일을 지웁니다");
    await waitText(aiAsk, `${USER}@127.0.0.1`);
    await waitText(aiAsk, "안 쓰는 파일을 지우려고");
    assert.match((await command("id")).text, /앞의 명령이 아직/);
    // 뜨자마자 누르거나 Enter를 눌러도 실행되지 않는다.
    assert.equal(await js("const b = [...document.querySelectorAll(arguments[0] + ' .actions button')].at(-1); return b.textContent + b.disabled", aiAsk), "실행true");
    await sleep(1200);
    await s("POST", "/actions", { actions: [{ type: "key", id: "kb", actions: [{ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" }] }] });
    await sleep(300);
    assert.ok(existsSync(`${home}/ai-gone`) && (await text(aiAsk)).includes("실행"));
    await shot("16-command");
    await decide("실행");
    let { text: answer } = await call;
    assert.match(answer, /종료 코드: 3\n\n\[표준 출력\]\n됐다\n\n\n\[오류 출력\]\n오류/);
    assert.ok(!existsSync(`${home}/ai-gone`));
    assert.deepEqual([lastLog().result, lastLog().client], ["실패(종료 코드 3)", "시험 AI"]);

    call = command("touch ~/ai-no");
    await waitText(aiAsk, "touch ~/ai-no");
    await decide("거절");
    assert.match((await call).text, /허락하지 않았습니다/);
    assert.ok(!existsSync(`${home}/ai-no`));
    assert.equal(lastLog().result, "거절");

    // 길어서 가려진 부분이 있으면 끝까지 내려 봐야 실행할 수 있다.
    call = command(`echo 시작\n${"\n".repeat(60)}echo 숨은 끝`);
    await waitText(aiAsk, "끝까지 내려 보면");
    await sleep(1200);
    assert.ok(await js("return [...document.querySelectorAll(arguments[0] + ' .actions button')].at(-1).disabled", aiAsk));
    await js("const c = document.querySelector(arguments[0] + ' .ai-command'); c.scrollTop = c.scrollHeight", aiAsk);
    await decide("실행");
    assert.match((await call).text, /숨은 끝/);

    // AI 앱이 취소하면 확인 창도 사라진다.
    call = command("echo 취소");
    await waitText(aiAsk, "echo 취소");
    ai.cancel(call.id);
    await until("확인 창 닫힘", () => js("return !document.querySelector(arguments[0])", aiAsk));
  });

  await test("AI 9·10: 보이지 않는 문자와 관리자 명령은 묻지도 않고 막고, 숨겨 불러도 권한을 얻지 못한다", async () => {
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) NOPASSWD: ALL\n`);
    const command = (text) => ai.call("run_command", { ...S, command: text, reason: "" });
    for (const [bad, why] of [["sudo id", /관리자 권한/], ["s'u'do id", /관리자 권한/], ["ls\u200b", /보이지 않는 문자/], ["x".repeat(4001), /너무 깁니다/]]) {
      const answer = await command(bad);
      assert.ok(answer.error && why.test(answer.text), `${bad.slice(0, 20)}: ${answer.text}`);
    }
    assert.ok(!(await js("return !!document.querySelector(arguments[0])", aiAsk)));
    const call = command("x=$(echo c3Vkbw== | base64 -d); $x -n id -u; id -u");
    await waitText(aiAsk, "다른 프로그램 코드를 실행합니다");
    await decide("실행");
    const { text: answer } = await call;
    assert.match(answer, new RegExp(`\\[표준 출력\\]\\n${uid}\\n`), answer);
    assert.match(answer, /no new privileges/i);
    writeFileSync("/etc/sudoers.d/vt-e2e", `${USER} ALL=(ALL) ALL\n`);
  });

  await test("AI 8·12: 확인을 끈 서버에서는 바로 실행하고, 멈추면 서버에서도 멈춘다", async () => {
    await openAi();
    await chooseCommands("trust");
    await waitText("dialog", "아무 확인 없이");
    await shot("16-trust");
    await click("취소", "dialog");
    await until("되돌아감", () => js("return document.querySelector(arguments[0] + ' [name=commands]').value === 'ask'", aiSettings));
    await chooseCommands("trust");
    await click("확인하지 않기", "dialog");
    const command = (text) => ai.call("run_command", { ...S, command: text, reason: "" });
    await until("저장", async () => JSON.parse(readFileSync(join(pc.data, "ai.json"), "utf8")).hosts
      && readFileSync(join(pc.data, "ai.json"), "utf8").includes('"trust"'));
    await closeAi();
    assert.match((await command("echo 바로")).text, /바로/);
    assert.equal(lastLog().result, "성공 (앱에서 확인하지 않음)");
    assert.match((await command("sudo id")).text, /관리자 권한/);

    // 실제로는 6.9MB다. 뺀 양과 끝부분이 맞아야 한다.
    const big = (await command("seq 1 1000000")).text;
    const [, cut] = big.match(/가운데 (\d+)바이트를 뺐습니다/);
    assert.ok(big.length < 60000 && Math.abs(Number(cut) - (6888896 - 40000)) < 10 && big.includes("\n1000000\n"), `${big.length} ${cut} ${big.slice(-100)}`);

    const running = () => { try { return run("pgrep", ["-u", USER, "-f", "sleep 98765"]).trim(); } catch { return ""; } };
    let call = command("sleep 98765 & sleep 98765; echo 끝");
    await until("실행 중", running);
    await waitText("#ai", "실행 중: sleep 98765");
    await shot("16-running");
    await click("중지", "#ai");
    assert.match((await call).text, /사용자가 명령을 멈췄습니다/);
    await until("서버에서 멈춤", () => !running());
    assert.match(lastLog().result, /^멈춤/);

    // AI 앱이 꺼지면 하던 명령도 멈춘다.
    call = command("sleep 98765");
    await until("실행 중", running);
    ai.close();
    await until("서버에서 멈춤", () => !running());
  });

  await test("AI 1·2·13: 기록을 보고, 연결 방법을 안내하고, 서버 정보를 바꾸거나 끄면 더는 보이지 않는다", async () => {
    ai = await newAi();
    let call = ai.call("list_servers");
    await waitText(aiAsk, "시험 AI");
    await decide("허용");
    assert.equal(JSON.parse((await call).text).servers.length, 1);
    await openAi();
    await js("document.querySelectorAll(arguments[0] + ' details').forEach(d => d.open = true)", aiSettings);
    await waitText(aiSettings, "claude mcp add --transport stdio --scope user visualterminal");
    await waitText(`${aiSettings} .ai-log`, "echo 바로");
    assert.ok(!(await text(`${aiSettings} .ai-log`)).includes("안녕 AI"), "읽은 내용은 기록하지 않는다");
    await click("확장 파일 만들기", aiSettings);
    await waitText(aiSettings, "VisualTerminal.mcpb");
    assert.match(run("python3", ["-I", "-m", "zipfile", "-l", join(downloads, "VisualTerminal.mcpb")]), /server\/vt-mcp/);
    await js("document.querySelector(arguments[0] + ' .ai-log').scrollIntoView()", aiSettings);
    await shot("16-log");
    await click("기록 지우기", aiSettings);
    await waitText(aiSettings, "아직 기록이 없습니다");
    await closeAi();

    await hostButton("편집 서버", "수정");
    await type("dialog [name=address]", "localhost");
    await click("저장", "dialog");
    await waitDialogGone();
    assert.match((await servers(ai)).note, /허용한 서버가 없습니다/);
    await waitText("#ai", "서버 0대 보임");
    await hostButton("편집 서버", "수정");
    await type("dialog [name=address]", "127.0.0.1");
    await click("저장", "dialog");
    await waitDialogGone();

    await openAi();
    await toggleBox(`${aiSettings} [name=enabled]`);
    await waitText("#ai", "꺼짐");
    await closeAi();
    assert.match((await ai.call("list_servers")).text, /연결이 끊어졌습니다|'AI 연결'을 켜/);
    assert.match((await ai.call("list_servers")).text, /'AI 연결'을 켜/);
    ais.forEach((a) => a.close());
    await closeTab(true);
  });

  await test("기준 4: 지문이 바뀐 서버는 막고, 이전 지문을 지워야만 다시 접속된다", async () => {
    await startSshd(hostKeys[1]);
    await hostButton("Ed25519 키", "접속");
    await waitText(".panel:not([hidden]) .banner", "접속을 막았습니다");
    await click("지문 확인");
    await waitText("dialog dl", fingerprint(hostKeys[1]));
    await waitText("dialog dl", fingerprint(hostKeys[0]));
    await shot("4-changed-host-key");
    await click("이전 지문 삭제", "dialog");
    await click("지문 저장하고 접속", "dialog");
    await waitScreen("$");
    await shot("2-connected");
    await closeTab(true);
  });

  // ---------- 다른 PC와 맞추기 ----------
  // 앱의 데이터 폴더를 바꿔 끼워 PC 두 대를 흉내 낸다. 비밀번호 저장소(커널 키링)는 두 PC가 함께 쓰게 되므로,
  // 처음 한 번은 로그아웃해서 새 PC처럼 만들고 그 뒤로는 로그인된 채로 오간다.
  const { data } = pc;
  const SYNC_PASS = "충분히 긴 동기화 암호";
  let pc_ = null;
  async function usePc(name) {
    await closeApp().catch(() => {});
    if (pc_ && existsSync(data)) renameSync(data, `${data}-${pc_}`);
    if (existsSync(`${data}-${name}`)) renameSync(`${data}-${name}`, data);
    pc_ = name;
    await openApp();
  }
  const local = (file) => JSON.parse(readFileSync(join(data, file), "utf8"));
  const names = () => js("return [...document.querySelectorAll('#hosts strong')].map(e => e.textContent).sort().join()");
  const waitNames = (list, timeout) => until(`서버 목록 ${list}`, async () => (await names()) === list, timeout).catch(async (e) => {
    throw new Error(`${e.message}\n지금: ${await names()} / ${await text("#sync")}`);
  });
  const synced = () => until("맞추기 끝남", async () => (await text("#sync")).includes("지금 동기화") && !(await js("return document.querySelector('#sync button').disabled")));
  /** 하는 일이 끝나고 GitHub에 올라갈 때까지 기다린다. */
  async function pushed(work) {
    const before = hub.pushes;
    await work();
    await until("GitHub에 올라감", () => hub.pushes > before);
    await synced();
  }
  async function rename(from, to) {
    await hostButton(from, "수정");
    await type("dialog [name=name]", to);
    await click("저장", "dialog");
  }
  async function githubLogin() {
    hub.allowed = false;
    await click("GitHub로 로그인", "#sync");
    await waitText("dialog .login-code", "ABCD-1234");
    await click("GitHub 페이지 열기", "dialog");
    if (pc.openedUrls) {
      await until("브라우저", () => pc.openedUrls().includes(`http://127.0.0.1:${GITHUB_PORT}/login/device`));
      assert.ok(!pc.openedUrls().join().includes("evil"), "GitHub가 준 주소를 열면 안 된다");
    } else await until("브라우저", () => hub.log.some((line) => line.startsWith("GET /login/device ")), 60000);
  }
  await test("동기화 1·3: 코드로 로그인하고, 암호를 정해 암호화한 목록만 올린다", async () => {
    if (existsSync(data)) { await closeApp(); renameSync(data, `${data}-before`); await openApp(); }
    pc_ = "a";
    // 도중에 멈춘 지난 시험이 키링에 남긴 로그인 정보를 지운다.
    await js("return window.__TAURI_INTERNALS__.invoke('sync_logout')");
    await closeApp();
    await openApp();
    await addHost({ name: "가-서버" });
    await addHost({ name: "나-서버", address: "nas.example.test", key: userKeys.plain });
    await githubLogin();
    await shot("14-login");
    // 취소하면 로그인되지 않는다.
    await click("닫기", "dialog");
    hub.allowed = true;
    await sleep(1500);
    assert.ok((await text("#sync")).includes("GitHub로 로그인"));
    await githubLogin();
    hub.repos = [{ full_name: "me/list", private: false }];
    hub.allowed = true;
    await waitText("#sync", "공개되어 있어");
    hub.repos = [{ full_name: "me/list", private: true }, { full_name: "me/other", private: true }];
    await click("암호 입력", "#sync");
    await waitText("#sync", "저장소 2개에 설치");
    assert.equal(hub.file, null);
    hub.repos.pop();
    await click("암호 입력", "#sync");
    await waitText("dialog", "me/list 저장소에 올립니다");
    await type("dialog [name=passphrase]", "짧은 암호");
    await type("dialog [name=again]", "짧은 암호");
    await click("정하고 올리기", "dialog");
    await waitText("dialog .error", "12자 이상");
    await type("dialog [name=passphrase]", SYNC_PASS);
    await click("정하고 올리기", "dialog");
    await waitText("dialog .error", "서로 다릅니다");
    await type("dialog [name=again]", SYNC_PASS);
    await shot("14-passphrase");
    await click("정하고 올리기", "dialog");
    await waitDialogGone();
    await synced();
    const raw = Buffer.from(hub.file.content, "base64").toString();
    for (const secret of ["가-서버", "nas.example.test", "127.0.0.1", USER, SYNC_PASS, userKeys.plain]) {
      assert.ok(!raw.includes(secret) && !hub.log.join().includes(secret), `${secret}이 보인다`);
    }
    assert.ok(!hub.log.join().includes(Buffer.from("nas.example.test").toString("base64").slice(0, 16)));
    const state = readFileSync(join(data, "sync.json"), "utf8");
    assert.ok(!/access-|refresh-/.test(state) && !state.includes(SYNC_PASS), "토큰과 암호는 파일에 없어야 한다");
  });

  await test("동기화 9: 로그아웃하면 로그인 정보와 키만 지우고 목록은 남긴다", async () => {
    // 뒤에서 PC a로 돌아올 수 있게 맞춘 기록을 남겨 둔다.
    await closeApp();
    run("cp", ["-a", data, `${data}-copy`]);
    await openApp();
    await synced();
    await click("동기화 설정", "#sync");
    await click("로그아웃", ".menu");
    await click("로그아웃", "dialog");
    await waitText("#sync", "GitHub로 로그인");
    assert.equal(await names(), "가-서버,나-서버");
    assert.ok(!existsSync(join(data, "sync.json")));
    await closeApp();
    await openApp();
    await waitText("#sync", "GitHub로 로그인");
    await closeApp();
    rmSync(data, { recursive: true });
    renameSync(`${data}-copy`, data);
  });

  await test("동기화 1·2·8: 새 PC에서 암호를 넣으면 목록이 나타나고, 키 방식 서버는 이 PC의 키를 고르면 접속된다", async () => {
    await usePc("b");
    // 두 PC에 이미 따로 등록해 둔 같은 서버는 하나가 된다.
    await addHost({ name: "가-서버" });
    await githubLogin();
    hub.allowed = true;
    await waitText("dialog", "동기화 암호 입력");
    await type("dialog [name=passphrase]", "충분히 길지만 틀린 암호");
    await click("목록 불러오기", "dialog");
    await waitText("dialog .error", "암호가 맞지 않습니다");
    await type("dialog [name=passphrase]", SYNC_PASS);
    await click("목록 불러오기", "dialog");
    await waitNames("가-서버,나-서버");
    await synced();
    await waitText("#hosts", "이 PC의 키를 골라 주세요");
    await shot("14-new-pc");
    assert.ok(!JSON.stringify(local("hosts.json")).includes(userKeys.plain), "키 파일의 위치는 옮기지 않는다");
    await hostButton("나-서버", "접속");
    await waitText("dialog", "서버 수정");
    await type("dialog [name=address]", "127.0.0.1");
    await type("dialog [name=keyPath]", pc.path(userKeys.plain));
    await pushed(() => click("저장", "dialog"));
    assert.ok(!(await text("#hosts")).includes("골라 주세요"));
  });

  await test("동기화 지문: 다른 PC에서 확인한 지문은 믿지 않고 비교만 하며, 다르면 막는다", async () => {
    const key = fingerprint(hostKeys[1]);
    await startSshd(hostKeys[1]);
    await hostButton("나-서버", "접속");
    await waitText("dialog dl", key);
    assert.ok(!(await text("dialog")).includes("다른 PC에서 확인한"));
    await pushed(() => click("지문 저장하고 접속", "dialog"));
    await waitScreen("$");
    // 즐겨찾기도 옮긴다.
    await until("파일 목록", () => js("return !!document.querySelector(arguments[0] + ' tbody tr')", files));
    await pushed(() => js("[...document.querySelectorAll(arguments[0] + ' button')].find(b => b.textContent === '☆').click()", files));
    await closeTab(true);

    await usePc("a");
    await synced();
    assert.equal(Object.values(local("favorites.json")).flat().join(), home);
    assert.ok(!existsSync(join(data, "known_hosts.json")), "저절로 믿으면 안 된다");
    await hostButton("나-서버", "접속");
    await waitText("dialog", "다른 PC에서 확인한 지문과 같습니다");
    await shot("14-same-fingerprint");
    await click("취소", "dialog");
    await closeTab(false);
    await startSshd(hostKeys[0]);
    await hostButton("나-서버", "접속");
    await waitText(".panel:not([hidden]) .banner", "다른 PC에서 확인한 것과 달라서 접속을 막았습니다");
    await click("지문 확인");
    await waitText("dialog dl", key);
    await waitText("dialog dl", fingerprint(hostKeys[0]));
    await shot("14-other-fingerprint");
    await click("취소", "dialog");
    await closeTab(false);
    await startSshd(hostKeys[1]);
  });

  await test("동기화 5: 다른 서버를 고치면 합치고, 같은 서버를 고치면 묻는다", async () => {
    hub.online = false;
    await rename("가-서버", "가-A");
    await waitText("#sync", "연결하지 못했습니다");
    assert.equal(await names(), "가-A,나-서버", "인터넷이 없어도 고칠 수 있다");
    await usePc("b");
    hub.online = true;
    await click("지금 동기화", "#sync");
    await synced();
    await pushed(() => rename("나-서버", "나-B"));
    await usePc("a");
    await waitNames("가-A,나-B");
    await synced();

    hub.online = false;
    await rename("가-A", "가-A2");
    await waitText("#sync", "연결하지 못했습니다");
    await usePc("b");
    hub.online = true;
    await click("지금 동기화", "#sync");
    await waitNames("가-A,나-B");
    await synced();
    await pushed(() => rename("가-A", "가-B2"));
    await usePc("a");
    await waitText("#sync", "다르게 고친 서버가 1개");
    assert.equal(await names(), "가-A2,나-B", "고르기 전에는 바꾸지 않는다");
    await click("골라 주세요", "#sync");
    await waitText("dialog .conflict", "가-B2");
    await shot("14-conflict");
    await click("이대로 맞추기", "dialog");
    assert.ok(await js("return !!document.querySelector('dialog')"), "고르지 않으면 진행하지 않는다");
    await js("document.querySelector('dialog input[value=mine]').click()");
    // 올리는 순간 다른 PC가 먼저 올려도 다시 비교해서 맞춘다.
    hub.beforePut = () => { hub.file = { ...hub.file, sha: "raced" }; };
    await pushed(() => click("이대로 맞추기", "dialog"));
    await usePc("b");
    await waitNames("가-A2,나-B");
  });

  await test("동기화 6·7: 지운 서버와 바뀐 주소가 저장된 비밀번호를 지우고, 목록 파일이 없으면 지우지 않는다", async () => {
    await synced();
    const id = local("hosts.json").find((h) => h.name === "가-A2").id;
    const hasSecret = () => js("return window.__TAURI_INTERNALS__.invoke('has_saved_secret', { id: arguments[0] })", id);
    const savePassword = async () => {
      await hostButton("가-A2", "접속");
      await waitText("dialog", "비밀번호");
      await type("dialog [name=secret]", PASSWORD);
      await js("document.querySelector('dialog [name=remember]').click()");
      await click("접속", "dialog");
      await waitScreen("$");
      await until("비밀번호 저장", hasSecret);
      await closeTab(true);
    };
    // 주소를 바꾼 목록을 만들어 두고, 옛 목록을 가진 PC에서 비밀번호를 저장한다.
    await usePc("a");
    await synced();
    await hostButton("가-A2", "수정");
    await type("dialog [name=address]", "localhost");
    await pushed(() => click("저장", "dialog"));
    hub.online = false;
    await usePc("b");
    await savePassword();
    hub.online = true;
    await click("지금 동기화", "#sync");
    await waitText("#sync", "저장된 비밀번호를 지운 서버: 가-A2");
    assert.equal(await hasSecret(), false);
    await waitText("#hosts", "localhost");
    await shot("14-forgotten");
    await click("알림 닫기", "#sync");

    const kept = hub.file;
    hub.file = null;
    await click("지금 동기화", "#sync");
    await waitText("#sync", "목록 파일이 없습니다");
    hub.file = { ...kept, content: Buffer.from("망가짐").toString("base64") };
    await click("지금 동기화", "#sync");
    await waitText("#sync", "손상됐습니다");
    assert.equal(await names(), "가-A2,나-B");
    hub.file = kept;

    await usePc("a");
    await synced();
    hub.refusePut = true;
    await hostButton("가-A2", "삭제");
    await click("삭제", "dialog");
    await waitText("#sync", "HTTP 403");
    hub.refusePut = false;
    await pushed(() => click("지금 동기화", "#sync"));
    await usePc("b");
    await waitText("#sync", "여기서도 지운 서버: 가-A2");
    assert.equal(await names(), "나-B");
    await shot("14-removed");
  });

  await test("동기화 암호: 새로 정하면 다른 PC는 새 암호를 물어보고, 로그인이 풀리면 다시 로그인하게 한다", async () => {
    await synced();
    await click("동기화 설정", "#sync");
    await click("암호 새로 정하기", ".menu");
    await type("dialog [name=passphrase]", `${SYNC_PASS} 2`);
    await type("dialog [name=again]", `${SYNC_PASS} 2`);
    await pushed(() => click("정하고 올리기", "dialog"));
    // 두 PC가 키링을 함께 쓰므로, 옛 키를 가진 PC 대신 파일을 바꿔 다른 PC가 암호를 바꾼 것을 흉내 낸다.
    const mine = hub.file;
    const other = JSON.parse(Buffer.from(mine.content, "base64"));
    hub.file = { ...mine, content: Buffer.from(JSON.stringify({ ...other, salt: Buffer.alloc(16, 1).toString("base64") })).toString("base64") };
    await click("지금 동기화", "#sync");
    await waitText("#sync", "다른 PC에서 동기화 암호를 바꿨습니다");
    await waitText("#sync", "암호 입력");
    assert.equal(await names(), "나-B");
    hub.file = mine;
    await click("암호 입력", "#sync");
    await type("dialog [name=passphrase]", `${SYNC_PASS} 2`);
    await click("목록 불러오기", "dialog");
    await waitDialogGone();
    await synced();

    hub.refresh = hub.access = "취소됨";
    await click("지금 동기화", "#sync");
    await waitText("#sync", "로그인이 풀렸습니다");
    hub.allowed = true;
    await click("다시 로그인", "#sync");
    await synced();
    assert.equal(await names(), "나-B");
    await click("동기화 설정", "#sync");
    await click("로그아웃", ".menu");
    await click("로그아웃", "dialog");
    await waitText("#sync", "GitHub로 로그인");
  });
} finally {
  for (const child of children) child.kill("SIGKILL");
  await closeApp().catch(() => {});
  driver?.kill();
  sshd?.kill("SIGKILL");
  try { pc.close(); } catch {}
  fake.close();
  web.close();
  github.closeAllConnections();
  github.close();
  updates.closeAllConnections();
  updates.close();
  try { run("pkill", ["-KILL", "-u", USER]); } catch {}
  try { run("userdel", ["-rf", USER], { stdio: "ignore" }); } catch {}
  rmSync(`/run/screen/S-${USER}`, { recursive: true, force: true });
  cleanAdminFiles();
  cleanApps();
  rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length}개 중 ${results.length - failed}개 통과`);
process.exit(failed ? 1 : 0);
