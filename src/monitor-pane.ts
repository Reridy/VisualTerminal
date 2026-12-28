import { api, toAppError, type Process, type ServerStatus } from "./api";
import { button, el, showDialog } from "./dom";
import { formatSize } from "./file-util";
import { UsageChart } from "./usage-chart";

const INTERVAL = 3000;
/** CPU 사용률은 두 번 재야 나온다. 처음 열었을 때는 3초를 다 기다리지 않는다. */
const FIRST_INTERVAL = 1000;
const FULL_DISK = 90;
const LOW_MEMORY = 10;
const MAX_ROWS = 200;

type Row = Process & { key: string; cpu: number | null };
type Sort = "cpu" | "memory";

/** df와 같이 올림한다. 관리자용으로 남겨 둔 공간은 쓸 수 있는 양에서 뺀다. */
const diskPercent = (used: number, available: number) => Math.ceil((used / (used + available || 1)) * 100);
const keyOf = (p: Process) => `${p.pid}:${p.start}`;

function formatUptime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24];
  if (days) return `${days}일 ${hours}시간`;
  return hours ? `${hours}시간 ${minutes % 60}분` : `${minutes}분`;
}

function meter(label: string, percent: number, bad: boolean) {
  const fill = el("div", {});
  fill.style.width = `${Math.min(100, percent)}%`;
  const bar = el("div", { className: "meter" }, fill);
  bar.classList.toggle("bad", bad);
  bar.setAttribute("role", "meter");
  bar.setAttribute("aria-label", label);
  bar.setAttribute("aria-valuenow", String(percent));
  return bar;
}

/** 서버의 상태와 프로세스. 보이는 동안에만 서버에 묻는다. */
export class MonitorPane {
  readonly element: HTMLElement;
  private readonly message = el("p", { className: "status" });
  private readonly body: HTMLElement;
  private readonly cpu = new UsageChart("CPU");
  private readonly memory = new UsageChart("메모리");
  private readonly facts = el("dl", {});
  private readonly disks = el("div", { className: "disks" });
  private readonly search = el("input", { type: "search", placeholder: "이름으로 찾기", autocomplete: "off", spellcheck: false });
  private readonly rows = el("tbody");
  private readonly list: HTMLElement;
  private readonly count = el("p", { className: "status" });
  private readonly chosen = el("span", {});
  private readonly end = button("종료", () => void this.kill());
  private readonly sorts: Record<Sort, HTMLButtonElement>;
  private readonly shownRows = new Map<string, HTMLTableRowElement>();

  private sessionId: string | null = null;
  private watching = false;
  private timer = 0;
  /** 멈추거나 다시 접속한 뒤에 늦게 도착한 답을 버린다. */
  private run = 0;
  private running = false;
  private last: ServerStatus | null = null;
  private processes: Row[] | null = null;
  private sort: Sort = "cpu";
  private selected: string | null = null;

  constructor() {
    this.message.setAttribute("role", "status");
    this.search.setAttribute("aria-label", "프로세스 이름으로 찾기");
    this.search.addEventListener("input", () => this.showProcesses());
    const sorter = (by: Sort, label: string) =>
      button(label, () => {
        this.sort = by;
        this.showProcesses();
      });
    this.sorts = { cpu: sorter("cpu", "CPU"), memory: sorter("memory", "메모리") };
    this.list = el("div", { className: "list" },
      el("table", {},
        el("thead", {}, el("tr", {},
          el("th", {}, "이름"), el("th", { className: "extra" }, "PID"), el("th", { className: "extra" }, "사용자"),
          el("th", {}, this.sorts.cpu), el("th", {}, this.sorts.memory))),
        this.rows));
    this.body = el("div", { className: "monitor-body", hidden: true },
      el("div", { className: "usages" }, this.cpu.element, this.memory.element), this.facts, this.disks,
      el("div", { className: "processes" },
        el("div", { className: "row process-tools" }, this.search, this.end),
        this.chosen, this.list, this.count));
    this.element = el("section", { className: "monitor-pane" }, this.message, this.body);
    this.element.setAttribute("aria-label", "시스템 상태");
    document.addEventListener("visibilitychange", this.update);
    this.detach();
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
    this.message.textContent = "서버의 상태를 읽는 중입니다.";
    this.update();
  }

  detach() {
    this.sessionId = null;
    this.update();
    this.clear("접속하면 서버의 상태가 나타납니다.");
  }

  watch(on: boolean) {
    this.watching = on;
    this.update();
  }

  dispose() {
    document.removeEventListener("visibilitychange", this.update);
    this.detach();
  }

  private readonly update = () => {
    const on = this.watching && this.sessionId !== null && !document.hidden;
    if (on === this.running) return;
    this.running = on;
    this.run++;
    clearTimeout(this.timer);
    if (on) {
      // 쉬는 동안의 평균이 현재 값처럼 보이지 않게 처음부터 다시 잰다.
      this.clear("서버의 상태를 읽는 중입니다.");
      void this.poll(this.run);
    }
  };

