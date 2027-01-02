import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { api, toAppError, type AppError, type Host, type Screen, type TerminalHandlers } from "./api";
import type { Tab } from "./document-tab";
import { button, confirmDanger, el, notify, showDialog, showMenu } from "./dom";
import { Explorer } from "./explorer";
import { installKey } from "./keys";
import { MonitorPane } from "./monitor-pane";
import { PackagesPane } from "./packages-pane";
import { ScreenPane } from "./screen-pane";

type State = "connecting" | "connected" | "closed";

const STATE_TEXT: Record<State, string> = {
  connecting: "접속 중",
  connected: "접속됨",
  closed: "연결 끊김",
};

export class TerminalTab implements Tab {
  /** 터미널 작업은 저장할 내용이 아니라서 창을 닫을 때 따로 묻지 않는다. */
  readonly unsaved = null;
  readonly tab: HTMLElement;
  readonly panel: HTMLElement;
  private readonly tabButton: HTMLButtonElement;
  private readonly files: Explorer;
  private readonly screens: ScreenPane;
  private readonly monitor = new MonitorPane();
  private readonly packages: PackagesPane;
  private readonly toggles: { button: HTMLButtonElement; pane: HTMLElement }[];
  private readonly tools: HTMLElement;
  private readonly workspace: HTMLElement;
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
  private active = false;
  private pendingInput = "";
  private sending = false;
  /** 지금 누르고 있는 Ctrl+C가 복사인지 */
  private copying = false;

