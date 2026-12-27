import { api, toAppError, type FileEntry } from "./api";
import { button, el } from "./dom";
import { baseName, formatDate, formatSize } from "./file-util";

export interface Target {
  path: string;
  entry: FileEntry;
}

/** 방향키로 빠르게 지나가는 파일까지 읽지 않도록 잠시 기다린다. */
const WAIT = 200;

export class PreviewPane {
  readonly element = el("aside", { className: "preview" });
  private readonly body = el("div", { className: "preview-body" });
  private sessionId: string | null = null;
  private shown = "";
  private request = 0;

  constructor() {
    this.element.setAttribute("aria-label", "미리보기");
    this.show(null);
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
  }

  detach() {
    this.sessionId = null;
    this.request++;
  }

  show(target: Target | null) {
    // 목록을 새로 고쳐도 같은 파일이면 다시 받지 않는다.
    const key = target ? `${target.path}\n${target.entry.size}\n${target.entry.modified}` : "";
    if (key === this.shown && this.element.childElementCount) return;
    this.shown = key;
    const request = ++this.request;
    if (!target) {
      this.element.replaceChildren(el("p", { className: "status" }, "파일을 하나 고르면 여기에 미리 보여줍니다."));
      return;
    }
    const { entry, path } = target;
    this.body.replaceChildren();
    this.element.replaceChildren(
      el("h3", {}, baseName(path)),
      el("small", {}, [entry.isDir ? "폴더" : formatSize(entry.size), entry.modified ? formatDate(entry.modified) : ""].filter(Boolean).join(" · ")),
      this.body,
    );
    if (!entry.isDir) setTimeout(() => void this.load(path, request, false), WAIT);
  }

  private async load(path: string, request: number, big: boolean) {
    if (request !== this.request || !this.sessionId) return;
    const say = (text: string) => el("p", { className: "status" }, text);
    this.body.replaceChildren(say("불러오는 중입니다."));
    let nodes: Node[];
    try {
      const p = await api.previewFile(this.sessionId, path, big);
      if (p.kind === "text") {
        nodes = [
          ...(p.partial ? [say("파일이 커서 앞부분만 보여줍니다.")] : []),
          p.text ? el("pre", {}, p.text) : say("빈 파일입니다."),
        ];
      } else if (p.kind === "image") {
        const image = el("img", { alt: baseName(path), src: p.url });
        image.addEventListener("error", () => image.replaceWith(say("사진이 손상되어 보여줄 수 없습니다.")));
        nodes = [image];
      } else if (p.kind === "big") {
        nodes = [say("5 MB보다 큰 사진이라 자동으로 받지 않았습니다."), button("받아서 보기", () => void this.load(path, request, true))];
      } else {
        nodes = [say("미리 볼 수 없는 형식입니다. 더블클릭하면 열 수 있는 프로그램으로 엽니다.")];
      }
    } catch (e) {
      nodes = [say(toAppError(e).message)];
    }
    if (request === this.request) this.body.replaceChildren(...nodes);
  }
}
