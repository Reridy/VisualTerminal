// 시험용 앱을 빌드한다. 배포판과 다른 점은 업데이트 주소와 서명 키, 가짜 GitHub 주소뿐이다.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

// Windows에서는 npx를 셸 없이 실행할 수 없어 스크립트를 직접 실행한다.
const tauri = (args, options) => execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", ...args], options);
const dir = "tests/e2e/keys";
mkdirSync(dir, { recursive: true });
for (const name of ["trusted", "attacker"]) {
  if (!existsSync(`${dir}/${name}`)) {
    tauri(["signer", "generate", "--ci", "-p", "", "-w", `${dir}/${name}`], { stdio: "ignore" });
  }
}
const config = {
  plugins: {
    updater: {
      pubkey: readFileSync(`${dir}/trusted.pub`, "utf8").trim(),
      endpoints: ["http://127.0.0.1:22426/latest.json"],
      dangerousInsecureTransportProtocol: true,
    },
  },
};
if (process.platform === "win32") {
  // 드라이버가 앱에 붙을 통로를 연다. 관리자 권한으로 켠 앱에서는 환경 변수로 열 수 없다. 배포판에는 들어가지 않는다.
  const { windows } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).app;
  const wryDefaults = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
  config.app = { windows: [{ ...windows[0], additionalBrowserArgs: `${wryDefaults} --remote-debugging-port=22428` }] };
}
tauri(["build", "--debug", "--no-bundle", "--config", JSON.stringify(config)], {
  stdio: "inherit",
  env: {
    ...process.env,
    VT_GITHUB_CLIENT_ID: "test-client",
    VT_GITHUB_WEB: "http://127.0.0.1:22427",
    VT_GITHUB_API: "http://127.0.0.1:22427/api",
  },
});
