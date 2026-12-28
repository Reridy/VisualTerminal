import { sudoField } from "./admin";
import { api, toAppError, type Package, type PackageAction, type PackageJob, type Packages, type PackagePlan } from "./api";
import { button, el, notify, showDialog } from "./dom";
import { formatSize } from "./file-util";

const MAX_ROWS = 300;
const POLL = 1000;
const REPAIR = "sudo dpkg --configure -a && sudo apt-get install --fix-broken";
const SEEN_KEY = "seenPackageJobs";

type View = "installed" | "updates" | "find";

const PHASE = {
  prepare: "준비하는 중",
  download: "내려받는 중",
  apply: "서버에 적용하는 중",
};
const DOING: Record<PackageAction, string> = {
  refresh: "업데이트 확인",
  install: "설치",
  remove: "제거",
  upgrade: "업데이트",
};

const formatTime = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });

function jobTitle({ action, names }: PackageJob) {
  if (action === "refresh") return DOING.refresh;
  const what = !names.length ? "전체" : names.length > 1 ? `${names[0]} 외 ${names.length - 1}개` : names[0];
  return `${what} ${DOING[action]}`;
}

/** 결과를 확인하고 닫은 작업. 앱을 다시 켜도 같은 결과를 또 알리지 않는다. */
const seenJobs = (): string[] => JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]");

/** 앱의 목록, 설치와 제거, 업데이트 */
export class PackagesPane {
  readonly element: HTMLElement;
  private readonly message = el("p", { className: "status" });
  private readonly notices = el("div", { className: "notices" });
  private readonly job = el("div", { className: "job", hidden: true });
  private readonly jobText = el("strong", {});
  private readonly jobDetail = el("p", { className: "status" });
  private readonly jobProgress = el("progress", { max: 100 });
  private readonly jobLog = el("code", { className: "command notes" });
  private readonly jobLogBox = el("details", {}, el("summary", {}, "기록 보기"), this.jobLog);
  private readonly jobClose = button("닫기", () => this.closeJob());
  private readonly body = el("div", { className: "packages-body", hidden: true });
  private readonly views: Record<View, HTMLButtonElement>;
  private readonly search = el("input", { type: "search", autocomplete: "off", spellcheck: false });
  private readonly findButton = button("찾기", () => void this.find());
  private readonly all = el("input", { type: "checkbox" });
  private readonly allLabel = el("label", { className: "choice" }, this.all, "부품까지 모두 보기");
  private readonly refreshButton = button("서버 업데이트 확인", () => void this.act("refresh", []));
  private readonly checked = el("p", { className: "status" });
  private readonly rows = el("tbody");
  private readonly head = el("thead");
  private readonly list = el("div", { className: "list" }, el("table", {}, this.head, this.rows));
  private readonly count = el("p", { className: "status" });
  private readonly detail = el("div", { className: "package-detail" });

  private sessionId: string | null = null;
  private watching = false;
  private stale = true;
  /** 다시 접속하거나 새로 읽은 뒤에 늦게 도착한 답을 버린다. */
  private request = 0;
  private finding = 0;
  private timer = 0;
  private polling = false;
  private view: View = "installed";
  private packages: Packages | null = null;
  private found: { query: string; list: { name: string; summary: string }[]; partial: boolean } | null = null;
  private current: PackageJob | null = null;
  private selected: string | null = null;
  private readonly picked = new Set<string>();
  /** 모의 실행이 끝나기 전에 다시 누르지 못하게 한다. */
  private planning = false;