  constructor(
    private host: Host,
    private readonly actions: {
      select: (t: TerminalTab) => void;
      removed: (t: TerminalTab) => void;
      /** 서버 정보가 그사이 수정됐을 수 있어 다시 접속할 때 새로 받는다. */
      currentHost: (id: string) => Host | undefined;
      /** screen 세션을 새 탭으로 열거나, 이미 열린 탭이 있으면 그 탭으로 간다. */
      openScreen: (host: Host, screen: Screen, from: string) => void;
      openFile: (host: Host, path: string) => void;
    },
    /** 있으면 셸 대신 이 screen 세션을 여는 탭이다. */
    readonly screen?: Screen,
    /** 처음 열 때 빌려 쓸, 이미 접속한 탭의 세션 번호 */
    private borrow: string | null = null,
  ) {
    const title = screen ? `${host.name} · ${screen.name}` : host.name;
    this.tabButton = button(title, () => actions.select(this), "tab-name");
    this.tabButton.setAttribute("role", "tab");
    const close = button("×", () => void this.requestClose(), "icon");
    close.setAttribute("aria-label", `${title} 탭 닫기`);
    this.tab = el("div", { className: "tab" }, this.tabButton, close);

    const terminal = el("div", { className: "screen" });
    this.banner.setAttribute("role", "status");
    this.files = new Explorer(host.id, () => this.host.user, (path) => actions.openFile(this.host, path), (on) => this.setWide(on));
    const typeInTerminal = (text: string) => {
      this.term.paste(text);
      this.term.focus();
    };
    this.screens = new ScreenPane((chosen, from) => actions.openScreen(this.host, chosen, from), typeInTerminal);
    this.packages = new PackagesPane(() => this.host.user, typeInTerminal, (on) => {
      const shown = this.toggles?.find((t) => t.pane === this.packages.element);
      shown?.button.classList.toggle("marked", on);
    });
    const toggle = (label: string, pane: HTMLElement) => ({
      button: button(label, () => this.showPane(pane.hidden === true ? pane : null), "toggle"),
      pane,
    });
    this.toggles = [toggle("파일", this.files.element), toggle("screen 세션", this.screens.element),
      toggle("시스템", this.monitor.element), toggle("앱", this.packages.element)];
    this.tools = el(
      "div",
      { className: "tools", hidden: true },
      ...this.toggles.map((t) => t.button),
      button("서버에 SSH 키 등록", () => {
        if (this.sessionId) void installKey(this.sessionId, `${this.host.user}@${this.host.address}`);
      }),
    );
    this.workspace = el("div", { className: "workspace" },
      this.files.element, this.files.splitter, this.screens.element, this.monitor.element,
      this.packages.element, terminal);
    this.panel = el("section", { className: "panel" }, this.banner, this.tools, this.workspace);

    this.showPane(screen ? null : this.files.element);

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
    new ResizeObserver(() => this.fit()).observe(terminal);
    queueMicrotask(() => {
      this.term.open(terminal);
      // xterm보다 먼저 받는다.
      terminal.addEventListener("paste", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.paste(e.clipboardData?.getData("text/plain") ?? "");
      }, true);
      terminal.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openMenu(e);
      }, true);
      this.fit();
      void this.connect();
    });
  }

  /** 터미널을 접고 파일 화면만 넓게 본다. */
  private setWide(on: boolean) {
    this.workspace.classList.toggle("wide", on);
    this.files.widened(on);
    this.fit();
    this.focus();
  }

  private focus() {
    if (this.workspace.classList.contains("wide")) this.files.focus();
    else this.term.focus();
  }

  private showPane(shown: HTMLElement | null) {
    for (const { button, pane } of this.toggles) {
      pane.hidden = pane !== shown;
      button.setAttribute("aria-pressed", String(pane === shown));
    }
    if (shown !== this.files.element && this.workspace.classList.contains("wide")) this.setWide(false);
    this.files.splitter.hidden = this.files.element.hidden;
    if (shown === this.screens.element) void this.screens.refresh();
    this.watchPanes();
    this.fit();
  }

  /** 보고 있을 때만 서버에 상태를 묻는다. */
  private watchPanes() {
    this.monitor.watch(this.active && !this.monitor.element.hidden);
    this.packages.watch(this.active && !this.packages.element.hidden);
  }

  get hostId() {
    return this.host.id;
  }

  get session() {
    return this.sessionId;
  }

  get connected() {
    return this.state === "connected";
  }

  /** 창에 파일을 끌어다 놓았을 때 main.ts가 부른다. */
  dropFiles(paths: string[]) {
    this.showPane(this.files.element);
    void this.files.upload(paths);
  }

  highlightDrop(on: boolean) {
    this.files.element.classList.toggle("dropping", on && this.connected);
  }

  setActive(active: boolean) {
    this.active = active;
    this.watchPanes();
    this.panel.hidden = !active;
    this.tab.classList.toggle("active", active);
    this.tabButton.setAttribute("aria-selected", String(active));
    if (active) {
      this.fit();
      this.focus();
      if (!this.screens.element.hidden) void this.screens.refresh();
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
    // 생성자에서도 불리는데, 그때는 아직 터미널이 열리지 않았다.
    if (this.term.element?.offsetParent) this.fitAddon.fit();
  }

  /**
   * 고른 글자가 있을 때만 Ctrl+C로 복사하고, 없으면 중단 신호를 보낸다(Windows 터미널과 같다).
   * Ctrl+Shift+C / V도 쓸 수 있다.
   */
  private handleShortcut(e: KeyboardEvent) {
    if (e.type !== "keydown" || !e.ctrlKey || e.altKey || e.metaKey) return true;
    if (e.code === "KeyC") {
      // 복사하면 선택이 풀리므로, 키를 누르고 있을 때 이어지는 반복 입력이 중단 신호가 되지 않게 한다.
      if (!e.repeat) this.copying = this.term.hasSelection();
      if (!this.copying && !e.shiftKey) return true;
      e.preventDefault();
      if (!e.repeat) void this.copy();
      return false;
    }
    // xterm이 처리하지 않으면 웹뷰의 기본 붙여넣기가 실행되어 paste 이벤트로 받는다.
    return e.code !== "KeyV";
  }

  private async copy() {
    const text = this.term.getSelection();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this.term.clearSelection();
    } catch (e) {
      await notify("복사하지 못했습니다", `클립보드에 쓰지 못했습니다. (${toAppError(e).message})`);
    }
  }

  private openMenu(e: MouseEvent) {
    this.term.focus();
    showMenu(e.clientX, e.clientY, [
      { label: "복사", hint: "Ctrl+C", disabled: !this.term.hasSelection(), run: () => void this.copy() },
      { label: "붙여넣기", hint: "Ctrl+V", disabled: !this.sessionId, run: () => void this.pasteFromClipboard() },
      null,
      { label: "모두 선택", run: () => this.term.selectAll() },
    ]);
  }

  /** 웹뷰가 클립보드를 읽으면 권한을 물을 수 있어, 메뉴에서는 앱이 대신 읽는다. */
  private async pasteFromClipboard() {
    try {
      await this.paste(await api.readClipboardText());
    } catch (e) {
      await notify("붙여넣지 못했습니다", toAppError(e).message);
    }
  }

  /** 복사한 글에 숨은 제어 문자를 지우고, 여러 줄이면 바로 실행될 수 있으므로 먼저 보여준다. */
  private async paste(copied: string) {
    const text = copied.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    if (!text) return;
    if (text.includes("\n")) {
      const lines = text.replace(/\n$/, "").split("\n").length;
      const ok = await showDialog<boolean>({
        title: lines > 1 ? `${lines}줄을 붙여넣을까요?` : "Enter가 들어 있는 글을 붙여넣을까요?",
        body: [
          el("p", {}, "줄이 바뀔 때마다 명령이 바로 실행될 수 있습니다. 내용을 확인하세요."),
          el("code", { className: "command notes" }, text),
        ],
        confirm: "붙여넣기",
      });
      if (!ok || this.disposed) return;
    }
    this.term.paste(text);
    this.term.focus();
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
    const size: [number, number] = [this.term.cols, this.term.rows];
    const handlers: TerminalHandlers = {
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
        this.screens.detach();
        this.monitor.detach();
        this.packages.detach();
        if (id) void api.disconnect(id);
        if (this.disposed) return;
        this.fail(
          kind === "exited"
            ? this.screen
              ? `screen 세션 '${this.screen.name}'에서 나왔습니다. 세션을 종료하지 않았다면 작업은 서버에서 계속 실행됩니다.`
              : "터미널을 종료했습니다."
            : "서버와의 연결이 끊어졌습니다. 네트워크와 서버 상태를 확인해 주세요.",
        );
      },
    };
    const from = this.borrow;
    this.borrow = null;
    const screen = this.screen?.id ?? null;
    const { sessionId, warning } =
      from && screen
        ? await api.attachScreen({ sessionId: from, screen, size }, handlers)
        : await api.connect({ id: this.host.id, secret, remember, screen, size }, handlers);
    id = sessionId;
    if (this.disposed || closed) {
      void api.disconnect(sessionId);
      return;
    }
    this.sessionId = sessionId;
    this.setState("connected");
    this.files.attach(sessionId);
    this.screens.attach(sessionId);
    this.monitor.attach(sessionId);
    this.packages.attach(sessionId);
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
    const { algorithm, fingerprint, previous, peer } = error.hostKey!;
    return el(
      "dl",
      {},
      el("dt", {}, "서버"),
      el("dd", {}, `${this.host.address}:${this.host.port}`),
      el("dt", {}, "키 종류"),
      el("dd", {}, algorithm),
      ...(previous ? [el("dt", {}, peer === false ? "다른 PC에서 확인한 지문" : "저장된 지문"), el("dd", {}, el("code", {}, previous))] : []),
      el("dt", {}, previous ? "지금 서버의 지문" : "지문"),
      el("dd", {}, el("code", {}, fingerprint)),
    );
  }

  private async confirmHostKey(error: AppError) {
    const same = error.hostKey!.peer === true;
    return showDialog<boolean>({
      title: same ? "이 PC에서 처음 접속하는 서버입니다" : "처음 접속하는 서버입니다",
      body: [
        this.fingerprint(error),
        ...(same ? [el("p", { className: "good" }, "다른 PC에서 확인한 지문과 같습니다.")] : []),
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
        el("p", {}, "이유를 알고 있을 때만 이전 지문을 삭제하세요. 삭제하면 새 지문을 다시 확인합니다. 이 주소에 저장해 둔 비밀번호도 함께 지우므로 다시 입력해야 합니다."),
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
    // screen 탭은 닫아도 세션이 서버에 남으므로 묻지 않는다.
    if (this.state === "connected" && !this.screen) {
      const ok = await confirmDanger(
        `${this.host.name} 접속을 끊을까요?`,
        "이 터미널에서 실행 중인 작업과 파일 전송도 함께 중단됩니다.",
        "접속 끊기",
      );
      if (!ok) return;
    }
    this.disposed = true;
    this.files.dispose();
    this.monitor.dispose();
    this.packages.dispose();
    if (this.sessionId) void api.disconnect(this.sessionId);
    this.sessionId = null;
    this.tab.remove();
    this.panel.remove();
    this.term.dispose();
    this.actions.removed(this);
  }
}
