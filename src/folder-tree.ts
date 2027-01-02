import { api, toAppError, type FileEntry } from "./api";
import { button, el, showMenu } from "./dom";
import { baseName, join } from "./file-util";

const order = new Intl.Collator("ko", { numeric: true });

interface TreeNode {
  path: string;
  item: HTMLElement;
  toggle: HTMLButtonElement;
  name: HTMLButtonElement;
  list: HTMLElement;
  /** 펼친 적이 있을 때만 채운다. */
  children: Map<string, TreeNode> | null;
}

/** 즐겨찾기와 폴더 트리. 폴더는 펼칠 때 읽는다. */
export class FolderTree {
  readonly element: HTMLElement;
  private readonly favorites = el("ul");
  private readonly roots = el("ul");
  private readonly all = new Set<TreeNode>();
  private sessionId: string | null = null;
  private current = "";

  constructor(
    private readonly hostId: string,
    private readonly actions: { go: (path: string) => void; openTab: (path: string) => void },
  ) {
    this.element = el("nav", { className: "tree" },
      el("h3", {}, "즐겨찾기"), this.favorites, el("h3", {}, "폴더"), this.roots);
    this.element.setAttribute("aria-label", "폴더 트리");
    window.addEventListener("favorites", this.onFavorites);
    void this.loadFavorites();
  }

  dispose() {
    window.removeEventListener("favorites", this.onFavorites);
  }

  async attach(sessionId: string) {
    this.sessionId = sessionId;
    if (this.all.size) return this.reload(null);
    try {
      const home = (await api.listFiles(sessionId, null)).path;
      if (this.all.size) return;
      const nodes = [this.node(home, "홈"), ...(home === "/" ? [] : [this.node("/", "/ (서버 전체)")])];
      this.roots.replaceChildren(...nodes.map((n) => n.item));
      this.mark(this.current);
      void this.expand(nodes[0]);
    } catch {
      // 같은 폴더를 읽는 파일 목록이 이유를 보여준다.
    }
  }

  detach() {
    this.sessionId = null;
  }

  /** 지금 보고 있는 폴더를 표시한다. */
  mark(path: string) {
    this.current = path;
    for (const b of this.element.querySelectorAll<HTMLElement>("[data-drop]")) {
      const on = b.dataset.drop === path;
      b.classList.toggle("current", on);
      if (on) b.setAttribute("aria-current", "true");
      else b.removeAttribute("aria-current");
    }
  }

  /** 파일 목록이 방금 읽은 내용으로 맞춘다. */
  listed(path: string, entries: FileEntry[]) {
    for (const n of [...this.all]) if (n.path === path && n.children) this.fill(n, entries);
  }

  /** null이면 펼친 적이 있는 폴더를 모두 다시 읽는다. */
  reload(paths: string[] | null) {
    for (const n of [...this.all]) if (n.children && (!paths || paths.includes(n.path))) void this.load(n);
  }

  private readonly onFavorites = (e: Event) => {
    if ((e as CustomEvent<string>).detail === this.hostId) void this.loadFavorites();
  };

  private async loadFavorites() {
    const paths = await api.listFavorites(this.hostId).catch(() => []);
    this.favorites.replaceChildren(...paths.map((path) => {
      const b = this.link(path, baseName(path) || "/");
      b.addEventListener("contextmenu", (e) => showMenu(e.clientX, e.clientY, [
        { label: "새 탭에서 열기", run: () => this.actions.openTab(path) },
        { label: "즐겨찾기에서 빼기", run: () => void setFavorite(this.hostId, path, false) },
      ]));
      return el("li", {}, b);
    }));
    if (!paths.length) this.favorites.append(el("li", {}, el("small", {}, "폴더를 연 뒤 주소 옆의 ☆를 누르세요.")));
    this.mark(this.current);
  }

  private link(path: string, label: string) {
    const b = button(label, () => this.actions.go(path), "name dir");
    b.dataset.drop = path;
    b.title = path;
    b.addEventListener("auxclick", (e) => {
      if (e.button === 1) this.actions.openTab(path);
    });
    return b;
  }

  private node(path: string, label: string): TreeNode {
    const toggle = button("", () => void (n.item.ariaExpanded === "true" ? this.collapse(n) : this.expand(n)), "twist");
    const name = this.link(path, label);
    const list = el("ul", { hidden: true });
    const n: TreeNode = { path, toggle, name, list, item: el("li", {}, el("div", {}, toggle, name), list), children: null };
    n.item.setAttribute("aria-expanded", "false");
    n.item.classList.toggle("dot", label.startsWith("."));
    toggle.setAttribute("aria-label", `${label} 펼치기`);
    name.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") void this.expand(n);
      else if (e.key === "ArrowLeft") this.collapse(n);
    });
    name.addEventListener("contextmenu", (e) => showMenu(e.clientX, e.clientY, [
      { label: "새 탭에서 열기", run: () => this.actions.openTab(path) },
      { label: "즐겨찾기에 추가", run: () => void setFavorite(this.hostId, path, true) },
    ]));
    this.all.add(n);
    return n;
  }

  private collapse(n: TreeNode) {
    n.item.setAttribute("aria-expanded", "false");
    n.list.hidden = true;
  }

  private async expand(n: TreeNode) {
    n.item.setAttribute("aria-expanded", "true");
    n.list.hidden = false;
    if (!n.children) await this.load(n);
  }

  private async load(n: TreeNode) {
    if (!this.sessionId) return;
    if (!n.children) n.list.replaceChildren(el("li", {}, el("small", {}, "불러오는 중")));
    try {
      this.fill(n, (await api.listFiles(this.sessionId, n.path)).entries);
    } catch (e) {
      this.fill(n, []);
      n.children = null;
      n.list.replaceChildren(el("li", {}, el("small", {}, toAppError(e).message)));
    }
  }

  private fill(n: TreeNode, entries: FileEntry[]) {
    const old = n.children ?? new Map<string, TreeNode>();
    const names = entries.filter((e) => e.isDir && e.usable).map((e) => e.name).sort(order.compare);
    n.children = new Map(names.map((name) => [name, old.get(name) ?? this.node(join(n.path, name), name)]));
    for (const [name, child] of old) if (!n.children.has(name)) this.forget(child);
    n.list.replaceChildren(...[...n.children.values()].map((c) => c.item));
    // 하위 폴더가 없으면 펼치는 단추를 흐리게 둔다.
    n.item.classList.toggle("leaf", !names.length);
    this.mark(this.current);
  }

  private forget(n: TreeNode) {
    this.all.delete(n);
    n.children?.forEach((c) => this.forget(c));
  }
}

/** 같은 서버를 보는 모든 탭에 알린다. */
export async function setFavorite(hostId: string, path: string, on: boolean) {
  await api.setFavorite(hostId, path, on);
  window.dispatchEvent(new CustomEvent("favorites", { detail: hostId }));
}
