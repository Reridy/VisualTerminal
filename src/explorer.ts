import { api } from "./api";
import { button, el } from "./dom";
import { FilePane } from "./file-pane";
import { baseName } from "./file-util";
import { FolderTree } from "./folder-tree";
import { PreviewPane } from "./preview-pane";

/** 옆 칸을 보여줄 수 있는 최소 폭 */
const TREE_ROOM = 560;
const PREVIEW_ROOM = 760;

type Side = "tree" | "preview";
const SETTINGS = "explorer";
const settings: Record<Side | "icons", boolean> = { tree: true, preview: true, icons: false };
try {
  Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS) ?? "{}"));
} catch {
  // 저장된 값이 깨졌으면 기본값을 쓴다.
}
const save = () => localStorage.setItem(SETTINGS, JSON.stringify(settings));

interface FolderTab {
  pane: FilePane;
  tab: HTMLElement;
  name: HTMLButtonElement;
}

/** 폴더 탭 여러 개와, 함께 쓰는 폴더 트리·미리보기·진행 상황 */
export class Explorer {
  readonly element: HTMLElement;
  readonly splitter = el("div", { className: "splitter" });
  private readonly tabBar = el("div", { className: "folder-tabs" });
  private readonly body = el("div", { className: "folder-panes" });
  /** 폴더 탭을 닫아도 진행 중인 작업을 보고 취소할 수 있게 탭 밖에 둔다. */
  private readonly transfers = el("div", { className: "transfers" });
  private readonly tree: FolderTree;
  private readonly preview = new PreviewPane();
  private readonly buttons: Record<Side | "icons" | "wide", HTMLButtonElement>;
  private readonly tabs: FolderTab[] = [];
  private active!: FolderTab;
  private favorites = new Set<string>();
  private sessionId: string | null = null;
  private wide = false;