  /** 옛 값이 현재 값처럼 남지 않게 지운다. 그래프의 지난 기록은 남긴다. */
  private clear(message: string) {
    this.last = null;
    this.message.textContent = message;
    this.body.hidden = true;
  }

  private async poll(run: number) {
    const first = !this.last;
    try {
      const status = await api.readStatus(this.sessionId!);
      if (run !== this.run) return;
      this.show(status);
    } catch (e) {
      if (run !== this.run) return;
      this.clear(`${toAppError(e).message} 3초마다 다시 시도합니다.`);
    }
    this.timer = window.setTimeout(() => void this.poll(run), first && this.last ? FIRST_INTERVAL : INTERVAL);
  }

  private show(status: ServerStatus) {
    const last = this.last;
    this.last = status;
    this.message.textContent = "";
    this.body.hidden = false;

    const { cpu, memory } = status;
    const ticks = cpu && last?.cpu ? cpu.total - last.cpu.total : 0;
    const share = (used: number) => Math.max(0, Math.min(100, (used / ticks) * 100));
    if (cpu && last?.cpu && ticks > 0) {
      const percent = share(cpu.busy - last.cpu.busy);
      this.cpu.add(percent, `${Math.round(percent)}%`, cpu.cores ? `코어 ${cpu.cores}개를 합쳐 100%` : "");
    } else if (cpu) this.cpu.wait("재는 중");
    else this.cpu.fail("서버의 /proc/stat을 읽지 못했습니다.");

    if (memory) {
      const used = memory.total - memory.available;
      const left = (memory.available / memory.total) * 100;
      const swap = memory.swapTotal ? ` · 스왑 ${formatSize(memory.swapTotal - memory.swapFree)} 사용` : "";
      this.memory.add(100 - left, `${Math.round(100 - left)}%`,
        `${formatSize(memory.total)} 중 ${formatSize(used)} 사용${swap}`,
        left < LOW_MEMORY ? `메모리가 부족합니다. ${formatSize(memory.available)} 남았습니다.` : "");
    } else this.memory.fail("서버의 /proc/meminfo를 읽지 못했습니다.");

    this.showFacts(status, last);
    this.showDisks(status.disks);

    const before = new Map(last?.processes?.map((p) => [keyOf(p), p.ticks]));
    this.processes = status.processes?.map((p) => {
      const key = keyOf(p);
      const old = before.get(key);
      return { ...p, key, cpu: old === undefined || ticks <= 0 ? null : share(p.ticks - old) };
    }) ?? null;
    this.showProcesses();
  }

  private showFacts({ network, uptime }: ServerStatus, last: ServerStatus | null) {
    let speed = "서버의 /proc/net/dev를 읽지 못했습니다.";
    if (network) {
      const seconds = uptime && last?.uptime ? uptime - last.uptime : 0;
      speed = "재는 중";
      if (last?.network && seconds > 0) {
        const [down, up] = [0, 1].map((way) => {
          let bytes = 0;
          for (const [name, now] of Object.entries(network)) {
            const old = last.network![name];
            if (old) bytes += Math.max(0, now[way] - old[way]);
          }
          return formatSize(Math.round(bytes / seconds));
        });
        speed = `받기 ${down}/초 · 보내기 ${up}/초`;
      }
    }
    this.facts.replaceChildren(
      el("dt", {}, "네트워크"), el("dd", {}, speed),
      el("dt", {}, "켜져 있던 시간"), el("dd", {}, uptime === null ? "서버의 /proc/uptime을 읽지 못했습니다." : formatUptime(uptime)),
    );
  }

  private showDisks(disks: ServerStatus["disks"]) {
    this.disks.replaceChildren(el("h3", {}, "디스크"), ...(disks?.map((d) => {
      const percent = diskPercent(d.used, d.available);
      const bad = percent >= FULL_DISK;
      return el("div", { className: "disk" },
        el("strong", {}, d.path), el("span", {}, `${percent}%`),
        meter(`${d.path} 디스크 사용량`, percent, bad),
        el("small", {}, `${formatSize(d.size)} 중 ${formatSize(d.used)} 사용`),
        ...(bad ? [el("small", { className: "warning" }, `디스크가 거의 찼습니다. ${formatSize(d.available)} 남았습니다.`)] : []));
    }) ?? [el("p", { className: "status" }, "서버의 df 명령에서 디스크 정보를 읽지 못했습니다.")]));
  }

