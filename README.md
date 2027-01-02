# VisualTerminal

Ubuntu/Debian 서버에 SSH로 접속하고, 화면으로 편하게 다루기 위한 Windows용 앱.
기능 범위와 진행 상황은 [SPEC.md](SPEC.md)에 있다.

## 설치
[Releases](https://github.com/Reridy/VisualTerminal/releases/latest)에서 `-setup.exe` 파일을 내려받아 실행한다.
다음 버전부터는 앱 왼쪽 아래의 **업데이트** 버튼으로 설치한다.

코드 서명이 없어서 Windows SmartScreen 경고가 뜰 수 있다.

터미널에서 글자를 고르고 `Ctrl+C`를 누르면 복사, `Ctrl+V`는 붙여넣기다. 오른쪽 클릭 메뉴와 `Ctrl+Shift+C`, `Ctrl+Shift+V`도 된다.
고른 글자가 없을 때의 `Ctrl+C`는 실행 중인 명령을 중단한다. `Ctrl+V`를 쓰는 vim의 블록 선택은 `Ctrl+Q`로 한다.
마우스를 직접 쓰는 프로그램(htop, 마우스를 켠 vim 등)에서는 `Shift`를 누른 채 끌어야 글자가 골라진다.

## 여러 PC에서 같은 서버 목록 쓰기
1. GitHub에 목록만 둘 **비공개** 저장소를 만든다.
2. GitHub App을 그 저장소 하나에만 설치한다. 앱에 필요한 권한은 Contents 읽기·쓰기뿐이고, **Enable Device Flow**를 켜야 한다.
3. 앱 왼쪽 아래의 **GitHub로 로그인**을 누르고 동기화 암호를 정한다. 다른 PC에서는 같은 암호를 입력한다.

GitHub App의 Client ID는 `src-tauri/src/github.rs`에 있다. 비밀이 아니다. Client secret과 개인 키는 쓰지 않는다.

## AI 앱에서 서버 보기(MCP)
1. 왼쪽 아래의 **AI 연결**을 열어 켜고, 보여 줄 서버를 고른다. 파일은 추가한 폴더 안에서만 보인다.
2. 같은 창의 **AI 앱에 연결하는 방법**을 따라 Claude Desktop이나 Claude Code에 한 번 등록한다.
3. 서버에 접속해 두고 AI 앱에서 묻는다. 연결할 때마다 VisualTerminal이 허용할지 묻는다.

AI가 읽은 내용은 그 AI 회사로 전송된다. 무엇을 막고 무엇을 막지 못하는지는 [SPEC.md](SPEC.md)의 조각 10에 있다.

## 개발
Node.js 22 이상, Rust, [Tauri 필수 구성 요소](https://v2.tauri.app/start/prerequisites/)가 필요하다.

```bash
npm ci
npm run tauri dev
```

## 시험
단위 시험은 `src-tauri`에서 `cargo test`로 실행한다. 전체 시험은 Linux 전용이며
`vt-e2e`라는 시험용 사용자를 만들고 지우므로 CI나 버려도 되는 환경에서만 실행한다.

```bash
npm run e2e:build
sudo -E env "PATH=$PATH" xvfb-run -a npm run e2e
```

같은 시험을 GitHub Actions의 Windows에서도 한다(`tests/windows/screen.ps1`). 시험과 SSH 서버는 WSL에서, 앱은 Windows에서 돈다.
여기서는 실제 키보드, 마우스, 탐색기, 한글 입력기를 쓰는 시험이 더해진다.
설치 파일과 이름 있는 파이프는 `tests/windows/ai.mjs`, 직전 배포판에서의 업데이트는 `tests/windows/upgrade.mjs`로 확인한다.

## 배포
1. `src-tauri/tauri.conf.json`의 버전을 올리고 `CHANGELOG.md`에 같은 버전 항목을 쓴다.
2. `main`에 합치면 GitHub Actions가 시험, 빌드, 서명, 배포를 한다. 이미 배포한 버전이면 건너뛴다.

처음 한 번은 배포 환경과 서명 키를 등록해야 한다.

1. 저장소 Settings → Environments에서 `release`를 만든다(이미 있으면 연다).
2. **Required reviewers**에 본인을 넣는다. 배포할 때마다 GitHub에서 승인해야 한다.
3. **Deployment branches and tags**를 `main`만 허용하도록 바꾼다.
4. 아래 Secret 두 개를 이 환경의 **Environment secrets**에 넣는다. 저장소 전체의 Secret에 두면 다른 브랜치에서도 읽을 수 있으므로 남겨 두지 않는다.
   Variable은 Settings → Secrets and variables → Actions에 넣는다.

| 종류 | 이름 | 값 |
|---|---|---|
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | 개인 키 파일의 내용 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 개인 키의 암호 |
| Variable | `TAURI_UPDATER_PUBKEY` | `.pub` 파일의 내용 |

개인 키를 잃어버리면 설치된 앱에 더는 업데이트를 보낼 수 없으므로 따로 백업한다.