  constructor(
    private readonly hostId: string,
    private readonly user: () => string,
    private readonly openFile: (path: string) => void,
    /** 터미널을 접거나 다시 보여준다. */
    private readonly setWide: (on: boolean) => void,
  ) {
    this.tree = new FolderTree(hostId, {
      go: (path) => void this.active.pane.go(path),
      openTab: (path) => this.addTab(path),
    });
    const side = (name: Side, label: string) =>
      button(label, () => {
        const shown = !(name === "tree" ? this.tree : this.preview).element.hidden;
        settings[name] = !shown;
        save();
        if (!shown && this.element.clientWidth < (name === "tree" ? TREE_ROOM : PREVIEW_ROOM)) this.setWide(true);
        this.layout();
      }, "toggle");
    this.buttons = {
      tree: side("tree", "트리"),
      preview: side("preview", "미리보기"),
      icons: button("아이콘", () => {
        settings.icons = !settings.icons;
        save();
        this.layout();
      }, "toggle"),
      wide: button("넓게", () => this.setWide(!this.wide), "toggle"),
    };
    this.buttons.icons.title = "아이콘으로 보기";
    this.buttons.wide.title = "터미널을 접고 파일 화면을 넓게 쓰기";
    const add = button("+", () => this.addTab(this.active.pane.location), "icon");
    add.setAttribute("aria-label", "새 폴더 탭");
    add.title = "새 폴더 탭 (Ctrl+T)";
    this.element = el("div", { className: "explorer" },
      el("div", { className: "explorer-bar" }, this.tabBar, add, el("span", { className: "view-buttons" }, ...Object.values(this.buttons))),
      el("div", { className: "explorer-body" }, this.tree.element, this.body, this.preview.element),
      this.transfers,
    );
    this.element.addEventListener("keydown", (e) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.code === "KeyT") this.addTab(this.active.pane.location);
      else if (e.code === "KeyW") this.closeTab(this.active);
      else return;
      e.preventDefault();
    });

    // Windows에서 가운데 단추를 누르면 자동 스크롤이 시작되는 것을 막는다.
    this.element.addEventListener("mousedown", (e) => {
      if (e.button === 1) e.preventDefault();
    });

    this.splitter.addEventListener("pointerdown", (e) => {
      this.splitter.setPointerCapture(e.pointerId);
      const start = e.clientX - this.element.offsetWidth;
      const move = (m: PointerEvent) => (this.element.style.width = `${m.clientX - start}px`);
      this.splitter.addEventListener("pointermove", move);
      this.splitter.addEventListener("lostpointercapture", () => this.splitter.removeEventListener("pointermove", move), { once: true });
    });
    window.addEventListener("favorites", this.onFavorites);
    void this.loadFavorites();
    this.addTab(null);
    new ResizeObserver(() => this.layout()).observe(this.element);
  }

  dispose() {
    window.removeEventListener("favorites", this.onFavorites);
    this.tree.dispose();
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
    this.preview.attach(sessionId);
    for (const { pane } of this.tabs) pane.attach(sessionId);
    if (!this.tree.element.hidden) void this.tree.attach(sessionId);
  }

  detach() {
    this.sessionId = null;
    this.preview.detach();
    this.tree.detach();
    for (const { pane } of this.tabs) pane.detach();
  }

  upload(paths: string[]) {
    return this.active.pane.upload(paths);
  }

  focus() {
    this.active.pane.focus();
  }

  /** 터미널을 접었는지 TerminalTab이 알려준다. */
  widened(on: boolean) {
    this.wide = on;
    this.layout();
  }

  private readonly onFavorites = (e: Event) => {
    if ((e as CustomEvent<string>).detail === this.hostId) void this.loadFavorites();
  };

  private async loadFavorites() {
    this.favorites = new Set(await api.listFavorites(this.hostId).catch(() => []));
    for (const { pane } of this.tabs) pane.updateStar();
  }

  private addTab(path: string | null) {
    const before = this.active;
    const pane = new FilePane({
      hostId: this.hostId,
      user: this.user,
      transfers: this.transfers,
      openFile: this.openFile,
      openTab: (p) => this.addTab(p),
      isFavorite: (p) => this.favorites.has(p),
      listed: (entries) => {
        this.tree.listed(pane.location, entries);
        this.rename(tab);
      },
      viewed: () => {
        if (this.active === tab) this.follow();
      },
      changed: (dirs) => {
        this.tree.reload(dirs);
        for (const other of this.tabs) if (other !== tab && (!dirs || dirs.includes(other.pane.location))) void other.pane.refresh();
      },
    }, path ?? "", before?.pane.hiddenShown ?? false);
    const name = button("홈", () => this.select(tab), "tab-name");
    const close = button("×", () => this.closeTab(tab), "icon");
    close.setAttribute("aria-label", "폴더 탭 닫기");
    const tab: FolderTab = { pane, name, tab: el("div", { className: "folder-tab" }, name, close) };
    tab.tab.addEventListener("auxclick", (e) => {
      if (e.button === 1) this.closeTab(tab);
    });
    this.tabs.splice(before ? this.tabs.indexOf(before) + 1 : 0, 0, tab);
    if (before) before.tab.after(tab.tab);
    else this.tabBar.append(tab.tab);
    this.body.append(pane.element);
    this.select(tab);
    pane.updateButtons();
    if (this.sessionId) pane.attach(this.sessionId);
    if (before) pane.focus();
  }

  private closeTab(tab: FolderTab) {
    if (this.tabs.length === 1) return;
    const at = this.tabs.indexOf(tab);
    if (at < 0) return;
    this.tabs.splice(at, 1);
    tab.pane.detach();
    tab.pane.element.remove();
    tab.tab.remove();
    this.select(this.active === tab ? this.tabs[Math.min(at, this.tabs.length - 1)] : this.active);
    this.focus();
  }

  private select(tab: FolderTab) {
    this.active = tab;
    for (const t of this.tabs) {
      t.pane.element.hidden = t !== tab;
      t.tab.classList.toggle("active", t === tab);
      t.name.setAttribute("aria-pressed", String(t === tab));
    }
    this.tabBar.classList.toggle("single", this.tabs.length === 1);
    this.layout();
  }

  private rename({ pane, name }: FolderTab) {
    name.textContent = baseName(pane.location) || "/";
    name.title = name.dataset.drop = pane.location;
  }

  /** 트리와 미리보기를 지금 보는 폴더와 고른 파일에 맞춘다. */
  private follow() {
    const { pane } = this.active;
    this.tree.element.classList.toggle("no-dot", !pane.hiddenShown);
    this.tree.mark(pane.location);
    if (!this.preview.element.hidden) this.preview.show(pane.single);
  }

  private layout() {
    const width = this.element.clientWidth;
    const wasHidden = this.tree.element.hidden;
    this.tree.element.hidden = !settings.tree || width < TREE_ROOM;
    this.preview.element.hidden = !settings.preview || width < PREVIEW_ROOM;
    if (wasHidden && !this.tree.element.hidden && this.sessionId) void this.tree.attach(this.sessionId);
    const pressed = {
      tree: !this.tree.element.hidden, preview: !this.preview.element.hidden, icons: settings.icons, wide: this.wide,
    };
    for (const [key, on] of Object.entries(pressed)) {
      this.buttons[key as keyof typeof pressed].setAttribute("aria-pressed", String(on));
    }
    for (const { pane } of this.tabs) pane.setIcons(settings.icons);
    this.follow();
  }
}
