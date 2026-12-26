// GitHub Actions의 release 작업에서만 쓴다. 이미 빌드된 설치 파일에 서명하고 앱이 읽을 latest.json을 만든다.
// 사용: node scripts/release.mjs <설치 파일이 있는 폴더>
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const { version } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const installers = readdirSync(dir).filter((f) => f.endsWith("-setup.exe"));
if (installers.length !== 1 || !installers[0].includes(`_${version}_`)) {
  throw new Error(`${version} 버전 설치 파일이 하나 있어야 합니다: ${installers}`);
}
const [installer] = installers;
const file = join(dir, installer);
execFileSync("npx", ["tauri", "signer", "sign", "--app-version", version, file], { stdio: ["ignore", "ignore", "inherit"] });
const signature = readFileSync(`${file}.sig`, "utf8").trim();

// 앱에 넣은 공개 키와 짝이 맞지 않는 키로 서명해 배포하면 아무도 업데이트하지 못한다. 배포 전에 막는다.
const keyId = (encoded) => {
  const line = Buffer.from(encoded, "base64").toString().split("\n")[1];
  return Buffer.from(line, "base64").subarray(2, 10).toString("hex");
};
if (keyId(signature) !== keyId(process.env.UPDATER_PUBKEY.trim())) {
  throw new Error("TAURI_SIGNING_PRIVATE_KEY와 TAURI_UPDATER_PUBKEY가 서로 짝이 아닙니다.");
}

const notes = readFileSync("CHANGELOG.md", "utf8").split(/^## /m).find((s) => s.startsWith(`${version}\n`));
if (!notes) throw new Error(`CHANGELOG.md에 ${version} 항목이 없습니다.`);
const body = notes.slice(version.length).trim();
writeFileSync(join(dir, "notes.md"), body);
const url = `https://github.com/${process.env.GITHUB_REPOSITORY}/releases/download/v${version}/${installer}`;
writeFileSync(
  join(dir, "latest.json"),
  JSON.stringify({ version, notes: body, pub_date: new Date().toISOString(), platforms: { "windows-x86_64": { url, signature } } }, null, 2),
);
