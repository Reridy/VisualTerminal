import { api, toAppError, type Host } from "./api";
import { button, el } from "./dom";

/** 탭 줄에 놓이는 것. 터미널, 편집기, PC 프로그램으로 연 문서가 있다. */
export interface Tab {
  readonly tab: HTMLElement;
  readonly panel: HTMLElement;
  setActive(active: boolean): void;
  /** 창을 닫으면 사라지는 내용이 있을 때의 이름 */
  readonly unsaved: string | null;
}

export interface DocumentActions {
  select: (t: Tab) => void;
  removed: (t: Tab) => void;
  /** 이 서버에 지금 접속해 있는 탭의 세션. 연 탭을 닫았어도 다시 접속하면 이어서 저장할 수 있다. */
  session: (hostId: string) => string | null;
}

export abstract class DocumentTab implements Tab {
  readonly tab: HTMLElement;
  readonly panel: HTMLElement;
  protected readonly name: string;
  protected readonly message = el("span");
  protected readonly bar = el("div", { className: "tools" });
  private readonly tabButton: HTMLButtonElement;

  constructor(
    readonly host: Host,
    readonly path: string,
    protected readonly actions: DocumentActions,
  ) {
    this.name = path.slice(path.lastIndexOf("/") + 1);
    this.tabButton = button(this.name, () => actions.select(this), "tab-name");
    this.tabButton.setAttribute("role", "tab");
    this.tabButton.title = `${host.name}: ${path}`;
    const close = button("×", () => void this.requestClose(), "icon");
    close.setAttribute("aria-label", `${this.name} 탭 닫기`);
    this.tab = el("div", { className: "tab document" }, this.tabButton, close);
    this.message.setAttribute("role", "status");
    this.panel = el("section", { className: "panel document-panel" }, this.bar);
  }

  abstract readonly unsaved: string | null;
  protected abstract confirmClose(): Promise<boolean>;
  protected focus() {}
  protected dispose() {}

  setActive(active: boolean) {
    this.panel.hidden = !active;
    this.tab.classList.toggle("active", active);
    this.tabButton.setAttribute("aria-selected", String(active));
    if (active) this.focus();
  }

  protected session() {
    const id = this.actions.session(this.host.id);
    if (!id) throw { code: "lost", message: "" };
    return id;
  }

  protected showError(e: unknown) {
    const { code, message } = toAppError(e);
    this.message.textContent = code === "lost"
      ? `${this.host.name}에 접속되어 있지 않습니다. 다시 접속한 뒤 이 탭에서 저장하세요. 고친 내용은 그대로 남아 있습니다.`
      : message;
    this.message.className = "error";
  }

  protected showMessage(text: string) {
    this.message.textContent = text;
    this.message.className = "";
  }

  protected async requestClose() {
    if (!(await this.confirmClose())) return;
    this.dispose();
    this.tab.remove();
    this.panel.remove();
    this.actions.removed(this);
  }
}

export const clock = () => new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });

/** 서버의 파일이 그사이 바뀌었을 때 묻는 말 */
export const OVERWRITE = {
  title: "서버의 파일이 바뀌었습니다",
  message: "편집하는 동안 다른 곳에서 이 파일을 고쳤습니다. 덮어쓰면 그 내용은 사라집니다.",
  confirm: "내 내용으로 덮어쓰기",
};

/** 이름에 따라 앱 안에서 편집할지, PC 프로그램으로 열지 정한다. */
export const opensOutside = (path: string) => api.opensOutside(path.slice(path.lastIndexOf("/") + 1));
