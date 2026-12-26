import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel } from "@codemirror/search";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { api, toAppError, type AppError, type RemoteDocument } from "./api";
import { DocumentTab, OVERWRITE, clock } from "./document-tab";
import { button, confirmDanger, el, notify, showDialog } from "./dom";

const PHRASES = {
  Find: "찾기", Replace: "바꾸기", next: "다음", previous: "이전", all: "모두 선택",
  "match case": "대소문자 구분", regexp: "정규식", "by word": "단어 단위",
  replace: "바꾸기", "replace all": "모두 바꾸기", close: "닫기",
  "Go to line": "줄 번호로 이동", go: "이동",
};

/** 글자 파일을 앱 안에서 편집하는 탭 */
export class EditorTab extends DocumentTab {
  private readonly save = button("저장", () => void this.store(), "primary");
  private readonly info = el("small");
  private readonly body = el("div", { className: "editor" });
  private readonly language = new Compartment();
  private view: EditorView | null = null;
  private document: RemoteDocument | null = null;
  /** 서버에 있는 것과 같은 내용 */
  private stored: Text | null = null;
  private admin = false;
  private saving = false;

  constructor(...args: ConstructorParameters<typeof DocumentTab>) {
    super(...args);
    this.save.title = "Ctrl+S";
    this.save.disabled = true;
    this.bar.append(this.save, button("찾기·바꾸기", () => this.view && openSearchPanel(this.view)), this.message);
    this.panel.append(this.body, el("div", { className: "editor-info" }, el("code", {}, this.path), this.info));
    void this.load(false);
  }

  get unsaved() {
    return this.view && !this.view.state.doc.eq(this.stored!) ? this.name : null;
  }

  protected override focus() {
    this.view?.focus();
  }

  protected override dispose() {
    this.view?.destroy();
  }

  private async load(admin: boolean): Promise<void> {
    this.body.replaceChildren();
    this.showMessage("불러오는 중입니다.");
    try {
      const doc = await api.openDocument(this.session(), this.path, admin);
      this.admin = admin;
      this.show(doc);
    } catch (e) {
      const error = toAppError(e);
      if (error.code === "locked" && (await this.askAdmin("관리자 권한으로 열기", "열기", []))) return this.load(true);
      this.showMessage("");
      const denied = error.code === "denied" || error.code === "locked";
      this.body.replaceChildren(el("div", { className: "editor-empty" },
        el("p", {}, denied ? "이 파일은 접속한 사용자의 권한으로 읽을 수 없습니다."
          : error.code === "lost" ? `${this.host.name}에 접속되어 있지 않습니다. 다시 접속한 뒤 시도하세요.`
          : error.message),
        denied
          ? button("관리자 권한으로 열기", () => void this.load(true))
          : button("다시 시도", () => void this.load(admin))));
    }
  }

  private show(doc: RemoteDocument) {
    this.document = doc;
    this.view = new EditorView({
      parent: this.body,
      state: EditorState.create({
        doc: doc.text,
        extensions: [
          keymap.of([{ key: "Mod-s", run: () => (void this.store(), true) }, indentWithTab]),
          basicSetup,
          oneDark,
          EditorState.phrases.of(PHRASES),
          this.language.of([]),
          EditorView.updateListener.of((u) => u.docChanged && this.updateState()),
        ],
      }),
    });
    this.stored = this.view.state.doc;
    this.showMessage("");
    this.updateState();
    if (!this.panel.hidden) this.view.focus();
    const found = LanguageDescription.matchFilename(languages, this.name)
      ?? (/\.(conf|cfg|ini|env|service|timer|socket)$|^\.\w+rc$/.test(this.name)
        ? LanguageDescription.matchLanguageName(languages, this.name.endsWith("rc") ? "shell" : "properties files")
        : null);
    // 색 입히기는 편의 기능이라 실패해도 편집에는 지장이 없다.
    found?.load().then((support) => this.view?.dispatch({ effects: this.language.reconfigure(support) }), () => {});
  }

  private updateState() {
    const changed = this.unsaved !== null;
    this.tab.classList.toggle("unsaved", changed);
    this.save.disabled = !changed || this.saving;
    const { encoding, lineEnd } = this.document!;
    this.info.textContent = [
      this.admin ? "관리자 권한" : "",
      encoding,
      lineEnd === "mixed" ? "줄바꿈이 섞여 있어 저장하면 LF로 통일됩니다" : lineEnd,
      changed ? "저장 안 됨" : "",
    ].filter(Boolean).join(" · ");
  }

