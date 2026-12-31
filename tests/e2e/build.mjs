// 시험용 앱을 빌드한다. 배포판과 다른 점은 업데이트 주소와 서명 키, 가짜 GitHub 주소뿐이다.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

const dir = "tests/e2e/keys";
mkdirSync(dir, { recursive: true });
for (const name of ["trusted", "attacker"]) {
  if (!existsSync(`${dir}/${name}`)) {
    execFileSync("npx", ["tauri", "signer", "generate", "--ci", "-p", "", "-w", `${dir}/${name}`], { stdio: "ignore" });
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
execFileSync("npx", ["tauri", "build", "--debug", "--no-bundle", "--config", JSON.stringify(config)], {
  stdio: "inherit",
  env: {
    ...process.env,
    VT_GITHUB_CLIENT_ID: "test-client",
    VT_GITHUB_WEB: "http://127.0.0.1:22427",
    VT_GITHUB_API: "http://127.0.0.1:22427/api",
  },
});
