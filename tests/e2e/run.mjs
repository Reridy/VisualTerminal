// 실제로 빌드한 앱을 실제 sshd에 붙여 SPEC.md의 조각 1 완료 기준을 확인한다.
// Linux 전용이고 root 권한이 필요하다(시험용 사용자와 SSH 서버를 만든다).
// 실행: npx tauri build --debug --no-bundle && sudo -E xvfb-run -a npm run e2e
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

assert.equal(process.getuid(), 0, "root 권한으로 실행해야 합니다");
assert.ok(existsSync(APP), "먼저 앱을 빌드하세요: npx tauri build --debug --no-bundle");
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
      `AuthorizedKeysFile ${tmp}/authorized_keys`, "StrictModes no", `AllowUsers ${USER}`,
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
  const el = await until(`'${label}' 버튼`, () =>
    js("return [...document.querySelectorAll(arguments[0] + ' button')].find(b => (b.textContent === arguments[1] || b.ariaLabel === arguments[1]) && b.getClientRects().length) ?? null", scope, label));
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

async function addHost({ name, address = "127.0.0.1", port = SSH_PORT, key }) {
  await click("서버 추가", "aside");
  await type("dialog [name=name]", name);
  await type("dialog [name=address]", address);
  await type("dialog [name=port]", String(port));
  await type("dialog [name=user]", USER);
  if (key) {
    await s("POST", `/element/${await find("dialog input[value=key]")}/click`, {});
    await type("dialog [name=keyPath]", key);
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
try {
  try { run("userdel", ["-rf", USER], { stdio: "ignore" }); } catch {}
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

  driver = spawn("WebKitWebDriver", [`--port=${DRIVER_PORT}`], {
    stdio: "ignore",
    env: { ...process.env, XDG_DATA_HOME: join(tmp, "data"), WEBKIT_DISABLE_COMPOSITING_MODE: "1", TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" },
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
  try { run("pkill", ["-KILL", "-u", USER]); } catch {}
  try { run("userdel", ["-rf", USER], { stdio: "ignore" }); } catch {}
  rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length}개 중 ${results.length - failed}개 통과`);
process.exit(failed ? 1 : 0);
