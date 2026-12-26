import { open } from "@tauri-apps/plugin-dialog";
import { api, toAppError, type Direction, type FileEntry, type Outcome } from "./api";
import { button, el, notify, showDialog } from "./dom";

type SortKey = "name" | "size" | "modified";

const SAFE = /^[\w@%+=:,./-]+$/;
const quote = (s: string) => (SAFE.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
const join = (dir: string, name: string) => (dir.endsWith("/") ? dir : `${dir}/`) + name;
const parent = (path: string) => path.replace(/\/[^/]*$/, "") || "/";
/** rm이나 mv에 -로 시작하는 이름을 옵션으로 넘기지 않도록 항상 전체 경로를 쓴다. */
const paths = (dir: string, names: string[]) => names.map((n) => quote(join(dir, n))).join(" ");

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const nameOrder = new Intl.Collator("ko", { numeric: true });

export class FilePane {
  readonly element: HTMLElement;
  readonly splitter = el("div", { className: "splitter" });
  private readonly pathInput = el("input", { name: "path", spellcheck: false, autocomplete: "off" });
  private readonly rows = el("tbody");
  private readonly message = el("p", { className: "status" });
  private readonly command = el("code");
  private readonly transfers = el("div", { className: "transfers" });
  private readonly showHidden = el("input", { type: "checkbox", name: "showHidden" });
  private readonly needOne: HTMLButtonElement[];
  private readonly needAny: HTMLButtonElement[];
  private readonly headers: Record<SortKey, HTMLButtonElement>;

  private sessionId: string | null = null;
  private path = "";
  private entries: FileEntry[] = [];
  private selected = new Set<string>();
  private anchor = "";
  private sort: { key: SortKey; ascending: boolean } = { key: "name", ascending: true };
  /** 늦게 온 이전 폴더의 응답이 지금 화면을 덮지 않게 한다. */
  private request = 0;

  constructor(private readonly openFile: (path: string) => void) {
    this.message.setAttribute("role", "status");
    this.pathInput.setAttribute("aria-label", "현재 폴더");
    const pathForm = el("form", { className: "path" },
      button("↑", () => void this.go(parent(this.path)), "square"),
      this.pathInput,
      button("⟳", () => void this.refresh(), "square"),
    );
    pathForm.children[0].setAttribute("aria-label", "상위 폴더");
    pathForm.children[2].setAttribute("aria-label", "새로 고침");
    pathForm.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.go(this.pathInput.value);
    });

    this.needOne = [
      button("열기", () => this.openSelected()),
      button("이름 변경", () => void this.rename()),
    ];
    this.needAny = [
      button("다운로드", () => void this.download()),
      button("삭제", () => void this.remove()),
    ];
    this.showHidden.addEventListener("change", () => {
      this.selected.clear();
      this.render();
    });
    const toolbar = el("div", { className: "file-tools" },
      this.needOne[0],
      button("파일 올리기", () => void this.pickUpload(false)),
      button("폴더 올리기", () => void this.pickUpload(true)),
      this.needAny[0],
      button("새 파일", () => void this.makeFile()),
      button("새 폴더", () => void this.makeDir()),
      this.needOne[1],
      this.needAny[1],
      el("label", { className: "choice" }, this.showHidden, "숨김 파일"),
    );

    this.headers = {
      name: button("이름", () => this.sortBy("name")),
      size: button("크기", () => this.sortBy("size")),
      modified: button("수정 날짜", () => this.sortBy("modified")),
    };
    const head = el("thead", {}, el("tr", {}, ...Object.values(this.headers).map((b) => el("th", {}, b))));
    this.element = el("section", { className: "files" },
      pathForm,
      toolbar,
      el("div", { className: "list" }, el("table", {}, head, this.rows)),
      this.message,
      this.transfers,
      el("div", { className: "shown-command" }, el("small", {}, "같은 일을 하는 명령어"), this.command),
    );
    this.element.setAttribute("aria-label", "서버 파일");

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
    return this.go(this.path || null);
  }

  private async go(path: string | null) {
    if (!this.sessionId) return;
    const request = ++this.request;
    this.message.textContent = "불러오는 중입니다.";
    try {
      const listing = await api.listFiles(this.sessionId, path);
      if (request !== this.request) return;
      if (listing.path !== this.path) this.selected.clear();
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
      .filter((e) => this.showHidden.checked || !e.name.startsWith("."))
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
    this.message.textContent =
      (shown.length ? `${shown.length}개` : "빈 폴더입니다. 파일을 끌어다 놓으면 올라갑니다.") +
      (hidden ? ` · 숨김 ${hidden}개` : "");
    this.updateSelection();
  }

  private row(entry: FileEntry, shown: FileEntry[]) {
    const kind = entry.isDir ? "dir" : "file";
    const name = el("button", { type: "button", className: `name ${kind}` }, entry.name);
    if (entry.isLink) name.classList.add("link");
    const row = el("tr", {},
      el("td", {}, name),
      el("td", {}, entry.isDir ? "" : formatSize(entry.size)),
      el("td", {}, entry.modified ? dateFormat.format(entry.modified * 1000) : ""),
    );
    row.dataset.name = entry.name;
    if (!entry.usable) {
      name.disabled = true;
      row.title = "이름의 글자 형식(인코딩)을 읽을 수 없어 터미널에서만 다룰 수 있습니다.";
      return row;
    }
    row.title = entry.isLink ? `${entry.name} (링크)` : entry.name;
    row.addEventListener("click", (e) => {
      if (e.shiftKey && this.anchor) {
        const [a, b] = [this.anchor, entry.name].map((n) => shown.findIndex((x) => x.name === n));
        if (a >= 0) {
          const range = shown.slice(Math.min(a, b), Math.max(a, b) + 1);
          this.selected = new Set(range.filter((x) => x.usable).map((x) => x.name));
        }
      } else {
        if (e.ctrlKey) {
          if (!this.selected.delete(entry.name)) this.selected.add(entry.name);
        } else {
          this.selected = new Set([entry.name]);
        }
        this.anchor = entry.name;
      }
      this.updateSelection();
    });
    row.addEventListener("dblclick", () => this.openEntry(entry));
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.openEntry(entry);
      }
    });
    return row;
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
    for (const b of this.needOne) b.disabled = this.selected.size !== 1;
    for (const b of this.needAny) b.disabled = this.selected.size === 0;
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
    if (!sessionId || !from) return;
    let command = "";
    const done = await this.askName("이름 변경", "변경", from, async (to) => {
      if (to.trim() === from) return;
      await api.renameFile(sessionId, path, from, to);
      command = `mv ${paths(path, [from])} ${paths(path, [to.trim()])}`;
    });
    if (done && command) await this.afterChange(path, command);
  }

  private async remove() {
    const { sessionId, path } = this;
    const names = [...this.selected];
    if (!sessionId || !names.length) return;
    const command = `rm -r ${paths(path, names)}`;
    const outcome = await showDialog<Outcome>({
      title: names.length === 1 ? `'${names[0]}'을(를) 삭제할까요?` : `${names.length}개를 삭제할까요?`,
      body: [
        el("p", {}, "휴지통으로 가지 않고 바로 삭제되며 되돌릴 수 없습니다. 폴더는 안의 내용까지 모두 삭제됩니다."),
        el("span", {}, "같은 일을 하는 명령어"),
        el("code", { className: "command" }, command),
      ],
      confirm: "삭제",
      danger: true,
      submit: () => api.deleteFiles(sessionId, path, names),
    });
    if (!outcome) return;
    await this.afterChange(path, command);
    this.reportFailures("삭제하지 못한 항목이 있습니다", outcome);
  }

  /** 작업하는 동안 다른 폴더로 옮겨 갔으면 그 화면은 건드리지 않는다. */
  private async afterChange(path: string, command: string) {
    if (path === this.path) await this.refresh();
    this.showCommand(command);
  }

  private reportFailures(title: string, { failed }: Outcome) {
    if (!failed.length) return;
    void showDialog<never>({
      title,
      body: [
        el("ul", { className: "failures" },
          ...failed.slice(0, 100).map((f) => el("li", {}, el("strong", {}, f.name), ` ${f.message}`))),
        ...(failed.length > 100 ? [el("p", {}, `그 밖에 ${failed.length - 100}개`)] : []),
      ],
    });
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
    const transferId = crypto.randomUUID();
    const verb = args.direction === "upload" ? "올리기" : "내려받기";
    const label = names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : names[0];
    const text = el("span", {}, `${label} ${verb} 준비 중`);
    const progress = el("progress", { max: 1 });
    const stop = button("취소", () => {
      stop.disabled = true;
      void api.cancelTransfer(transferId);
    });
    const row = el("div", { className: "transfer" }, text, progress, stop);
    this.transfers.append(row);
    const finish = (message: string) => {
      text.textContent = message;
      progress.remove();
      stop.replaceWith(button("지우기", () => row.remove()));
    };
    try {
      const outcome = await api.transfer({ ...args, transferId }, ({ done, total, name }) => {
        progress.value = total ? done / total : 1;
        text.textContent = `${name} · ${formatSize(done)} / ${formatSize(total)}`;
      });
      const where = args.direction === "download" ? " (다운로드 폴더)" : "";
      const failed = outcome.failed.length ? `, 실패 ${outcome.failed.length}개` : "";
      finish(outcome.cancelled ? `${label} ${verb} 취소됨` : `${label} ${verb} 완료${where}${failed}`);
      this.reportFailures(`${verb}에 실패한 항목이 있습니다`, outcome);
    } catch (e) {
      finish(`${label} ${verb} 실패`);
      throw e;
    }
  }
}
