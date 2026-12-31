import { api, toAppError, type AppError, type SharedHost, type SyncReport, type SyncStatus } from "./api";
import { button, confirmDanger, el, showDialog, showMenu } from "./dom";

/** 연달아 고칠 때 한 번에 모아 올린다. */
const SETTLE_MS = 1500;
const MIN_PASSPHRASE = 12;

const describe = (host: SharedHost | null) =>
  host
    ? `${host.name} · ${host.user}@${host.address}:${host.port} · ${host.key ? "SSH 키" : "비밀번호"}`
    : "목록에서 지움";

function passphrase(name: string, label: string) {
  const input = el("input", { type: "password", name, required: true, autocomplete: "off" });
  return { input, field: el("label", { className: "field" }, el("span", {}, label), input) };
}

/** 앱에 뜬 코드를 GitHub 페이지에 입력해 로그인한다. 취소하면 false */
async function login() {
  const code = await api.syncLoginStart();
  const status = el("p", { className: "status" }, "GitHub에서 허용하기를 기다리는 중입니다.");
  status.setAttribute("role", "status");
  const shown = el("code", { className: "command login-code" }, code);
  let done = false;
  const say = (e: unknown) => (status.textContent = toAppError(e).message);
  const closed = showDialog<never>({
    title: "GitHub 로그인",
    body: [
      el("p", {}, "GitHub 페이지를 열고 아래 코드를 입력하세요."),
      shown,
      el("div", { className: "actions" },
        button("코드 복사", () => void navigator.clipboard.writeText(code)),
        button("GitHub 페이지 열기", () => void api.syncLoginPage().catch(say), "primary")),
      el("small", {}, "이 창에 뜬 코드만 입력하세요. 다른 사람이 보낸 코드를 입력하면 그 사람이 목록 저장소에 들어갈 수 있습니다."),
      status,
    ],
  });
  const dialog = shown.closest("dialog")!;
  void api.syncLoginFinish().then(
    () => {
      done = true;
      dialog.close();
    },
    (e) => say(e),
  );
  await closed;
  if (!done) await api.syncLoginCancel();
  return done;
}

const FORGET_NOTE = "암호는 GitHub에 보내지 않습니다. 이 PC에는 암호로 만든 키만 Windows 자격 증명 관리자에 둡니다. 암호를 잊으면 GitHub에 올린 목록은 되살릴 수 없으니 따로 적어 두세요.";

/** 새 암호를 정하고 이 PC의 목록을 올린다. */
function create(repo: string, replace: boolean) {
  const first = passphrase("passphrase", `새 암호 (${MIN_PASSPHRASE}자 이상)`);
  const second = passphrase("again", "한 번 더 입력");
  return showDialog<boolean>({
    title: replace ? "동기화 암호 새로 정하기" : "동기화 암호 정하기",
    body: [
      el("p", {}, replace
        ? "이 PC의 서버 목록을 새 암호로 다시 올리고, GitHub에 있던 목록을 덮어씁니다. 다른 PC에서는 새 암호를 입력해야 합니다."
        : `서버 목록을 이 암호로 암호화해 ${repo} 저장소에 올립니다. 비밀번호와 SSH 키는 올리지 않습니다.`),
      first.field,
      second.field,
      el("small", {}, FORGET_NOTE),
      ...(replace ? [el("small", {}, "저장소의 기록에는 옛 암호로 여는 목록이 남아 있습니다. 옛 암호가 새어 나갔다면 저장소를 지우고 새로 만드세요.")] : []),
    ],
    confirm: "정하고 올리기",
    danger: replace,
    submit: async () => {
      if ([...first.input.value].length < MIN_PASSPHRASE) throw new Error(`암호는 ${MIN_PASSPHRASE}자 이상이어야 합니다.`);
      if (first.input.value !== second.input.value) throw new Error("두 암호가 서로 다릅니다.");
      await api.syncCreate(first.input.value, replace);
      return true;
    },
  });
}

function unlock(repo: string) {
  const { input, field } = passphrase("passphrase", "동기화 암호");
  return showDialog<boolean>({
    title: "동기화 암호 입력",
    body: [el("p", {}, `${repo}에 있는 서버 목록을 엽니다. 목록을 처음 올릴 때 정한 암호를 입력하세요.`), field],
    confirm: "목록 불러오기",
    submit: async () => {
      await api.syncUnlock(input.value);
      return true;
    },
  });
}

function resolve(report: SyncReport) {
  const group = (c: SyncReport["conflicts"][number]) => {
    const option = (value: string, label: string, host: SharedHost | null) =>
      el("label", { className: "choice" },
        el("input", { type: "radio", name: c.id, value, required: true }), el("span", {}, `${label}: ${describe(host)}`));
    const { name } = (c.mine ?? c.theirs)!;
    return el("fieldset", { className: "conflict", ariaLabel: name },
      el("strong", {}, name),
      option("mine", "이 PC", c.mine),
      option("theirs", "다른 PC", c.theirs));
  };
  const groups = report.conflicts.map(group);
  return showDialog({
    title: "어느 쪽을 남길까요?",
    body: [
      el("p", {}, "두 PC에서 같은 서버를 다르게 고쳤습니다. 고르지 않은 쪽의 내용은 사라집니다."),
      ...groups,
    ],
    confirm: "이대로 맞추기",
    submit: () => ({
      revision: report.revision,
      hosts: Object.fromEntries(report.conflicts.map((c, i) =>
        [c.id, groups[i]!.querySelector<HTMLInputElement>("input:checked")!.value as "mine" | "theirs"])),
    }),
  });
}

