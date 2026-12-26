import { open } from "@tauri-apps/plugin-dialog";
import { api, toAppError, type Direction, type FileEntry, type Outcome, type Policy, type Progress } from "./api";
import { button, el, notify, showDialog, showMenu, type MenuItem } from "./dom";
import { askPolicy, confirmErase, reportFailures, showProperties, showTrash } from "./file-dialogs";
import { describe, formatDate, formatSize, join, localNow, parent, paths, quote } from "./file-util";

type SortKey = "name" | "size" | "modified";

const nameOrder = new Intl.Collator("ko", { numeric: true });

interface Clip {
  hostId: string;
  dir: string;
  names: string[];
  moving: boolean;
}
/** 같은 서버의 다른 탭에도 붙여넣을 수 있게 모든 탭이 함께 쓴다. */
let clip: Clip | null = null;

const HIDDEN = /(^|\/)\./;
/** 이만큼 움직여야 클릭이 아니라 끌기로 본다. */
const DRAG_START = 6;

export class FilePane {
  readonly element: HTMLElement;
  readonly splitter = el("div", { className: "splitter" });
  private readonly pathInput = el("input", { name: "path", spellcheck: false, autocomplete: "off" });
  private readonly rows = el("tbody");
  private readonly message = el("p", { className: "status" });
  private readonly command = el("code");
  private readonly transfers = el("div", { className: "transfers" });
  private readonly showHidden = el("input", { type: "checkbox", name: "showHidden" });
  private readonly searchInput = el("input", { name: "search", type: "search", placeholder: "이 폴더 아래에서 이름 찾기", autocomplete: "off", spellcheck: false });
  private readonly list: HTMLElement;
  private readonly back = button("←", () => this.travel(-1), "square");
  private readonly forward = button("→", () => this.travel(1), "square");
  private readonly up = button("↑", () => void this.go(parent(this.path)), "square");
  private readonly openButton = button("열기", () => this.openSelected());
  private readonly renameButton = button("이름 변경", () => void this.rename());
  private readonly needAny: HTMLButtonElement[];
  private readonly headers: Record<SortKey, HTMLButtonElement>;

  private sessionId: string | null = null;
  private path = "";
  private entries: FileEntry[] = [];
  private selected = new Set<string>();
  /** Shift로 넓히는 선택의 시작과, 방향키가 있는 곳 */
  private anchor = "";
  private cursor = "";
  private history: string[] = [];
  private at = -1;
  /** 검색 결과를 보고 있을 때만 채운다. 이때 항목의 이름은 path에서부터의 경로다. */
  private found: { query: string; partial: boolean } | null = null;
  private sort: { key: SortKey; ascending: boolean } = { key: "name", ascending: true };
  /** 늦게 온 이전 폴더의 응답이 지금 화면을 덮지 않게 한다. */
  private request = 0;

