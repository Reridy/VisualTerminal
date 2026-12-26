import { api, toAppError } from "./api";
import { button, el, showDialog } from "./dom";

const RECHECK_MS = 6 * 60 * 60 * 1000;

/** 켤 때와 6시간마다 새 버전을 확인한다. 설치는 사용자가 눌러야만 시작한다. */
export function startUpdates(root: HTMLElement, hasConnections: () => boolean, unsaved: () => string[]) {
  const text = el("span");
  /** 새 버전을 찾았을 때만 채운다. */
  let install: (() => void) | null = null;
  const action = button("업데이트 확인", () => (install ? install() : void check(true)));
  root.setAttribute("role", "status");
  root.append(text, action);

  const check = async (manual: boolean) => {
    action.disabled = true;
    try {
      const { current, supported, available } = await api.checkUpdate();
      text.textContent = `버전 ${current}`;
      action.hidden = !supported;
      root.classList.toggle("available", !!available);
      if (available) {
        text.textContent = `새 버전 ${available.version}`;
        action.textContent = "업데이트";
        install = () => void openInstall(available.version, available.notes);
      } else if (manual) {
        text.textContent = `버전 ${current} (최신)`;
      }
    } catch (e) {
      // 인터넷이 없을 수 있으니 저절로 확인할 때는 조용히 넘어간다.
      if (manual) text.textContent = toAppError(e).message;
    } finally {
      action.disabled = false;
    }
  };

  const openInstall = (version: string, notes: string) => {
    const progress = el("progress", { max: 100, value: 0, hidden: true });
    return showDialog({
      title: `${version} 버전으로 업데이트`,
      body: [
        ...(notes ? [el("p", { className: "notes" }, notes)] : []),
        el("p", {}, "내려받아 서명을 확인한 뒤 설치하고, 앱을 다시 시작합니다."),
        ...(hasConnections()
          ? [el("p", { className: "error" }, "열려 있는 접속이 모두 끊깁니다. 실행 중인 작업과 파일 전송을 먼저 확인하세요.")]
          : []),
        progress,
      ],
      confirm: "업데이트하고 다시 시작",
      submit: async () => {
        const names = unsaved();
        if (names.length) throw new Error(`편집 중인 문서를 먼저 저장하고 탭을 닫아 주세요: ${names.join(", ")}`);
        progress.hidden = false;
        try {
          await api.installUpdate((percent) => (progress.value = percent));
        } catch (e) {
          progress.hidden = true;
          throw e;
        }
      },
    });
  };

  void check(false);
  setInterval(() => void check(false), RECHECK_MS);
}