  constructor(
    private readonly user: () => string,
    private readonly typeInTerminal: (text: string) => void,
    /** 화면이 닫혀 있어도 진행 중이거나 확인하지 않은 결과가 있음을 알린다. */
    private readonly mark: (on: boolean) => void,
  ) {
    for (const node of [this.message, this.jobDetail]) node.setAttribute("role", "status");
    const view = (name: View, label: string) => button(label, () => this.show(name), "toggle");
    this.views = { installed: view("installed", "설치된 앱"), updates: view("updates", "업데이트"), find: view("find", "새 앱 찾기") };
    this.search.addEventListener("input", () => this.view === "installed" && this.render());
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && this.view === "find") void this.find();
    });
    this.all.addEventListener("change", () => this.render());
    this.jobProgress.setAttribute("aria-label", "진행률");
    this.job.append(this.jobText, this.jobProgress, this.jobDetail, this.jobLogBox, el("div", { className: "row buttons" }, this.jobClose));
    this.body.append(
      el("div", { className: "row views" }, ...Object.values(this.views)),
      el("div", { className: "row package-tools" }, this.search, this.findButton),
      this.allLabel,
      el("div", { className: "row checked" }, this.checked, this.refreshButton),
      this.list, this.count, this.detail);
    this.element = el("section", { className: "packages-pane" }, this.message, this.notices, this.job, this.body);
    this.element.setAttribute("aria-label", "앱 관리");
    this.detach();
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
    this.stale = true;
    this.message.textContent = "앱 목록을 읽는 중입니다.";
    void this.poll();
    this.update();
  }

  detach() {
    const running = this.current?.running;
    this.sessionId = null;
    this.request++;
    this.finding++;
    clearTimeout(this.timer);
    this.packages = this.found = this.current = this.selected = null;
    this.picked.clear();
    this.body.hidden = this.job.hidden = true;
    this.notices.replaceChildren();
    this.mark(false);
    this.message.textContent = running
      ? "접속이 끊겼지만 작업은 서버에서 계속됩니다. 다시 접속하면 진행 상황이나 결과가 나타납니다."
      : "접속하면 앱 목록이 나타납니다.";
  }

  watch(on: boolean) {
    this.watching = on;
    this.update();
  }

  dispose() {
    this.detach();
  }

  private update() {
    if (!this.watching || !this.sessionId) return;
    if (this.stale) void this.load();
    if (this.current?.running) void this.poll();
  }

  /** 서버에서 목록을 새로 읽는다. */
  private async load() {
    this.stale = false;
    const request = ++this.request;
    if (!this.packages) this.message.textContent = "앱 목록을 읽는 중입니다.";
    try {
      const packages = await api.listPackages(this.sessionId!);
      if (request !== this.request) return;
      this.packages = packages;
      this.message.textContent = "";
      this.body.hidden = false;
      const names = new Set(packages.updates?.filter((u) => !u.blocked).map((u) => u.name));
      for (const name of this.picked) if (!names.has(name)) this.picked.delete(name);
      this.show(this.view);
    } catch (e) {
      if (request !== this.request) return;
      this.packages = null;
      this.body.hidden = true;
      this.notices.replaceChildren();
      this.message.replaceChildren(toAppError(e).message, " ", button("다시 읽기", () => void this.load()));
    }
  }

  // ---------- 진행 중인 작업 ----------

  private async poll() {
    if (this.polling || !this.sessionId) return;
    this.polling = true;
    clearTimeout(this.timer);
    const { sessionId } = this;
    const before = this.current;
    try {
      const job = await api.packageJob(sessionId);
      if (sessionId !== this.sessionId) return;
      this.current = job && !job.running && seenJobs().includes(job.id) ? null : job;
      this.showJob();
      if (before?.running && !job?.running) {
        this.stale = true;
        this.update();
      }
    } catch (e) {
      if (sessionId === this.sessionId && this.current) this.jobDetail.textContent = `${toAppError(e).message} 다시 확인합니다.`;
    } finally {
      this.polling = false;
      if (sessionId !== this.sessionId) void this.poll();
      else if (this.current?.running && this.watching) this.timer = window.setTimeout(() => void this.poll(), POLL);
    }
  }

  private showJob() {
    const job = this.current;
    this.job.hidden = !job;
    this.mark(!!job);
    this.showNotices();
    this.enable();
    if (!job) return;
    const { running, problem } = job;
    this.job.dataset.state = running ? "running" : problem ? "problem" : "done";
    this.jobText.textContent = running ? `${jobTitle(job)} 진행 중` : problem ? `${jobTitle(job)}: 끝내지 못했습니다` : `${jobTitle(job)} 완료`;
    this.jobProgress.hidden = !running;
    if (job.percent === null) this.jobProgress.removeAttribute("value");
    else this.jobProgress.value = job.percent;
    this.jobDetail.textContent = running
      ? `${PHASE[job.phase]}${job.percent === null ? "" : ` ${Math.round(job.percent)}%`}. 접속이 끊기거나 앱을 꺼도 서버에서 계속됩니다. 도중에 취소할 수는 없습니다.`
      : (problem ?? `${formatTime(job.started)}에 시작한 작업입니다.`);
    this.jobLog.textContent = job.log.trim() || "아직 기록이 없습니다.";
    if (!running && problem) this.jobLogBox.open = true;
    this.jobLog.scrollTop = this.jobLog.scrollHeight;
    this.jobClose.hidden = running;
  }

  private closeJob() {
    if (this.current) localStorage.setItem(SEEN_KEY, JSON.stringify([...seenJobs(), this.current.id].slice(-50)));
    this.current = null;
    this.jobLogBox.open = false;
    this.showJob();
  }

  private showNotices() {
    const { reboot, broken } = this.packages ?? {};
    const busy = this.current?.running;
    this.notices.replaceChildren(
      ...(reboot ? [el("p", { className: "warning" }, "업데이트를 마치려면 서버를 재부팅해야 합니다. 서비스가 잠시 멈추므로 편한 때에 터미널에서 sudo reboot를 실행하세요.")] : []),
      ...(broken?.length && !busy ? [
        el("p", { className: "warning" }, `설치하다 만 패키지가 있습니다: ${broken.slice(0, 5).join(", ")}${broken.length > 5 ? ` 외 ${broken.length - 5}개` : ""}. 다른 설치가 진행 중이 아니라면 아래 명령으로 복구하세요.`),
        el("code", { className: "command" }, REPAIR),
        el("div", { className: "row buttons" }, button("터미널에 입력하기", () => this.typeInTerminal(REPAIR))),
      ] : []),
    );
  }

  // ---------- 목록 ----------

  private show(view: View) {
    if (view !== this.view) {
      this.selected = null;
      this.search.value = view === "find" ? (this.found?.query ?? "") : "";
    }
    this.view = view;
    for (const [name, b] of Object.entries(this.views)) b.setAttribute("aria-pressed", String(name === view));
    this.search.parentElement!.hidden = view === "updates";
    this.search.placeholder = view === "find" ? "예: nginx, web server" : "이름이나 설명으로 찾기";
    this.search.setAttribute("aria-label", view === "find" ? "설치할 앱 찾기" : "설치된 앱 찾기");
    this.findButton.hidden = view !== "find";
    this.allLabel.hidden = view !== "installed";
    this.refreshButton.parentElement!.hidden = view === "installed";
    this.render();
  }

  private render() {
    const { packages } = this;
    if (!packages) return;
    const { updates, checked } = packages;
    this.views.updates.textContent = updates?.length ? `업데이트 ${updates.length}` : "업데이트";
    this.checked.textContent = checked ? `마지막 확인: ${formatTime(checked)}` : "아직 확인한 적이 없습니다.";
    this.showNotices();
    if (this.view === "installed") this.renderInstalled(packages);
    else if (this.view === "updates") this.renderUpdates(packages);
    else this.renderFound(packages);
    this.list.hidden = !this.rows.childElementCount;
    this.enable();
  }

  private columns(...names: (string | Node)[]) {
    this.list.dataset.view = this.view;
    this.head.replaceChildren(el("tr", {}, ...names.map((n) => el("th", {}, n))));
  }

  private row(name: string, ...cells: (string | Node)[]) {
    const choose = button(name, () => {
      this.selected = name;
      for (const r of this.rows.rows) r.classList.toggle("selected", r.dataset.name === name);
      this.renderDetail();
    }, "name");
    choose.title = name;
    const row = el("tr", {}, el("td", {}, choose), ...cells.map((c) => el("td", { title: typeof c === "string" ? c : "" }, c)));
    row.dataset.name = name;
    row.classList.toggle("selected", name === this.selected);
    return row;
  }

  private renderInstalled({ installed }: Packages) {
    const query = this.search.value.trim().toLowerCase();
    const found = installed.filter((p) => (this.all.checked || p.chosen) && `${p.name} ${p.summary}`.toLowerCase().includes(query));
    // 이름에 있는 것을 설명에만 있는 것보다 먼저 보여준다.
    if (query) found.sort((a, b) => Number(b.name.includes(query)) - Number(a.name.includes(query)));
    this.columns("이름", "버전", "크기");
    this.rows.replaceChildren(...found.slice(0, MAX_ROWS).map((p) => this.row(p.name, p.version, formatSize(p.size))));
    this.count.textContent = found.length > MAX_ROWS ? `${found.length}개 중 ${MAX_ROWS}개만 보여줍니다. 이름으로 찾아보세요.`
      : found.length ? `${found.length}개`
      : query && !this.all.checked ? "찾는 앱이 없습니다. 부품까지 모두 보면 있을 수 있습니다." : "찾는 앱이 없습니다.";
    this.renderDetail();
  }

  private renderUpdates({ updates }: Packages) {
    const all = el("input", { type: "checkbox" });
    const allowed = updates?.filter((u) => !u.blocked) ?? [];
    const sync = () => {
      all.checked = allowed.length > 0 && this.picked.size === allowed.length;
      all.indeterminate = this.picked.size > 0 && !all.checked;
      this.renderDetail();
    };
    all.setAttribute("aria-label", "모두 고르기");
    all.disabled = !allowed.length;
    all.addEventListener("change", () => {
      this.picked.clear();
      if (all.checked) for (const u of allowed) this.picked.add(u.name);
      this.render();
    });
    this.columns(el("label", { className: "choice" }, all, "이름"), "지금", "새 버전");
    this.rows.replaceChildren(...(updates ?? []).map((u) => {
      const pick = el("input", { type: "checkbox", checked: this.picked.has(u.name), disabled: u.blocked });
      pick.addEventListener("change", () => {
        if (pick.checked) this.picked.add(u.name);
        else this.picked.delete(u.name);
        sync();
      });
      const row = el("tr", {},
        el("td", {}, el("label", { className: "choice", title: u.name }, pick, el("span", {}, u.name),
          ...(u.security ? [el("em", {}, "보안")] : []))),
        el("td", { title: u.old }, u.old), el("td", { title: u.new }, u.blocked ? "설치 안 함" : u.new));
      row.dataset.name = u.name;
      return row;
    }));
    const security = updates?.filter((u) => u.security).length ?? 0;
    const blocked = (updates?.length ?? 0) - allowed.length;
    this.count.textContent = !updates ? "패키지 사이의 관계가 깨져 있어 업데이트를 계산하지 못했습니다."
      : !updates.length ? "설치할 업데이트가 없습니다."
      : `${updates.length}개${security ? `, 그중 보안 ${security}개` : ""}.${blocked ? ` ${blocked}개는 기존 패키지를 지워야 해서 이 화면에서 설치하지 않습니다.` : ""}`;
    sync();
  }

  private renderFound({ installed, listed }: Packages) {
    const have = new Map(installed.map((p) => [p.name, p]));
    this.columns("이름", "설명");
    this.rows.replaceChildren(...(this.found?.list ?? []).map((f) => this.row(f.name, have.has(f.name) ? `설치됨 · ${f.summary}` : f.summary)));
    this.count.textContent = !listed ? "서버에 앱 목록이 없습니다. 먼저 '서버 업데이트 확인'을 누르세요."
      : !this.found ? "찾을 말을 넣고 '찾기'를 누르세요. 설명은 대부분 영어입니다."
      : !this.found.list.length ? "찾는 앱이 없습니다. 영어로 찾거나 '서버 업데이트 확인'을 누른 뒤 다시 찾아 보세요."
      : this.found.partial ? `너무 많아 ${this.found.list.length}개만 보여줍니다. 더 자세히 적어 보세요.` : `${this.found.list.length}개`;
    this.renderDetail();
  }

  private async find() {
    const query = this.search.value.trim();
    if (!query || !this.sessionId) return;
    const finding = ++this.finding;
    this.count.textContent = "찾는 중입니다.";
    try {
      const [list, partial] = await api.searchPackages(this.sessionId, query);
      if (finding !== this.finding) return;
      this.found = { query, list, partial };
      this.selected = null;
      if (this.view === "find") this.render();
    } catch (e) {
      if (finding === this.finding) this.count.textContent = toAppError(e).message;
    }
  }

  private renderDetail() {
    const { packages, view } = this;
    if (!packages) return;
    if (view === "updates") {
      const allowed = packages.updates?.filter((u) => !u.blocked).length ?? 0;
      this.detail.replaceChildren(...(allowed ? [el("div", { className: "row buttons" },
        button("모두 업데이트", () => void this.act("upgrade", []), "primary"),
        ...(this.picked.size ? [button(`고른 ${this.picked.size}개만 업데이트`, () => void this.act("upgrade", [...this.picked]))] : []))] : []));
      return this.enable();
    }
    const name = this.selected;
    const have: Package | undefined = packages.installed.find((p) => p.name === name);
    const summary = have?.summary ?? this.found?.list.find((f) => f.name === name)?.summary;
    if (!name || summary === undefined) {
      this.detail.replaceChildren();
      return;
    }
    this.detail.replaceChildren(
      el("strong", {}, name), el("p", {}, summary),
      ...(have ? [el("small", {}, `설치됨 · ${have.version} · ${formatSize(have.size)}`)] : []),
      el("div", { className: "row buttons" }, have
        ? button("제거", () => void this.act("remove", [name]))
        : button("설치", () => void this.act("install", [name]), "primary")),
    );
    this.enable();
  }

  // ---------- 바꾸기 ----------

  private enable() {
    const off = this.planning || !!this.current?.running;
    this.refreshButton.disabled = off;
    for (const b of this.detail.querySelectorAll("button")) b.disabled = off;
  }

  private async act(action: PackageAction, names: string[]) {
    const { sessionId, packages } = this;
    if (!sessionId || !packages || this.planning) return;
    this.planning = true;
    this.enable();
    try {
      let plan: PackagePlan | null = null;
      if (action !== "refresh") {
        this.message.textContent = "무엇이 바뀌는지 확인하는 중입니다.";
        plan = await api.planPackages(sessionId, action, names);
        this.message.textContent = "";
      }
      if (sessionId !== this.sessionId) return;
      if (plan?.guarded.length) return void (await this.refuse(names, plan));
      if (plan && !plan.changes.length && !plan.removes.length) {
        return void (await notify("바꿀 것이 없습니다", "이미 원하는 상태입니다. 목록을 새로 읽습니다."), this.load());
      }
      if (await this.confirm(sessionId, packages.root, action, names, plan)) {
        // 확인한 이름을 다음 업데이트에 그대로 쓰지 않는다.
        this.picked.clear();
        this.current = { id: "", action, names, started: Date.now() / 1000, running: true, problem: null, phase: "prepare", percent: null, log: "" };
        this.showJob();
        void this.poll();
      }
    } catch (e) {
      this.message.textContent = "";
      if (sessionId === this.sessionId) await notify(`${DOING[action]}을(를) 할 수 없습니다`, toAppError(e).message);
    } finally {
      this.planning = false;
      this.enable();
    }
  }

  private refuse(names: string[], { guarded }: PackagePlan) {
    return showDialog<never>({
      title: `'${names[0]}'은(는) 제거할 수 없습니다`,
      body: [
        el("p", {}, "제거하면 아래 패키지가 지워져 서버에 접속하지 못하거나 서버가 망가질 수 있어 막았습니다."),
        el("ul", { className: "changes" }, ...guarded.map(([name, why]) => el("li", {}, name, el("small", {}, why)))),
      ],
    });
  }

  private async confirm(sessionId: string, root: boolean, action: PackageAction, names: string[], plan: PackagePlan | null) {
    const sudo = root ? { nodes: [], unlock: async () => {} } : await sudoField(sessionId, this.user());
    const start = async () => {
      await sudo.unlock();
      await api.startPackages(sessionId, action, names, plan?.hash ?? "");
      return true;
    };
    if (!plan) {
      // 확인만 하는 일이라 비밀번호를 물을 때만 창을 띄운다.
      if (!sudo.nodes.length) return start();
      return showDialog<boolean>({
        title: "업데이트 확인",
        body: [
          el("p", {}, "저장소에서 앱과 업데이트의 목록을 받습니다. 설치된 앱은 바뀌지 않습니다."),
          el("code", { className: "command" }, "sudo apt-get update"),
          ...sudo.nodes,
        ],
        confirm: "확인하기",
        submit: start,
      });
    }
    const { changes, removes } = plan;
    const added = changes.filter((c) => c.old === null && !names.includes(c.name));
    const updated = changes.filter((c) => c.old !== null);
    const asked = changes.filter((c) => c.old === null && names.includes(c.name));
    const also = removes.filter((name) => !names.includes(name));
    const group = (title: string, items: string[], className = "") => items.length ? [
      el("div", { className: `change-group ${className}` }, el("span", {}, `${title} ${items.length}개`),
        el("ul", { className: "changes" }, ...items.map((i) => el("li", {}, i)))),
    ] : [];
    const what = names.length === 1 ? `'${names[0]}'` : names.length ? `고른 ${names.length}개` : "모두";
    return showDialog<boolean>({
      title: names.length ? `${what}을(를) ${DOING[action]}할까요?` : "모두 업데이트할까요?",
      body: [
        ...(action === "remove" ? [el("p", {}, "설정 파일은 서버에 남습니다. 함께 설치됐던 부품도 지우지 않습니다.")] : []),
        ...group("설치", asked.map((c) => `${c.name} ${c.new}`)),
        ...group("함께 지워지는 앱과 부품", also, "error"),
        ...group("업데이트", updated.map((c) => `${c.name} ${c.old} → ${c.new}`)),
        ...group("함께 설치되는 부품", added.map((c) => `${c.name} ${c.new}`)),
        ...(plan.download || plan.space ? [el("small", {}, [plan.download && `내려받기 ${plan.download}`, plan.space && `디스크 ${plan.space}`].filter(Boolean).join(" · "))] : []),
        el("p", {}, "관련된 서비스가 다시 시작돼 잠시 끊길 수 있습니다. 시작한 뒤에는 취소할 수 없습니다."),
        el("span", {}, "서버에서 실행할 명령어"),
        el("code", { className: "command notes" }, plan.command),
        ...sudo.nodes,
      ],
      confirm: DOING[action],
      danger: action === "remove",
      submit: start,
    });
  }
}