  constructor(
    private readonly hostId: string,
    private readonly openFile: (path: string) => void,
  ) {
    this.message.setAttribute("role", "status");
    this.pathInput.setAttribute("aria-label", "현재 폴더");
    const refresh = button("⟳", () => void this.refresh(), "square");
    const names: [HTMLElement, string, string][] = [
      [this.back, "뒤로", "Alt+←"], [this.forward, "앞으로", "Alt+→"], [this.up, "상위 폴더", "Backspace"], [refresh, "새로 고침", "F5"],
    ];
    for (const [node, label, shortcut] of names) {
      node.setAttribute("aria-label", label);
      node.title = `${label} (${shortcut})`;
    }
    const pathForm = el("form", { className: "path" }, this.back, this.forward, this.up, this.pathInput, refresh);
    pathForm.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.go(this.pathInput.value);
    });
    this.searchInput.setAttribute("aria-label", "파일 이름 검색");
    const searchForm = el("form", { className: "search" }, this.searchInput, el("button", { type: "submit" }, "검색"));
    searchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (this.searchInput.value.trim()) void this.search(this.searchInput.value.trim());
      else void this.go(this.path);
    });

    this.needAny = [
      button("다운로드", () => void this.download()),
      button("삭제", () => void this.trash()),
    ];
    this.showHidden.addEventListener("change", () => {
      this.selected.clear();
      this.render();
    });
    const toolbar = el("div", { className: "file-tools" },
      this.openButton,
      button("파일 올리기", () => void this.pickUpload(false)),
      button("폴더 올리기", () => void this.pickUpload(true)),
      this.needAny[0],
      button("새 파일", () => void this.makeFile()),
      button("새 폴더", () => void this.makeDir()),
      this.renameButton,
      this.needAny[1],
      button("휴지통", () => void this.openTrash()),
      el("label", { className: "choice" }, this.showHidden, "숨김 파일"),
    );

    this.headers = {
      name: button("이름", () => this.sortBy("name")),
      size: button("크기", () => this.sortBy("size")),
      modified: button("수정 날짜", () => this.sortBy("modified")),
    };
    const head = el("thead", {}, el("tr", {}, ...Object.values(this.headers).map((b) => el("th", {}, b))));
    this.list = el("div", { className: "list", tabIndex: 0 }, el("table", {}, head, this.rows));
    this.list.setAttribute("aria-label", "파일 목록");
    this.list.addEventListener("keydown", (e) => {
      if (this.handleKey(e)) e.preventDefault();
    });
    this.list.addEventListener("contextmenu", (e) => this.openMenu(e));
    this.list.addEventListener("pointerdown", (e) => this.startDrag(e));
    this.element = el("section", { className: "files" },
      pathForm,
      searchForm,
      toolbar,
      this.list,
      this.message,
      this.transfers,
      el("div", { className: "shown-command" }, el("small", {}, "같은 일을 하는 명령어"), this.command),
    );
    this.element.setAttribute("aria-label", "서버 파일");
    // 마우스 옆면의 뒤로·앞으로 단추
    this.element.addEventListener("mouseup", (e) => {
      if (e.button === 3) this.travel(-1);
      if (e.button === 4) this.travel(1);
    });

    this.splitter.addEventListener("pointerdown", (e) => {
      this.splitter.setPointerCapture(e.pointerId);
      const start = e.clientX - this.element.offsetWidth;
      const move = (m: PointerEvent) => (this.element.style.width = `${m.clientX - start}px`);
      this.splitter.addEventListener("pointermove", move);
      this.splitter.addEventListener("lostpointercapture", () => this.splitter.removeEventListener("pointermove", move), { once: true });
    });
    this.updateButtons();
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
    void this.go(this.path || null);
  }

  detach() {
    this.sessionId = null;
    this.request++;
  }

  private refresh() {
    return this.found ? this.search(this.found.query) : this.go(this.path || null, false);
  }

  private travel(step: number) {
    const path = this.history[this.at + step];
    if (path !== undefined) void this.go(path, false, step);
  }

  /** record: 지나온 길에 새로 적는다. step: 뒤로·앞으로 갈 때만, 성공하면 그만큼 자리를 옮긴다. */
  private async go(path: string | null, record = true, step = 0) {
    if (!this.sessionId) return;
    const request = ++this.request;
    this.message.textContent = "불러오는 중입니다.";
    try {
      const listing = await api.listFiles(this.sessionId, path);
      if (request !== this.request) return;
      if (listing.path !== this.path || this.found) this.selected.clear();
      this.at += step;
      if (record && listing.path !== this.history[this.at]) {
        this.history.splice(++this.at, Infinity, listing.path);
      }
      this.found = null;
      this.searchInput.value = "";
      this.path = listing.path;
      this.entries = listing.entries;
      this.showCommand(`ls -la ${quote(this.path)}`);
      this.render();
    } catch (e) {
      if (request !== this.request) return;
      this.message.textContent = toAppError(e).message;
    }
    this.pathInput.value = this.path;
  }

  private async search(query: string) {
    if (!this.sessionId) return;
    const request = ++this.request;
    this.message.textContent = "찾는 중입니다. 폴더가 크면 15초까지 걸립니다.";
    try {
      const { entries, partial } = await api.searchFiles(this.sessionId, this.path, query);
      if (request !== this.request) return;
      this.found = { query, partial };
      this.entries = entries;
      this.selected.clear();
      this.showCommand(`find ${quote(this.path)} -iname ${quote(`*${query}*`)}`);
      this.render();
    } catch (e) {
      if (request === this.request) this.message.textContent = toAppError(e).message;
    }
  }

  private showCommand(text: string) {
    this.command.textContent = text;
  }

  private sortBy(key: SortKey) {
    this.sort = { key, ascending: this.sort.key === key ? !this.sort.ascending : true };
    this.render();
  }

  private visible() {
    const { key, ascending } = this.sort;
    const compare = (a: FileEntry, b: FileEntry) =>
      (key === "name" ? 0 : (a[key] ?? 0) - (b[key] ?? 0)) || nameOrder.compare(a.name, b.name);
    return this.entries
      .filter((e) => this.showHidden.checked || !HIDDEN.test(e.name))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || (ascending ? 1 : -1) * compare(a, b));
  }

  private render() {
    const shown = this.visible();
    const names = new Set(shown.map((e) => e.name));
    for (const name of this.selected) if (!names.has(name)) this.selected.delete(name);
    for (const [key, b] of Object.entries(this.headers)) {
      const active = key === this.sort.key;
      b.dataset.order = active ? (this.sort.ascending ? "▲" : "▼") : "";
      b.parentElement?.setAttribute("aria-sort", active ? (this.sort.ascending ? "ascending" : "descending") : "none");
    }
    this.rows.replaceChildren(...shown.map((e) => this.row(e, shown)));
    const hidden = this.entries.length - shown.length;
    const empty = this.found ? "찾은 파일이 없습니다" : "빈 폴더입니다. 파일을 끌어다 놓으면 올라갑니다.";
    this.message.textContent = [
      this.found ? `'${this.found.query}' 검색` : "",
      shown.length ? `${shown.length}개` : empty,
      hidden ? `숨김 ${hidden}개` : "",
      this.found?.partial ? "너무 많거나 오래 걸려 일부만 찾았습니다" : "",
    ].filter(Boolean).join(" · ");
    this.updateSelection();
  }

  private row(entry: FileEntry, shown: FileEntry[]) {
    const kind = entry.isDir ? "dir" : "file";
    const name = el("button", { type: "button", tabIndex: -1, className: `name ${kind}` }, entry.name);
    if (entry.isLink) name.classList.add("link");
    const row = el("tr", {},
      el("td", {}, name),
      el("td", {}, entry.isDir ? "" : formatSize(entry.size)),
      el("td", {}, entry.modified ? formatDate(entry.modified) : ""),
    );
    row.dataset.name = entry.name;
    if (!entry.usable) {
      name.disabled = true;
      row.title = "이름의 글자 형식(인코딩)을 읽을 수 없어 터미널에서만 다룰 수 있습니다.";
      return row;
    }
    row.title = entry.isLink ? `${entry.name} (링크)` : entry.name;
    row.dataset.dir = entry.isDir ? "yes" : "";
    row.classList.toggle("cut", this.isCut(entry.name));
    row.addEventListener("click", (e) => {
      this.list.focus({ preventScroll: true });
      if (e.shiftKey && this.anchor) return this.selectRange(entry.name, shown);
      if (e.ctrlKey) {
        if (!this.selected.delete(entry.name)) this.selected.add(entry.name);
      } else {
        this.selected = new Set([entry.name]);
      }
      this.anchor = this.cursor = entry.name;
      this.updateSelection();
    });
    row.addEventListener("dblclick", () => this.openEntry(entry));
    return row;
  }

  private selectRange(to: string, shown = this.visible()) {
    const [a, b] = [this.anchor, to].map((n) => shown.findIndex((x) => x.name === n));
    if (a < 0 || b < 0) return;
    const range = shown.slice(Math.min(a, b), Math.max(a, b) + 1);
    this.selected = new Set(range.filter((x) => x.usable).map((x) => x.name));
    this.cursor = to;
    this.updateSelection();
  }

  private moveCursor(step: number, extend: boolean) {
    const shown = this.visible().filter((e) => e.usable);
    if (!shown.length) return;
    const at = shown.findIndex((e) => e.name === this.cursor);
    const next = shown[at < 0 ? 0 : Math.max(0, Math.min(shown.length - 1, at + step))].name;
    if (extend && this.anchor) {
      this.selectRange(next);
    } else {
      this.selected = new Set([next]);
      this.anchor = this.cursor = next;
      this.updateSelection();
    }
    this.rowOf(next)?.scrollIntoView({ block: "nearest" });
  }

  private rowOf(name: string) {
    return [...this.rows.rows].find((r) => r.dataset.name === name);
  }

  /** 처리한 단축키면 true. 한글 입력 상태에서도 듣도록 글자가 아니라 자판 위치(code)로 본다. */
  private handleKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey && !e.altKey && !e.shiftKey) {
      const run = {
        KeyA: () => this.selectAll(),
        KeyC: () => this.copy(false),
        KeyX: () => this.copy(true),
        KeyV: () => void this.paste(),
        KeyF: () => this.searchInput.select(),
      }[e.code];
      run?.();
      return !!run;
    }
    if (e.altKey) {
      if (e.key === "ArrowLeft") return this.travel(-1), true;
      if (e.key === "ArrowRight") return this.travel(1), true;
      if (e.key === "Enter") return void this.properties(), true;
      return false;
    }
    const page = Math.max(1, Math.floor(this.list.clientHeight / 30) - 1);
    const run = {
      F2: () => void this.rename(),
      F5: () => void this.refresh(),
      Delete: () => void (e.shiftKey ? this.erase() : this.trash()),
      Enter: () => this.openSelected(),
      Backspace: () => void this.go(parent(this.path)),
      ArrowDown: () => this.moveCursor(1, e.shiftKey),
      ArrowUp: () => this.moveCursor(-1, e.shiftKey),
      PageDown: () => this.moveCursor(page, e.shiftKey),
      PageUp: () => this.moveCursor(-page, e.shiftKey),
      Home: () => this.moveCursor(-Infinity, e.shiftKey),
      End: () => this.moveCursor(Infinity, e.shiftKey),
    }[e.key];
    run?.();
    return !!run;
  }

  private selectAll() {
    this.selected = new Set(this.visible().filter((e) => e.usable).map((e) => e.name));
    this.updateSelection();
  }

  private openMenu(e: MouseEvent) {
    e.preventDefault();
    if (!this.sessionId) return;
    this.list.focus({ preventScroll: true });
    const name = (e.target as Element).closest("tr")?.dataset.name;
    const usable = name !== undefined && this.entries.some((x) => x.name === name && x.usable);
    if (usable && !this.selected.has(name)) {
      this.selected = new Set([name]);
      this.anchor = this.cursor = name;
      this.updateSelection();
    }
    const many = this.selected.size > 1;
    const paste: MenuItem = { label: "붙여넣기", hint: "Ctrl+V", disabled: !clip, run: () => void this.paste() };
    const items: (MenuItem | null)[] = this.found && usable ? [
      { label: "열기", hint: "Enter", disabled: many, run: () => this.openSelected() },
      { label: "파일 위치로 이동", disabled: many, run: () => void this.reveal(name) },
      { label: "속성", hint: "Alt+Enter", disabled: many, run: () => void this.properties() },
    ] : usable ? [
      { label: "열기", hint: "Enter", disabled: many, run: () => this.openSelected() },
      { label: "다운로드", run: () => void this.download() },
      null,
      { label: "잘라내기", hint: "Ctrl+X", run: () => this.copy(true) },
      { label: "복사", hint: "Ctrl+C", run: () => this.copy(false) },
      paste,
      null,
      { label: "이름 변경", hint: "F2", disabled: many, run: () => void this.rename() },
      { label: "휴지통으로 이동", hint: "Delete", run: () => void this.trash() },
      { label: "영구 삭제", hint: "Shift+Delete", run: () => void this.erase() },
      null,
      { label: "속성", hint: "Alt+Enter", disabled: many, run: () => void this.properties() },
    ] : [
      { label: "새로 고침", hint: "F5", run: () => void this.refresh() },
      ...(this.found ? [] : [
        paste,
        null,
        { label: "새 파일", run: () => void this.makeFile() },
        { label: "새 폴더", run: () => void this.makeDir() },
        { label: "파일 올리기", run: () => void this.pickUpload(false) },
        { label: "폴더 올리기", run: () => void this.pickUpload(true) },
        null,
        { label: "휴지통 열기", run: () => void this.openTrash() },
        { label: "이 폴더의 속성", run: () => void this.properties(this.path) },
      ]),
    ];
    showMenu(e.clientX, e.clientY, items);
  }

  /** 검색 결과에서 그 파일이 있는 폴더로 간다. */
  private async reveal(name: string) {
    const path = join(this.path, name);
    await this.go(parent(path));
    const own = path.slice(path.lastIndexOf("/") + 1);
    if (HIDDEN.test(own) && !this.showHidden.checked) {
      this.showHidden.checked = true;
      this.render();
    }
    this.selected = new Set([own]);
    this.anchor = this.cursor = own;
    this.updateSelection();
    this.rowOf(own)?.scrollIntoView({ block: "center" });
  }

  /**
   * 끌어서 폴더로 옮긴다. Ctrl을 누른 채 놓으면 복사한다.
   * PC의 파일을 창에 끌어다 놓는 기능과 브라우저의 끌기 기능은 함께 쓸 수 없어 직접 만들었다.
   */
  private startDrag(down: PointerEvent) {
    const name = (down.target as Element).closest("tr")?.dataset.name;
    const usable = this.entries.some((e) => e.name === name && e.usable);
    if (down.button !== 0 || name === undefined || !usable || this.found) return;
    let label: HTMLElement | null = null;
    let target: HTMLElement | null = null;
    const names = () => [...this.selected];
    const destination = () =>
      !target ? null : target === this.up ? parent(this.path) : join(this.path, target.dataset.name!);

    const move = (e: PointerEvent) => {
      if (!label) {
        if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < DRAG_START) return;
        if (!this.selected.has(name)) {
          this.selected = new Set([name]);
          this.anchor = this.cursor = name;
          this.updateSelection();
        }
        label = el("div", { className: "drag-label" });
        document.body.append(label);
        this.list.setPointerCapture(down.pointerId);
      }
      target?.classList.remove("drop-target");
      const over = document.elementFromPoint(e.clientX, e.clientY);
      const row = over?.closest<HTMLElement>("tr[data-dir=yes]");
      target = over === this.up && this.path !== "/" ? this.up
        : row && this.rows.contains(row) && !this.selected.has(row.dataset.name!) ? row : null;
      target?.classList.add("drop-target");
      label.textContent = `${describe(names())}${target ? (e.ctrlKey ? " 복사" : " 이동") : ""}`;
      label.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 12}px)`;
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("keydown", escape, true);
      target?.classList.remove("drop-target");
      label?.remove();
    };
    const up = (e: PointerEvent) => {
      const to = label && destination();
      if (label) {
        // 놓을 때 생기는 클릭이 선택을 바꾸지 않게 한다.
        const swallow = (c: Event) => c.stopPropagation();
        window.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => window.removeEventListener("click", swallow, true));
      }
      stop();
      if (to) void this.place({ hostId: this.hostId, dir: this.path, names: names(), moving: !e.ctrlKey }, to);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      stop();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("keydown", escape, true);
  }

  private isCut(name: string) {
    return !!clip?.moving && clip.hostId === this.hostId && clip.dir === this.path && !this.found && clip.names.includes(name);
  }

  private copy(moving: boolean) {
    if (!this.selected.size || this.found) return;
    clip = { hostId: this.hostId, dir: this.path, names: [...this.selected], moving };
    this.render();
    this.note(`${clip.names.length}개를 ${moving ? "잘라냈습니다" : "복사했습니다"}. 원하는 폴더에서 붙여넣으세요.`);
  }

  private async paste() {
    if (!clip) return this.note("복사하거나 잘라낸 파일이 없습니다.");
    if (this.found) return;
    if (clip.hostId !== this.hostId) {
      await notify("붙여넣지 못했습니다", "다른 서버에서 복사한 파일입니다. 서버 사이의 복사는 아직 할 수 없으니, 다운로드한 뒤 올려 주세요.");
      return;
    }
    const pasted = clip;
    if ((await this.place(pasted, this.path)) && pasted.moving && clip === pasted) clip = null;
  }

  /** 서버 안에서 복사하거나 옮긴다. 다 끝났으면 true */
  private async place({ dir, names, moving }: Clip, to: string) {
    const { sessionId } = this;
    if (!sessionId || (moving && dir === to)) return false;
    const verb = moving ? "옮기기" : "복사";
    let done = false;
    try {
      let policy: Policy = "keepBoth";
      if (dir !== to) {
        const conflicts = await api.transferConflicts(sessionId, "upload", to, names);
        const answer = conflicts.length ? await askPolicy(conflicts) : policy;
        if (!answer) return false;
        policy = answer;
      }
      const outcome = await this.runJob(names, verb, 500, (transferId, show) =>
        api.pasteFiles({ sessionId, transferId, from: dir, names, to, moving, policy }, ({ done, total, name }) =>
          show(null, total > 1 ? `${name} ${verb} 중 (${done + 1}/${total})` : `${name} ${verb} 중`)));
      done = !outcome.cancelled && !outcome.failed.length;
      await this.refresh();
      this.showCommand(`${moving ? "mv" : "cp -a"} ${paths(dir, names)} ${quote(to)}`);
      this.note(outcome.cancelled ? `${verb}를 취소했습니다.` : `${outcome.files}개를 ${moving ? "옮겼습니다" : "복사했습니다"}.`);
    } catch (e) {
      await notify(moving ? "옮기지 못했습니다" : "복사하지 못했습니다", toAppError(e).message);
      await this.refresh();
    }
    return done;
  }

  /** 목록 아래에 결과를 짧게 알린다. 다음에 목록이 바뀌면 사라진다. */
  private note(text: string) {
    this.message.textContent = text;
  }

  private async properties(path?: string) {
    const [name] = this.selected;
    const { sessionId } = this;
    const target = path ?? (this.selected.size === 1 ? join(this.path, name) : null);
    if (!sessionId || !target) return;
    const command = await showProperties(sessionId, target);
    if (command) {
      this.showCommand(command);
      this.note("권한을 바꿨습니다.");
    }
    this.list.focus({ preventScroll: true });
  }

  private async openTrash() {
    if (this.sessionId && (await showTrash(this.sessionId))) await this.refresh();
  }

  private openEntry(entry: FileEntry) {
    const path = join(this.path, entry.name);
    if (entry.isDir) void this.go(path);
    else this.openFile(path);
  }

  private openSelected() {
    const entry = this.entries.find((e) => this.selected.has(e.name));
    if (entry) this.openEntry(entry);
  }

  private updateSelection() {
    for (const row of this.rows.rows) {
      const on = this.selected.has(row.dataset.name!);
      row.classList.toggle("selected", on);
      row.querySelector("button")!.setAttribute("aria-pressed", String(on));
    }
    this.updateButtons();
  }

  private updateButtons() {
    const one = this.selected.size === 1;
    this.openButton.disabled = !one;
    this.renameButton.disabled = !one || !!this.found;
    for (const b of this.needAny) b.disabled = !this.selected.size || !!this.found;
    this.back.disabled = this.at <= 0;
    this.forward.disabled = this.at >= this.history.length - 1;
    this.up.disabled = this.path === "/";
  }

  private askName(title: string, confirm: string, value: string, submit: (name: string) => Promise<void>) {
    const name = el("input", { name: "fileName", required: true, value, autocomplete: "off", spellcheck: false });
    return showDialog<boolean>({
      title,
      body: [el("label", { className: "field" }, el("span", {}, "이름"), name)],
      confirm,
      submit: async () => {
        await submit(name.value);
        return true;
      },
    });
  }

  private async makeFile() {
    const { sessionId, path } = this;
    if (!sessionId) return;
    let created = "";
    const done = await this.askName("새 파일", "만들고 열기", "", async (name) => {
      await api.createFile(sessionId, path, name);
      created = name.trim();
    });
    if (!done) return;
    await this.afterChange(path, `touch ${paths(path, [created])}`);
    this.openFile(join(path, created));
  }

  private async makeDir() {
    const { sessionId, path } = this;
    if (!sessionId) return;
    let command = "";
    const done = await this.askName("새 폴더", "만들기", "", async (name) => {
      await api.makeDir(sessionId, path, name);
      command = `mkdir ${paths(path, [name.trim()])}`;
    });
    if (done) await this.afterChange(path, command);
  }

  private async rename() {
    const { sessionId, path } = this;
    const [from] = this.selected;
    if (!sessionId || this.selected.size !== 1 || this.found) return;
    let command = "";
    const done = await this.askName("이름 변경", "변경", from, async (to) => {
      if (to.trim() === from) return;
      await api.renameFile(sessionId, path, from, to);
      command = `mv ${paths(path, [from])} ${paths(path, [to.trim()])}`;
    });
    if (done && command) await this.afterChange(path, command);
  }

  private async trash() {
    const { sessionId, path } = this;
    const names = [...this.selected];
    if (!sessionId || !names.length || this.found) return;
    try {
      const outcome = await api.trashFiles(sessionId, path, names, localNow());
      await this.afterChange(path, `mv ${paths(path, names)} ~/.local/share/Trash/files/`);
      this.note(`${outcome.files}개를 휴지통으로 옮겼습니다. '휴지통'에서 복원할 수 있습니다.`);
      reportFailures("휴지통으로 옮기지 못한 항목이 있습니다", outcome);
    } catch (e) {
      await notify("휴지통으로 옮기지 못했습니다", toAppError(e).message);
    }
  }

  private async erase() {
    const { sessionId, path } = this;
    const names = [...this.selected];
    if (!sessionId || !names.length || this.found) return;
    const command = `rm -r ${paths(path, names)}`;
    const outcome = await confirmErase(sessionId, path, names, command);
    if (!outcome) return;
    await this.afterChange(path, command);
    reportFailures("삭제하지 못한 항목이 있습니다", outcome);
  }

  /** 작업하는 동안 다른 폴더로 옮겨 갔으면 그 화면은 건드리지 않는다. */
  private async afterChange(path: string, command: string) {
    if (path === this.path) await this.refresh();
    this.showCommand(command);
  }

  private async pickUpload(directory: boolean) {
    const picked = await open({ title: directory ? "올릴 폴더 선택" : "올릴 파일 선택", multiple: true, directory });
    if (picked?.length) await this.upload(picked);
  }

  upload(locals: string[]) {
    const names = locals.map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p);
    return this.transfer("upload", locals, names);
  }

  private download() {
    const names = [...this.selected];
    return this.transfer("download", names, names);
  }

  private async transfer(direction: Direction, items: string[], names: string[]) {
    const { sessionId, path } = this;
    if (!sessionId || !path) return;
    const up = direction === "upload";
    try {
      const conflicts = await api.transferConflicts(sessionId, direction, path, names);
      if (conflicts.length) {
        const ok = await showDialog<boolean>({
          title: "덮어쓸까요?",
          body: [
            el("p", {}, `${up ? "서버의 이 폴더" : "내 PC의 다운로드 폴더"}에 같은 이름이 이미 있습니다. 파일은 새 내용으로 바뀌고, 폴더는 합쳐집니다.`),
            el("ul", { className: "failures" }, ...conflicts.slice(0, 100).map((n) => el("li", {}, n))),
          ],
          confirm: "덮어쓰기",
          danger: true,
        });
        if (!ok) return;
      }
      await this.runTransfer({ sessionId, direction, dir: path, items, overwrite: conflicts.length > 0 }, names);
    } catch (e) {
      await notify(up ? "올리지 못했습니다" : "내려받지 못했습니다", toAppError(e).message);
    }
    if (up && path === this.path) await this.refresh();
    const remote = names.map((n) => `서버:${quote(join(path, n))}`).join(" ");
    this.showCommand(up ? `scp -r ${names.map(quote).join(" ")} 서버:${quote(path)}` : `scp -r ${remote} 다운로드폴더`);
  }

  private async runTransfer(args: Omit<Parameters<typeof api.transfer>[0], "transferId">, names: string[]) {
    const verb = args.direction === "upload" ? "올리기" : "내려받기";
    const outcome = await this.runJob(names, verb, 0, (transferId, show) =>
      api.transfer({ ...args, transferId }, ({ done, total, name }: Progress) =>
        show(total ? done / total : 1, `${name} · ${formatSize(done)} / ${formatSize(total)}`)),
      args.direction === "download" ? " (다운로드 폴더)" : "");
    return outcome;
  }

  /** 진행 상황과 취소 단추를 보여주며 실행한다. delay(ms) 안에 끝나는 일은 줄을 만들지 않는다. */
  private async runJob(
    names: string[],
    verb: string,
    delay: number,
    run: (id: string, show: (ratio: number | null, text: string) => void) => Promise<Outcome>,
    where = "",
  ) {
    const id = crypto.randomUUID();
    const label = describe(names);
    const text = el("span", {}, `${label} ${verb} 준비 중`);
    const progress = el("progress", { max: 1 });
    const stop = button("취소", () => {
      stop.disabled = true;
      void api.cancelTransfer(id);
    });
    const row = el("div", { className: "transfer" }, text, progress, stop);
    const timer = setTimeout(() => this.transfers.append(row), delay);
    const finish = (message: string) => {
      clearTimeout(timer);
      text.textContent = message;
      progress.remove();
      stop.replaceWith(button("지우기", () => row.remove()));
    };
    try {
      const outcome = await run(id, (ratio, message) => {
        if (ratio !== null) progress.value = ratio;
        text.textContent = message;
      });
      const failed = outcome.failed.length ? `, 실패 ${outcome.failed.length}개` : "";
      finish(outcome.cancelled ? `${label} ${verb} 취소됨` : `${label} ${verb} 완료${where}${failed}`);
      reportFailures(`${verb}에 실패한 항목이 있습니다`, outcome);
      return outcome;
    } catch (e) {
      finish(`${label} ${verb} 실패`);
      throw e;
    }
  }
}
