import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { api, toAppError, type AppError, type Host } from "./api";
import { button, confirmDanger, el, notify, showDialog } from "./dom";
import { FilePane } from "./file-pane";
import { installKey } from "./keys";

type State = "connecting" | "connected" | "closed";

const STATE_TEXT: Record<State, string> = {
  connecting: "접속 중",
  connected: "접속됨",
  closed: "연결 끊김",
};

export class TerminalTab {
  readonly tab: HTMLElement;
  readonly panel: HTMLElement;
  private readonly tabButton: HTMLButtonElement;
  private readonly files = new FilePane();
  private readonly tools: HTMLElement;
  private readonly banner = el("div", { className: "banner", hidden: true });
  private readonly term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "D2Coding", "Malgun Gothic", "Noto Sans Mono CJK KR", monospace',
    fontSize: 14,
    scrollback: 10000,
    cursorBlink: true,
    theme: {
      background: "#14171c",
      foreground: "#e6e8eb",
      cursor: "#f08a4b",
      selectionBackground: "#3d4a5c",
    },
  });
  private readonly fitAddon = new FitAddon();
  private state: State = "connecting";
  private sessionId: string | null = null;
  private disposed = false;
  private pendingInput = "";
  private sending = false;

  constructor(
    private host: Host,
    private readonly actions: {
      select: (t: TerminalTab) => void;
      removed: (t: TerminalTab) => void;
      /** 서버 정보가 그사이 수정됐을 수 있어 다시 접속할 때 새로 받는다. */
      currentHost: (id: string) => Host | undefined;
    },
  ) {
    this.tabButton = button(host.name, () => actions.select(this), "tab-name");
    this.tabButton.setAttribute("role", "tab");
    const close = button("×", () => void this.requestClose(), "icon");
    close.setAttribute("aria-label", `${host.name} 탭 닫기`);
    this.tab = el("div", { className: "tab" }, this.tabButton, close);

    const screen = el("div", { className: "screen" });
    this.banner.setAttribute("role", "status");
    const toggleFiles = button("파일", () => this.toggleFiles(toggleFiles), "toggle");
    this.tools = el(
      "div",
      { className: "tools", hidden: true },
      toggleFiles,
      button("서버에 SSH 키 등록", () => {
        if (this.sessionId) void installKey(this.sessionId, `${this.host.user}@${this.host.address}`);
      }),
    );
    this.setFilesOpen(toggleFiles, true);
    const workspace = el("div", { className: "workspace" }, this.files.element, this.files.splitter, screen);
    this.panel = el("section", { className: "panel" }, this.banner, this.tools, workspace);

    this.term.loadAddon(this.fitAddon);
    this.term.onData((data) => {
      if (!this.sessionId) return;
      this.pendingInput += data;
      if (!this.sending) void this.sendInput();
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.sessionId) void api.resize(this.sessionId, cols, rows);
    });
    this.term.attachCustomKeyEventHandler((e) => this.handleShortcut(e));
    new ResizeObserver(() => this.fit()).observe(screen);
    queueMicrotask(() => {
      this.term.open(screen);
      this.fit();
      void this.connect();
    });
  }

  private toggleFiles(toggle: HTMLButtonElement) {
    this.setFilesOpen(toggle, this.files.element.hidden === true);
    this.fit();
  }

  private setFilesOpen(toggle: HTMLButtonElement, open: boolean) {
    this.files.element.hidden = this.files.splitter.hidden = !open;
    toggle.setAttribute("aria-pressed", String(open));
  }

  get connected() {
    return this.state === "connected";
  }

  /** 창에 파일을 끌어다 놓았을 때 main.ts가 부른다. */
  dropFiles(paths: string[]) {
    void this.files.upload(paths);
  }

  highlightDrop(on: boolean) {
    this.files.element.classList.toggle("dropping", on && this.connected);
  }

  setActive(active: boolean) {
    this.panel.hidden = !active;
    this.tab.classList.toggle("active", active);
    this.tabButton.setAttribute("aria-selected", String(active));
    if (active) {
      this.fit();
      this.term.focus();
    }
  }

  /** 한 번에 하나씩 보내서 빠르게 입력해도 글자 순서가 바뀌지 않게 한다. */
  private async sendInput() {
    this.sending = true;
    while (this.pendingInput && this.sessionId) {
      const data = this.pendingInput;
      this.pendingInput = "";
      await api.write(this.sessionId, data).catch(() => {});
    }
    this.pendingInput = "";
    this.sending = false;
  }

  private fit() {
    if (!this.panel.hidden && this.term.element) this.fitAddon.fit();
  }

  /** Ctrl+C는 터미널의 중단 신호라서, 복사·붙여넣기는 Ctrl+Shift+C / V를 쓴다. */
  private handleShortcut(e: KeyboardEvent) {
    if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
    if (e.code === "KeyC") {
      e.preventDefault();
      if (this.term.hasSelection()) void navigator.clipboard.writeText(this.term.getSelection());
      return false;
    }
    // 브라우저의 기본 붙여넣기가 실행되면 xterm이 paste 이벤트로 받는다.
    return e.code !== "KeyV";
  }

  private setState(state: State, message = "", ...actions: HTMLButtonElement[]) {
    this.state = state;
    this.tab.dataset.state = state;
    this.tabButton.title = `${this.host.user}@${this.host.address} · ${STATE_TEXT[state]}`;
    this.banner.hidden = !message;
    this.banner.classList.toggle("problem", state === "closed");
    this.tools.hidden = state !== "connected";
    this.banner.replaceChildren(el("span", {}, message), ...actions);
    this.fit();
  }

  /** 비밀번호나 지문 확인이 필요하면 물어보고, 답을 얻어 다시 시도한다. */
  private async connect() {
    this.host = this.actions.currentHost(this.host.id) ?? this.host;
    let secret: string | null = null;
    let remember = false;
    for (;;) {
      this.setState("connecting", `${this.host.user}@${this.host.address}에 접속하는 중입니다.`);
      try {
        await this.open(secret, remember);
        return;
      } catch (e) {
        if (this.disposed) return;
        const error = toAppError(e);
        if (error.code === "host_key_unknown") {
          if (await this.confirmHostKey(error)) continue;
          return this.fail("서버 지문을 확인하지 않아 접속을 취소했습니다.");
        }
        if (["password_required", "passphrase_required", "auth_failed", "passphrase_wrong"].includes(error.code)) {
          const answer = await this.askSecret(error);
          if (answer) {
            ({ secret, remember } = answer);
            continue;
          }
          const failed = error.code === "auth_failed" || error.code === "passphrase_wrong";
          return this.fail(failed ? error.message : "로그인을 취소했습니다.");
        }
        return this.fail(error.message, error);
      }
    }
  }

  private async open(secret: string | null, remember: boolean) {
    // 접속 결과보다 화면 출력이 먼저 도착할 수 있어, 세션 번호를 알기 전까지는 양만 세어 둔다.
    let id: string | null = null;
    let unreported = 0;
    let closed = false;
    const { sessionId, warning } = await api.connect(
      { id: this.host.id, secret, remember, size: [this.term.cols, this.term.rows] },
      {
        data: (bytes) =>
          this.term.write(bytes, () => {
            unreported += bytes.length;
            if (id && unreported >= 32 * 1024) {
              void api.seen(id, unreported);
              unreported = 0;
            }
          }),
        closed: ({ kind }) => {
          closed = true;
          this.sessionId = null;
          this.files.detach();
          if (id) void api.disconnect(id);
          if (this.disposed) return;
          this.fail(
            kind === "exited"
              ? "터미널을 종료했습니다."
              : "서버와의 연결이 끊어졌습니다. 네트워크와 서버 상태를 확인해 주세요.",
          );
        },
      },
    );
    id = sessionId;
    if (this.disposed || closed) {
      void api.disconnect(sessionId);
      return;
    }
    this.sessionId = sessionId;
    this.setState("connected");
    this.files.attach(sessionId);
    // 접속하는 동안 창 크기가 바뀌었을 수 있다.
    void api.resize(sessionId, this.term.cols, this.term.rows);
    if (!this.panel.hidden) this.term.focus();
    if (warning) void notify("비밀번호를 저장하지 못했습니다", warning);
  }

  private fail(message: string, error?: AppError) {
    const retry = button("다시 접속", () => void this.connect());
    if (error?.code === "host_key_changed") {
      const review = button("지문 확인", () => void this.reviewChangedKey(error));
      this.setState("closed", message, review);
    } else {
      this.setState("closed", message, retry);
    }
  }

  private fingerprint(error: AppError) {
    return el(
      "dl",
      {},
      el("dt", {}, "서버"),
      el("dd", {}, `${this.host.address}:${this.host.port}`),
      el("dt", {}, "키 종류"),
      el("dd", {}, error.hostKey!.algorithm),
      el("dt", {}, "지문"),
      el("dd", {}, el("code", {}, error.hostKey!.fingerprint)),
    );
  }

  private async confirmHostKey(error: AppError) {
    return showDialog<boolean>({
      title: "처음 접속하는 서버입니다",
      body: [
        this.fingerprint(error),
        el("p", {}, "이 지문은 서버의 신분증입니다. 확인하면 저장해 두고, 다음에 지문이 달라지면 접속을 막습니다."),
        el("p", {}, "서버를 직접 볼 수 있다면 서버에서 아래 명령을 실행해 같은 지문이 있는지 비교하세요."),
        el("code", { className: "command" }, "for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done"),
      ],
      confirm: "지문 저장하고 접속",
      submit: async () => {
        await api.trustHostKey(this.host.id, error.hostKey!.key);
        return true;
      },
    });
  }

  private async reviewChangedKey(error: AppError) {
    const forgot = await showDialog<boolean>({
      title: "서버 지문이 바뀌었습니다",
      body: [
        this.fingerprint(error),
        el("p", {}, "서버를 다시 설치했거나 주소를 다른 서버가 쓰게 된 경우에 바뀝니다. 그런 일이 없었다면 누군가 서버인 척하고 있을 수 있으니 접속하지 마세요."),
        el("p", {}, "이유를 알고 있을 때만 이전 지문을 삭제하세요. 삭제하면 새 지문을 다시 확인합니다."),
      ],
      confirm: "이전 지문 삭제",
      danger: true,
      submit: async () => {
        await api.forgetHostKey(this.host.id);
        return true;
      },
    });
    if (forgot) void this.connect();
  }

  private async askSecret(error: AppError) {
    const isKey = error.code.startsWith("passphrase");
    const label = isKey ? "SSH 키 암호" : "비밀번호";
    const secret = el("input", { type: "password", name: "secret", required: true, autocomplete: "off" });
    const remember = el("input", { type: "checkbox", name: "remember" });
    const retry = error.code === "auth_failed" || error.code === "passphrase_wrong";
    return showDialog<{ secret: string; remember: boolean }>({
      title: `${this.host.name} 로그인`,
      body: [
        ...(retry ? [el("p", { className: "error" }, error.message)] : []),
        el("label", { className: "field" }, el("span", {}, `${this.host.user}의 ${label}`), secret),
        el("label", { className: "choice" }, remember, `이 PC에 ${label} 저장`),
        el("small", {}, "Windows 자격 증명 관리자에 암호화해 보관합니다. 같은 Windows 계정에서 실행된 악성 프로그램은 읽을 수 있습니다."),
      ],
      confirm: "접속",
      submit: () => ({ secret: secret.value, remember: remember.checked }),
    });
  }

  private async requestClose() {
    if (this.state === "connected") {
      const ok = await confirmDanger(
        `${this.host.name} 접속을 끊을까요?`,
        "이 터미널에서 실행 중인 작업과 파일 전송도 함께 중단됩니다.",
        "접속 끊기",
      );
      if (!ok) return;
    }
    this.disposed = true;
    if (this.sessionId) void api.disconnect(this.sessionId);
    this.sessionId = null;
    this.tab.remove();
    this.panel.remove();
    this.term.dispose();
    this.actions.removed(this);
  }
}