/**
 * 서버 목록을 GitHub의 비공개 저장소를 거쳐 다른 PC와 맞춘다.
 * 켤 때, 목록을 고쳤을 때, 버튼을 눌렀을 때 맞춘다. 저절로 맞출 때는 창을 띄우지 않는다.
 */
export function startSync(root: HTMLElement, onChanged: () => Promise<void>) {
  const account = el("span", { className: "account" });
  const main = button("", () => void run());
  const more = button("⋯", () => {
    const { left, top } = more.getBoundingClientRect();
    showMenu(left, top, [
      { label: "암호 새로 정하기", run: () => void act(async () => { if (await create(status!.repo, true)) await sync(); }) },
      { label: "로그아웃", run: () => void logout() },
    ]);
  });
  more.ariaLabel = "동기화 설정";
  const message = el("p", { hidden: true });
  message.setAttribute("role", "status");
  const news = el("p", { hidden: true });
  news.setAttribute("role", "status");
  const dismiss = button("알림 닫기", () => { news.hidden = dismiss.hidden = true; });
  dismiss.hidden = true;
  root.append(account, main, more, message, news, dismiss);

  let status: SyncStatus | null = null;
  /** 버튼을 누르면 할 일 */
  let run: () => Promise<void> = async () => {};
  let busy = false;
  let again = false;

  const say = (text: string) => {
    message.textContent = text;
    message.hidden = !text;
  };
  const offer = (label: string, next: () => Promise<void>, attention = false) => {
    main.textContent = label;
    main.classList.toggle("attention", attention);
    run = () => act(next);
  };

  /** 한 번에 하나씩 하고, 끝나면 화면을 지금 상태에 맞춘다. */
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    busy = main.disabled = more.disabled = true;
    say("");
    let error: AppError | null = null;
    pending = null;
    try {
      await work();
    } catch (e) {
      error = toAppError(e);
    }
    try {
      show(await api.syncStatus(), error);
    } catch (e) {
      say(toAppError(e).message);
    }
    busy = main.disabled = more.disabled = false;
    if (again) {
      again = false;
      auto();
    }
  };

  /** 사용자가 골라야 하는 충돌 */
  let pending: SyncReport | null = null;

  const show = (now: SyncStatus, error: AppError | null) => {
    status = now;
    root.hidden = !now.supported;
    more.hidden = !now.loggedIn && !now.ready;
    account.textContent = now.loggedIn ? now.login : "서버 목록 동기화";
    account.title = now.loggedIn && now.syncedAt
      ? `${now.repo}\n마지막으로 맞춘 때: ${new Date(now.syncedAt * 1000).toLocaleString("ko-KR")}` : "";
    if (!now.loggedIn) offer(now.ready ? "다시 로그인" : "GitHub로 로그인", connect, now.ready);
    else if (!now.ready || error?.code === "sync_passphrase") offer("암호 입력", setup, true);
    else if (pending) {
      const report = pending;
      offer("골라 주세요", () => choose(report), true);
    } else offer("지금 동기화", sync);
    say(error?.code === "cancelled" ? "" : error?.message
      ?? (pending ? `두 PC에서 다르게 고친 서버가 ${pending.conflicts.length}개 있습니다.` : ""));
  };

  const connect = async () => {
    if (!(await login())) return;
    if ((await api.syncStatus()).ready) await sync();
    else await setup();
  };

  const setup = async () => {
    const { repo, exists } = await api.syncPrepare();
    if (await (exists ? unlock(repo) : create(repo, false))) await sync();
  };

  const finish = async (report: SyncReport) => {
    if (report.conflicts.length) {
      pending = report;
      return;
    }
    const lines = [
      ...(report.removed.length ? [`다른 PC에서 지워 여기서도 지운 서버: ${report.removed.join(", ")}`] : []),
      ...(report.forgotten.length ? [`접속 정보가 바뀌어 저장된 비밀번호를 지운 서버: ${report.forgotten.join(", ")}`] : []),
    ];
    if (lines.length) {
      news.textContent = lines.join(" / ");
      news.hidden = dismiss.hidden = false;
    }
    await onChanged();
    if (report.problem) throw report.problem;
  };
  const sync = async () => finish(await api.syncRun(null));
  const choose = async (report: SyncReport) => {
    const choices = await resolve(report);
    if (choices) await finish(await api.syncRun(choices));
    else pending = report;
  };

  const logout = async () => {
    const ok = await confirmDanger(
      "로그아웃할까요?",
      "이 PC의 GitHub 로그인 정보와 암호화 키를 지웁니다. 이 PC의 서버 목록과 GitHub에 올린 목록은 그대로 남습니다.",
      "로그아웃",
    );
    if (ok) await act(() => api.syncLogout());
  };

  const auto = () => {
    if (busy) again = true;
    else if (status?.loggedIn && status.ready) void act(sync);
  };
  let timer = 0;
  window.addEventListener("list-changed", () => {
    clearTimeout(timer);
    timer = window.setTimeout(auto, SETTLE_MS);
  });
  void act(async () => {
    const now = await api.syncStatus();
    if (now.supported && now.loggedIn && now.ready) await sync();
  });
}