  private async store() {
    if (this.saving || this.unsaved === null) return;
    this.saving = true;
    this.save.disabled = true;
    this.showMessage("저장하는 중입니다.");
    try {
      const saved = await this.attempt();
      this.showMessage(saved ?? "");
    } catch (e) {
      this.showError(e);
    } finally {
      this.saving = false;
      this.updateState();
    }
  }

  /** 필요한 확인을 받아 가며 저장한다. 사용자가 그만두면 null */
  private async attempt(): Promise<string | null> {
    const doc = this.document!;
    let version: string | null = doc.version;
    let skipCheck = false;
    let confirmed = false;
    for (;;) {
      if (this.admin && !confirmed) {
        if (!(await this.confirmAdminSave())) return null;
        confirmed = true;
      }
      // 저장하는 동안에도 입력할 수 있으므로 보낸 내용을 따로 기억한다.
      const sent: Text = this.view!.state.doc;
      try {
        const saved = await api.saveDocument({
          sessionId: this.session(), path: doc.path, text: sent.toString(), encoding: doc.encoding,
          lineEnd: doc.lineEnd, version, admin: this.admin, skipCheck,
        });
        doc.version = saved.version;
        if (doc.lineEnd === "mixed") doc.lineEnd = "LF";
        this.stored = sent;
        return `${clock()} 저장됨${saved.backup ? ` · 원본 백업: ${saved.backup}` : ""}`;
      } catch (e) {
        const error = toAppError(e);
        if (error.code === "denied" && !this.admin) {
          this.admin = true;
          if (await this.confirmAdminSave()) {
            confirmed = true;
            continue;
          }
          this.admin = false;
          return null;
        }
        if (error.code === "locked") {
          confirmed = false;
        } else if (error.code === "changed") {
          if (!(await confirmDanger(OVERWRITE.title, OVERWRITE.message, OVERWRITE.confirm))) return null;
          version = null;
        } else if (error.code === "check") {
          if (!(await this.confirmBroken(error))) return null;
          skipCheck = true;
        } else {
          throw e;
        }
      }
    }
  }

  private confirmAdminSave() {
    return this.askAdmin("관리자 권한으로 저장할까요?", "저장", [
      el("p", {}, "시스템 파일을 잘못 고치면 서버 접속이나 부팅이 안 될 수 있습니다. 저장하기 전에 원본을 백업합니다."),
      el("code", { className: "command" }, this.document!.path),
      el("small", {}, "백업 위치: /var/backups/visualterminal"),
    ]);
  }

  /** sudo 비밀번호를 아직 확인하지 않았을 때만 입력 칸을 보여준다. */
  private async askAdmin(title: string, confirm: string, notes: Node[]) {
    const session = this.session();
    const unlocked = await api.adminUnlocked(session);
    if (unlocked && !notes.length) return true;
    const password = el("input", { type: "password", name: "sudo", autocomplete: "off" });
    return showDialog<boolean>({
      title,
      body: [
        ...notes,
        ...(unlocked ? [] : [
          el("label", { className: "field" }, el("span", {}, `${this.host.user}의 sudo 비밀번호`), password),
          el("small", {}, "저장하지 않고, 접속해 있는 동안 최대 15분만 앱의 메모리에 둡니다. 비밀번호 없이 sudo를 쓰는 서버면 비워 두세요."),
        ]),
      ],
      confirm,
      submit: async () => {
        if (!unlocked) await api.unlockAdmin(session, password.value);
        return true;
      },
    });
  }

  private confirmBroken(error: AppError) {
    return showDialog<boolean>({
      title: "설정에 문제가 있습니다",
      body: [
        el("p", {}, "서버의 검사 도구가 아래 문제를 찾아 아직 저장하지 않았습니다. 그대로 저장하면 서버 접속이나 부팅이 안 될 수 있습니다."),
        el("code", { className: "command notes" }, error.message),
      ],
      confirm: "그래도 저장",
      danger: true,
    });
  }

  protected async confirmClose() {
    if (this.saving) {
      await notify("저장하는 중입니다", "저장이 끝난 뒤 닫아 주세요.");
      return false;
    }
    if (this.unsaved === null) return true;
    return !!(await confirmDanger(`'${this.name}'을(를) 저장하지 않고 닫을까요?`, "고친 내용이 사라집니다.", "저장하지 않고 닫기"));
  }
}
