// 실제로 빌드한 앱을 실제 sshd에 붙여 SPEC.md의 완료 기준을 확인한다.
// Linux 전용이고 root 권한이 필요하다(시험용 사용자와 SSH 서버를 만든다).
// 실행: npm run e2e:build && sudo -E xvfb-run -a npm run e2e
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const APP = resolve("src-tauri/target/debug/visual-terminal");
const OUT = resolve("tests/e2e/out");
const USER = "vt-e2e";
const PASSWORD = "맞는-pw-1234";
const PASSPHRASE = "key-pass";
const SSH_PORT = 22422;
const DRIVER_PORT = 22423;
const FAKE_PORT = 22424;
const WEB_PORT = 22425;
const UPDATE_PORT = 22426; // build.mjs가 시험용 앱에 넣는 주소와 같아야 한다

assert.equal(process.getuid(), 0, "root 권한으로 실행해야 합니다");
assert.ok(existsSync(APP), "먼저 앱을 빌드하세요: npm run e2e:build");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "vt-e2e-"));
chmodSync(tmp, 0o755);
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
async function wd(method, path, body) {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path}`, {
    method,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const { value } = await res.json();
  if (value?.error) throw new Error(`${value.error}: ${value.message}`);
  return value;
}
const s = (method, path, body) => wd(method, `/session/${session}${path}`, body);
const js = (script, ...args) => s("POST", "/execute/sync", { script, args });
const find = async (css) => Object.values(await s("POST", "/element", { using: "css selector", value: css }))[0];

async function openApp() {
  const value = await wd("POST", "/session", {
    capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: APP, args: [] } } },
  });
  session = value.sessionId;
  await until("앱 화면", () => js("return !!document.querySelector('#empty')?.textContent"));
}
const closeApp = () => s("DELETE", "");
const shot = async (name) => writeFileSync(join(OUT, `${name}.png`), Buffer.from(await s("GET", "/screenshot"), "base64"));

const text = (css) => js("return [...document.querySelectorAll(arguments[0])].filter(e => e.offsetParent || e.closest('dialog')).map(e => e.textContent).join('\\n')", css);
async function click(label, scope = "body") {
  // 창이 겹쳐 있으면 맨 위의 창에서 찾는다.
  const el = await until(`'${label}' 버튼`, () =>
    js("return [...document.querySelectorAll(arguments[0] + ' button')].reverse().find(b => (b.textContent === arguments[1] || b.ariaLabel === arguments[1]) && b.getClientRects().length) ?? null", scope, label));
  await s("POST", `/element/${Object.values(el)[0]}/click`, {});
}
async function type(css, value) {
  const id = await until(css, () => find(css));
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
    await type("dialog [name=keyPath]", key);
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
  await s("POST", `/element/${Object.values(el)[0]}/click`, {});
}
async function closeTab(connected) {
  await click(await js("return document.querySelector('.tab.active .icon').ariaLabel"));
  if (connected) await click("접속 끊기", "dialog");
  await until("탭 닫힘", () => js("return !document.querySelector('.tab.active') || !document.querySelector('dialog')"));
}

// ---------- 파일 화면 ----------
const files = ".panel:not([hidden]) .files";
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
async function clickRow(name, times = 1) {
  const el = await until(`'${name}' 파일`, () =>
    js("return [...document.querySelectorAll(arguments[0] + ' tbody tr')].find(r => r.dataset.name === arguments[1])?.querySelector('button') ?? null", files, name));
  const mouse = { type: "pointer", id: "mouse", actions: [
    { type: "pointerMove", origin: el, x: 0, y: 0 },
    ...Array(times).fill([{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }]).flat(),
  ] };
  await s("POST", "/actions", { actions: [mouse] });
}
async function goTo(path) {
  await type(`${files} [name=path]`, path);
  await s("POST", `/element/${await find(`${files} [name=path]`)}/value`, { text: "\uE007" });
  await until(`${path} 열림`, () => js("return document.querySelector(arguments[0] + ' [name=path]').value === arguments[1] && !document.querySelector(arguments[0] + ' > .status').textContent.includes('불러오는')", files, path));
}
/** 실제 끌어다 놓기 때 Tauri가 보내는 것과 같은 이벤트를 보낸다. */
const drop = (paths) =>
  js("window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'tauri://drag-drop', payload: { paths: arguments[0], position: { x: 1, y: 1 } } })", paths);
const waitTransfer = async (part, timeout = 30000) => {
  await waitText(`${files} .transfers`, part, timeout);
  await click("지우기", `${files} .transfers`);
};

// ---------- 시험 ----------
const results = [];
async function test(name, fn) {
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

const fake = net.createServer((c) => c.on("error", () => {})); // 접속은 받지만 아무 말도 하지 않는 서버
const web = net.createServer((c) => c.on("error", () => {}).end("HTTP/1.1 400 Bad Request\r\n\r\n"));
let release = null; // 업데이트 서버가 안내할 내용. null이면 새 버전 없음
const updates = http.createServer((req, res) => {
  if (req.url === "/app") return res.end("fake installer");
  if (!release) return res.writeHead(204).end();
  res.end(JSON.stringify(release));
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
  writeFileSync(join(tmp, "authorized_keys"), Object.values(userKeys).map((k) => run("cat", [`${k}.pub`])).join(""));
  mkdirSync("/run/sshd", { recursive: true });
  await startSshd(hostKeys[0]);
  fake.listen(FAKE_PORT, "127.0.0.1");
  web.listen(WEB_PORT, "127.0.0.1");
  updates.listen(UPDATE_PORT, "127.0.0.1");

  // 앱이 쓰는 '내 PC'의 홈과 다운로드 폴더
  const pc = join(tmp, "pc");
  const downloads = join(pc, "Downloads");
  mkdirSync(join(pc, ".config"), { recursive: true });
  mkdirSync(downloads);
  writeFileSync(join(pc, ".config/user-dirs.dirs"), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n');

  driver = spawn("WebKitWebDriver", [`--port=${DRIVER_PORT}`], {
    stdio: "ignore",
    env: { ...process.env, HOME: pc, XDG_CONFIG_HOME: join(pc, ".config"), XDG_DATA_HOME: join(tmp, "data"), WEBKIT_DISABLE_COMPOSITING_MODE: "1", TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" },
  });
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
    await click("삭제", files);
    await waitText("dialog", `rm -r '${home}/work/지울 폴더'`);
    await shot("6-delete");
    await click("삭제", "dialog");
    await until("삭제됨", () => !existsSync(`${home}/work/지울 폴더`));
    assert.ok(existsSync(`${home}/work/안쪽/a.txt`), "링크 바깥 파일은 남아야 한다");
  });

  const big = join(tmp, "큰 파일.bin");
  await test("파일 2: 끌어다 놓아 폴더째 올리고, 받은 내용이 같다", async () => {
    writeFileSync(big, randomBytes(30 << 20));
    const folder = join(tmp, "올릴 폴더");
    mkdirSync(join(folder, "하위/빈 폴더"), { recursive: true });
    writeFileSync(join(folder, "하위/메모.txt"), "한글 메모");
    writeFileSync(join(folder, "empty"), "");
    symlinkSync(folder, join(folder, "loop"));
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
    const local = join(tmp, "secret.txt");
    const linked = join(tmp, "linked.txt");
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
    const huge = join(tmp, "secret.txt");
    run("truncate", ["-s", "3G", huge]);
    await drop([huge]);
    await click("덮어쓰기", "dialog");
    await waitText(`${files} .transfers`, "MB /");
    await shot("6-transfer");
    await click("취소", `${files} .transfers`);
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
      await click("지우기", `${files} .transfers`);
      assert.deepEqual(readdirSync(small), []);
      await goTo("/etc");
      await drop([join(tmp, "linked.txt")]);
      await waitText("dialog .failures", "권한이 없습니다");
      await click("닫기", "dialog");
      await click("지우기", `${files} .transfers`);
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
    const copy = (value) => run("xclip", ["-selection", "clipboard"], { input: value, stdio: ["pipe", "ignore", "ignore"] });
    const pem = readFileSync(userKeys.rsa, "utf8");
    await click("SSH 키 관리");
    await click("클립보드에서 가져오기", "dialog");
    await type("dialog [name=keyName]", "옮긴 키");
    copy(readFileSync(`${userKeys.rsa}.pub`, "utf8"));
    await click("가져오고 클립보드 비우기", "dialog");
    await waitText("dialog .error", "공개 키가 복사되어 있습니다");
    copy(pem);
    await click("가져오고 클립보드 비우기", "dialog");
    await waitText("dialog .keys", "옮긴 키");
    let left = "";
    try { left = run("timeout", ["2", "xclip", "-selection", "clipboard", "-o"], { stdio: ["ignore", "pipe", "ignore"] }); } catch {}
    assert.equal(left.trim(), "");
    const secretLine = pem.split("\n")[5];
    const stored = run("find", [join(tmp, "data"), "-type", "f"]).trim().split("\n");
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
        platforms: { "linux-x86_64": { url: `http://127.0.0.1:${UPDATE_PORT}/app`, signature } },
      };
    };
    await click("업데이트 확인", "#update");
    await waitText("#update", "(최신)");
    const attempt = async (signature) => {
      offer(signature);
      await closeApp();
      await openApp();
      await waitText("#update", "새 버전 9.9.9");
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

  await test("기준 4: 지문이 바뀐 서버는 막고, 이전 지문을 지워야만 다시 접속된다", async () => {
    await startSshd(hostKeys[1]);
    await hostButton("Ed25519 키", "접속");
    await waitText(".panel:not([hidden]) .banner", "접속을 막았습니다");
    await click("지문 확인");
    await waitText("dialog dl", fingerprint(hostKeys[1]));
    await shot("4-changed-host-key");
    await click("이전 지문 삭제", "dialog");
    await click("지문 저장하고 접속", "dialog");
    await waitScreen("$");
    await shot("2-connected");
    await closeTab(true);
  });
} finally {
  await closeApp().catch(() => {});
  driver?.kill();
  sshd?.kill("SIGKILL");
  fake.close();
  web.close();
  updates.closeAllConnections();
  updates.close();
  try { run("pkill", ["-KILL", "-u", USER]); } catch {}
  try { run("userdel", ["-rf", USER], { stdio: "ignore" }); } catch {}
  rmSync(`/run/screen/S-${USER}`, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length}개 중 ${results.length - failed}개 통과`);
process.exit(failed ? 1 : 0);
