import { api, toAppError } from "./api";
import { DocumentTab, OVERWRITE, clock } from "./document-tab";
import { button, confirmDanger, el } from "./dom";

/** Word나 한글처럼 PC에 설치된 프로그램으로 연 문서. 저장하면 서버에 올린다. */
export class ExternalTab extends DocumentTab {
  private id: string | null = null;
  /** PC에서 저장했지만 아직 서버에 올리지 못했다. */
  private pending = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly reopen = button("다시 열기", () => void this.show());
  private readonly upload = button("지금 올리기", () => void this.sync());

  constructor(...args: ConstructorParameters<typeof DocumentTab>) {
    super(...args);
    this.bar.remove();
    this.panel.append(el("div", { className: "editor-empty" },
      el("h2", {}, this.name),
      el("p", {}, "PC에 설치된 프로그램으로 열었습니다. 그 프로그램에서 저장하면 서버에 자동으로 올립니다."),
      el("code", {}, `${this.host.name}: ${this.path}`),
      this.message,
      el("div", { className: "row buttons" }, this.reopen, this.upload, button("편집 끝내기", () => void this.requestClose())),
      el("small", {}, "'제한된 보기'나 '읽기 전용'으로 열리면 프로그램에서 '편집 사용'을 누르세요. 편집이 끝날 때까지 이 탭을 닫지 마세요."),
    ));
    void this.open();
  }

  get unsaved() {
    return this.id ? this.name : null;
  }

  private async open() {
    this.showMessage("서버에서 받는 중입니다.");
    this.reopen.disabled = this.upload.disabled = true;
    try {
      this.id = await api.openExternal(this.session(), this.path, () => void this.sync());
      this.showMessage("아직 고친 내용이 없습니다.");
      this.upload.disabled = false;
    } catch (e) {
      this.showError(e);
    }
    this.reopen.disabled = false;
  }

  private async show() {
    if (!this.id) return this.open();
    try {
      await api.showExternal(this.id);
    } catch (e) {
      this.showError(e);
    }
  }

  /** 올리는 중에 또 저장해도 순서대로 하나씩 올린다. */
  private sync() {
    const result = this.queue.then(() => this.syncOnce());
    this.queue = result;
    return result;
  }

  private async syncOnce(overwrite = false): Promise<void> {
    if (!this.id) return;
    this.setPending(true);
    try {
      this.showMessage("서버에 올리는 중입니다.");
      const uploaded = await api.syncExternal(this.id, this.session(), overwrite);
      this.setPending(false);
      this.showMessage(uploaded ? `${clock()} 서버에 저장됨` : "서버와 내용이 같습니다.");
    } catch (e) {
      if (toAppError(e).code === "changed") {
        this.actions.select(this);
        if (await confirmDanger(OVERWRITE.title, OVERWRITE.message, OVERWRITE.confirm)) return this.syncOnce(true);
      }
      this.showError(e);
    }
  }

  private setPending(pending: boolean) {
    this.pending = pending;
    this.tab.classList.toggle("unsaved", pending);
  }

  protected async confirmClose() {
    if (!this.id) return true;
    await this.sync();
    return !!(await confirmDanger(
      `'${this.name}' 편집을 끝낼까요?`,
      this.pending
        ? "마지막으로 저장한 내용을 서버에 올리지 못했습니다. 끝내면 그 내용이 사라집니다."
        : "끝낸 뒤에는 PC 프로그램에서 저장해도 서버에 올라가지 않습니다. 프로그램에서 먼저 저장했는지 확인하세요.",
      "편집 끝내기",
    ));
  }

  protected override dispose() {
    if (this.id) void api.closeExternal(this.id);
    this.id = null;
  }
}