  private showProcesses() {
    for (const by of ["cpu", "memory"] as const) {
      this.sorts[by].dataset.order = by === this.sort ? "▼" : "";
      this.sorts[by].parentElement!.setAttribute("aria-sort", by === this.sort ? "descending" : "none");
    }
    // 누르는 도중에 줄이 움직이면 다른 프로세스를 고르게 된다.
    if (this.rows.matches(":active")) return;
    const query = this.search.value.trim().toLowerCase();
    const found = (this.processes ?? []).filter((p) => p.name.toLowerCase().includes(query));
    const value = (p: Row) => (this.sort === "cpu" ? (p.cpu ?? -1) : p.memory);
    found.sort((a, b) => value(b) - value(a) || b.memory - a.memory || a.pid - b.pid);
    const shown = found.slice(0, MAX_ROWS);

    const focused = document.activeElement as HTMLElement | null;
    const keep = new Set(shown.map((p) => p.key));
    for (const key of this.shownRows.keys()) if (!keep.has(key)) this.shownRows.delete(key);
    this.rows.replaceChildren(...shown.map((p) => this.row(p)));
    if (focused?.isConnected && this.rows.contains(focused)) focused.focus({ preventScroll: true });

    this.list.hidden = !this.processes;
    this.count.textContent = !this.processes ? "서버의 ps 명령이나 /proc에서 프로세스 목록을 읽지 못했습니다."
      : !found.length ? "찾는 프로세스가 없습니다."
      : found.length > shown.length ? `${found.length}개 중 ${shown.length}개만 보여줍니다. 이름으로 찾아보세요.`
      : `${found.length}개`;
    this.showSelected();
  }

  private row(p: Row) {
    let row = this.shownRows.get(p.key);
    if (!row) {
      const name = button("", () => {
        this.selected = p.key;
        for (const [key, r] of this.shownRows) r.classList.toggle("selected", key === p.key);
        this.showSelected();
      }, "name");
      row = el("tr", {}, el("td", {}, name), el("td", { className: "extra" }), el("td", { className: "extra" }), el("td"), el("td"));
      row.dataset.pid = String(p.pid);
      this.shownRows.set(p.key, row);
    }
    // 프로그램이 실행 중에 이름을 바꿀 수 있어 매번 새로 쓴다.
    const [name, pid, user, cpu, memory] = row.cells;
    name.firstElementChild!.textContent = p.name;
    name.title = p.name;
    pid.textContent = String(p.pid);
    user.textContent = p.user;
    cpu.textContent = p.cpu === null ? "–" : `${p.cpu.toFixed(1)}%`;
    memory.textContent = formatSize(p.memory);
    row.classList.toggle("selected", p.key === this.selected);
    return row;
  }

  private showSelected() {
    const p = this.processes?.find((p) => p.key === this.selected);
    if (!p) this.selected = null;
    this.end.disabled = !p?.mine;
    const reason = !p || p.mine ? ""
      : this.last?.root ? " root로 접속했을 때는 종료할 수 없습니다."
      : " 다른 계정의 프로세스라서 종료할 수 없습니다.";
    this.chosen.textContent = p ? `${p.name} (PID ${p.pid}, ${p.user})${reason}` : "종료하려면 목록에서 프로세스를 고르세요.";
  }

  private async kill() {
    const { sessionId } = this;
    const p = this.processes?.find((p) => p.key === this.selected);
    if (!sessionId || !p?.mine) return;
    const ask = (title: string, text: string, signal: "TERM" | "KILL", confirm: string) =>
      showDialog<{ ended: boolean }>({
        title,
        body: [
          el("p", {}, text),
          ...(p.name.startsWith("sshd") ? [el("p", { className: "error" }, "SSH 접속을 맡은 프로세스입니다. 종료하면 이 앱의 접속이 끊길 수 있습니다.")] : []),
          el("span", {}, "서버에서 실행할 명령어"),
          el("code", { className: "command" }, `kill -${signal} ${p.pid}`),
        ],
        confirm,
        danger: true,
        submit: async () => ({ ended: await api.killProcess(sessionId, p, signal) }),
      });
    const name = `'${p.name}' 프로세스`;
    const asked = await ask(`${name}를 종료할까요?`,
      "프로그램에 정상 종료를 요청하고 5초까지 기다립니다. 저장하지 않은 내용은 사라질 수 있습니다.", "TERM", "종료");
    if (!asked) return;
    let { ended } = asked;
    if (!ended) {
      const forced = await ask(`${name}가 아직 끝나지 않았습니다. 강제 종료할까요?`,
        "마무리할 틈을 주지 않고 바로 끝냅니다. 쓰고 있던 파일이 깨질 수 있습니다.", "KILL", "강제 종료");
      if (!forced) return;
      ended = forced.ended;
    }
    if (ended && this.processes) {
      this.processes = this.processes.filter((other) => other.key !== p.key);
      this.showProcesses();
    } else if (!ended) {
      this.chosen.textContent = `${name}가 강제 종료에도 끝나지 않았습니다. 디스크 응답을 기다리는 중일 수 있습니다.`;
    }
  }
}
