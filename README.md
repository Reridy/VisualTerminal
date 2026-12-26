# VisualTerminal

Ubuntu/Debian 서버에 SSH로 접속하고, 화면으로 편하게 다루기 위한 Windows용 앱.
기능 범위와 진행 상황은 [SPEC.md](SPEC.md)에 있다.

## 설치
1. GitHub의 **Actions** 탭에서 가장 최근에 성공한 `build` 실행을 연다.
2. 아래쪽 **Artifacts**의 `VisualTerminal-windows`를 내려받아 압축을 풀고 설치 파일을 실행한다.

코드 서명이 없어서 Windows SmartScreen 경고가 뜰 수 있다.

터미널 복사는 `Ctrl+Shift+C`, 붙여넣기는 `Ctrl+Shift+V`.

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
npx tauri build --debug --no-bundle
sudo -E env "PATH=$PATH" xvfb-run -a npm run e2e
```
