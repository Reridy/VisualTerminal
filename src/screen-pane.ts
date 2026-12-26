import { api, toAppError, type Screen } from "./api";
import { button, el, showDialog } from "./dom";

const INSTALL = "sudo apt install screen";
const STATE_TEXT: Record<Screen["state"], string> = {
  attached: "열려 있음",
  detached: "뒤에서 실행 중",
  dead: "비정상 종료됨",
};

export class ScreenPane {
  readonly element: HTMLElement;
  private readonly list = el("ul", { className: "screens" });
  private readonly message = el("p", { className: "status" });
  private readonly create = button("새 세션", () => void this.createNew(), "primary");
  private sessionId: string | null = null;
  private request = 0;

  constructor(
    private readonly open: (screen: Screen, from: string) => void,
    private readonly typeInTerminal: (text: string) => void,
  ) {
    this.message.setAttribute("role", "status");
    this.element = el("section", { className: "screen-pane" },
      el("p", {}, "screen 세션 안에서 실행한 작업은 앱을 끄거나 인터넷이 끊겨도 서버에서 계속 실행됩니다."),
      el("div", { className: "row buttons" }, this.create, button("새로 고침", () => void this.refresh())),
      this.message,
      this.list,
      el("dl", { className: "hints" },
        el("dt", {}, "Ctrl+A, D"), el("dd", {}, "세션을 남겨 두고 나오기"),
        el("dt", {}, "Ctrl+A, ["), el("dd", {}, "지나간 화면 보기 (방향키로 이동, Esc로 끝내기)"),
        el("dt", {}, "exit"), el("dd", {}, "세션 끝내기"),
      ),
    );
    this.element.setAttribute("aria-label", "screen 세션");
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
    if (!this.element.hidden) void this.refresh();
  }

  detach() {
    this.sessionId = null;
    this.request++;
    this.create.disabled = true;
    this.list.replaceChildren();
    this.message.textContent = "접속하면 세션 목록이 나타납니다.";
  }

  async refresh() {
    if (!this.sessionId) return;
    const request = ++this.request;
    try {
      const { installed, screens } = await api.listScreens(this.sessionId);
      if (request !== this.request) return;
      this.create.disabled = !installed;
      this.message.textContent = !installed ? "" : screens.length ? `${screens.length}개` : "세션이 없습니다.";
      this.list.replaceChildren(...(installed ? screens.map((s) => this.row(s)) : [this.installGuide()]));
    } catch (e) {
      if (request === this.request) this.message.textContent = toAppError(e).message;
    }
  }

  private installGuide() {
    return el("li", {},
      el("strong", {}, "이 서버에는 screen이 없습니다"),
      el("span", {}, "아래 명령으로 설치하세요. 관리자 비밀번호가 필요해서 앱이 대신 설치하지 않습니다."),
      el("code", { className: "command" }, INSTALL),
      el("div", { className: "row buttons" }, button("터미널에 입력하기", () => this.typeInTerminal(INSTALL))),
      el("small", {}, "입력된 명령을 확인하고 터미널에서 Enter를 누르세요. 설치가 끝나면 '새로 고침'을 누르세요."),
    );
  }

  private row(screen: Screen) {
    const dead = screen.state === "dead";
    const openIt = () => {
      if (this.sessionId) this.open(screen, this.sessionId);
    };
    const row = el("li", {},
      el("strong", {}, screen.name),
      el("small", {}, STATE_TEXT[screen.state]),
      el("div", { className: "row buttons" },
        ...(dead ? [] : [button("열기", openIt, "connect")]),
        button(dead ? "기록 지우기" : "종료", () => void this.quit(screen)),
      ),
    );
    row.dataset.state = screen.state;
    if (!dead) row.addEventListener("dblclick", openIt);
    return row;
  }

  private async createNew() {
    const { sessionId } = this;
    if (!sessionId) return;
    const name = el("input", { name: "screenName", required: true, autocomplete: "off", spellcheck: false, placeholder: "예: backup" });
    const created = await showDialog<Screen>({
      title: "새 screen 세션",
      body: [
        el("label", { className: "field" }, el("span", {}, "이름"), name, el("small", {}, "글자, 숫자, - _ . 를 쓸 수 있습니다.")),
      ],
      confirm: "만들고 열기",
      submit: () => api.createScreen(sessionId, name.value),
    });
    if (!created) return;
    void this.refresh();
    this.open(created, sessionId);
  }

  private async quit(screen: Screen) {
    const { sessionId } = this;
    if (!sessionId) return;
    const dead = screen.state === "dead";
    const command = dead ? `screen -wipe '${screen.id}'` : await api.quitScreenCommand(screen.id);
    const done = await showDialog<boolean>({
      title: dead ? `'${screen.name}' 기록을 지울까요?` : `'${screen.name}' 세션을 종료할까요?`,
      body: [
        el("p", {}, dead
          ? "이미 멈춘 세션의 흔적만 지웁니다."
          : "이 세션에서 실행 중인 작업이 모두 바로 종료됩니다. 저장하지 않은 내용은 사라집니다."),
        el("span", {}, "서버에서 실행할 명령어"),
        el("code", { className: "command" }, command),
      ],
      confirm: dead ? "기록 지우기" : "세션 종료",
      danger: true,
      submit: async () => {
        await api.quitScreen(sessionId, screen.id);
        return true;
      },
    });
    if (done) await this.refresh();
  }
}
