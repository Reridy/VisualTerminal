import { listen } from "@tauri-apps/api/event";
import { api, toAppError, type AiAnswer, type AiCommands, type AiFiles, type AiHost, type AiRequest, type AiState } from "./api";
import { button, confirmDanger, el, notify } from "./dom";

/** 확인 창이 뜨는 순간 다른 것을 누르던 손이 실행 단추를 누르지 않게 기다린다. */
const SETTLE_MS = 1000;

const COMMANDS: Record<AiCommands, string> = {
  off: "받지 않음",
  ask: "여기서 매번 확인",
  trust: "확인 없이 실행(AI 앱에 맡김)",
};
const FILES: Record<AiFiles, string> = {
  listed: "허용한 폴더만",
  ask: "그 밖은 여기서 매번 확인",
  all: "모든 폴더(확인 없이)",
};
const ACCESS = { new: "확인을 기다림", allowed: "허용함", denied: "거절함" };

const say = (title: string) => (e: unknown) => void notify(title, toAppError(e).message);

/**
 * 연결이나 명령, 파일 보기를 허락할지 묻는다. 단추를 눌러야만 허락된다.
 * 닫거나 Esc를 누르면 거절이다. 요청이 사라지면 창도 저절로 닫힌다.
 */
function ask(request: AiRequest) {
  const { command, file } = request;
  const title = command ? "이 명령을 실행할까요?"
    : file ? (file.list ? "AI에게 이 폴더의 목록을 보여 줄까요?" : "AI에게 이 파일을 보여 줄까요?")
    : "AI 앱의 연결을 허용할까요?";
  const shown = command?.command ?? file?.path;
  const code = shown === undefined ? null : el("code", { className: "command ai-command", tabIndex: 0, ariaLabel: command ? "실행할 명령" : "보여 줄 경로" }, shown);
  const hint = el("small", { hidden: true }, command ? "명령이 깁니다. 끝까지 내려 보면 실행할 수 있습니다." : "경로가 깁니다. 끝까지 내려 보면 허용할 수 있습니다.");
  const no = button("거절", () => dialog.close());
  const agree = (label: string, value: AiAnswer, className: string) => button(label, () => {
    answer = value;
    dialog.close();
  }, className);
  const yes = [
    ...(file?.folder ? [agree("이 폴더 계속 허용", "always", "")] : []),
    agree(command ? "실행" : file ? "이번만 보여 주기" : "허용", "yes", "danger"),
  ];
  for (const b of yes) b.disabled = true;
  const heading = el("h2", { tabIndex: -1 }, title);
  const body = command && code
    ? [
        el("dl", {},
          el("dt", {}, "서버"), el("dd", {}, command.server),
          el("dt", {}, "계정"), el("dd", {}, command.user),
          el("dt", {}, "요청한 앱"), el("dd", {}, request.client)),
        code,
        hint,
        ...(command.warnings.length ? [el("ul", { className: "ai-warnings" }, ...command.warnings.map((w) => el("li", {}, w)))] : []),
        el("div", { className: "ai-reason" },
          el("small", {}, "AI가 말한 이유 (사실인지 확인되지 않음)"), el("span", {}, command.reason || "이유를 말하지 않았습니다.")),
        el("small", {}, "결과는 AI 앱으로 전송됩니다. 허용한 폴더 밖의 파일도 읽거나 바꿀 수 있고, 되돌릴 수 없습니다. 경고가 없어도 안전하다는 뜻은 아닙니다."),
      ]
    : file && code
    ? [
        el("dl", {},
          el("dt", {}, "서버"), el("dd", {}, file.server),
          el("dt", {}, "계정"), el("dd", {}, file.user),
          el("dt", {}, "요청한 앱"), el("dd", {}, request.client),
          ...(file.asked ? [el("dt", {}, "요청한 경로"), el("dd", { className: "ai-asked" }, `${file.asked} (아래 위치를 가리키는 링크)`)] : [])),
        code,
        hint,
        el("small", {}, "허용한 폴더 밖입니다. 보여 준 내용은 AI 회사로 전송됩니다. 설정 파일에는 비밀번호가 적혀 있을 수 있습니다."),
        ...(file.folder ? [el("small", { className: "ai-asked" }, `계속 허용하면 ${file.folder} 안의 모든 파일과 폴더를 앞으로 묻지 않고 보여 줍니다.`)] : []),
      ]
    : [
        el("p", {}, `스스로를 '${request.client}'라고 밝힌 프로그램이 서버를 보려고 합니다.`),
        el("p", {}, "방금 AI 앱에서 서버에 관해 묻지 않았다면 거절하세요. 이름이 진짜인지는 확인할 수 없습니다."),
        el("small", {}, "이 연결이 끊길 때까지 허용합니다. 허용한 서버의 내용이 그 AI 회사로 전송됩니다."),
      ];
  const dialog = el("dialog", { className: "ai-ask" },
    el("div", { className: "dialog-body" }, heading, ...body, el("div", { className: "actions" }, no, ...yes)));
  dialog.setAttribute("aria-label", title);
  let answer: AiAnswer = "no";
  let settled = false;
  let seen = !code;
  const update = () => {
    if (code && code.scrollTop + code.clientHeight >= code.scrollHeight - 2) seen = true;
    hint.hidden = seen;
    for (const b of yes) b.disabled = !settled || !seen;
  };
  code?.addEventListener("scroll", update);
  const timer = setTimeout(() => {
    settled = true;
    update();
  }, SETTLE_MS);
  // 터미널에 글을 치던 중에 창이 떠도 그 키로 답하지 않게 한다.
  dialog.addEventListener("cancel", (e) => {
    if (!settled) e.preventDefault();
  });
  let gone = false;
  const done = new Promise<void>((resolve) => dialog.addEventListener("close", () => {
    clearTimeout(timer);
    dialog.remove();
    if (!gone) void api.aiAnswer(request.id, answer).catch(say("답을 전하지 못했습니다"));
    resolve();
  }));
  document.body.append(dialog);
  dialog.showModal();
  heading.focus();
  update();
  return {
    id: request.id,
    done,
    /** 이미 끝난 요청이라 답하지 않고 닫는다. */
    dismiss: () => {
      gone = true;
      dialog.close();
    },
  };
}

/** AI에게 보이는지. 허용했고 접속해 있어야 보인다. */
function visibility({ grant, connected }: AiHost) {
  if (!grant) return el("small", {}, "허용 안 함");
  return connected
    ? el("small", { className: "ai-seen" }, "지금 AI가 볼 수 있음")
    : el("small", { className: "ai-away" }, "허용했지만 접속하지 않아 안 보임");
}

function hostItem(host: AiHost, change: (work: () => Promise<void>) => void) {
  const { grant } = host;
  const set = (next: AiHost["grant"]) => change(() => api.aiSetGrant(host.id, next));
  const see = el("input", { type: "checkbox", checked: !!grant, name: "see" });
  see.addEventListener("change", () => set(see.checked ? { commands: "off", files: "listed", folders: [] } : null));
  const item = el("li", {},
    el("label", { className: "choice" }, see, el("strong", {}, host.name), visibility(host)));
  if (!grant) return item;

  const commands = el("select", { name: "commands", disabled: host.root, ariaLabel: `${host.name} 명령 요청` },
    ...Object.entries(COMMANDS).map(([value, label]) => el("option", { value }, label)));
  commands.value = host.root ? "off" : grant.commands;
  commands.addEventListener("change", async () => {
    const next = commands.value as AiCommands;
    if (next === "trust" && !(await confirmDanger(
      `${host.name}의 명령을 여기서 확인하지 않을까요?`,
      "AI 앱이 묻지 않고 실행하도록 설정되어 있으면 AI가 낸 명령이 아무 확인 없이 서버에서 실행됩니다. 삭제처럼 되돌릴 수 없는 명령도 마찬가지입니다. 잃어도 되는 서버에서만 켜세요.",
      "확인하지 않기",
    ))) {
      commands.value = grant.commands;
      return;
    }
    set({ ...grant, commands: next });
  });
  const files = el("select", { name: "files", ariaLabel: `${host.name} 파일 보기` },
    ...Object.entries(FILES).map(([value, label]) => el("option", { value, disabled: host.root && value === "all" }, label)));
  files.value = grant.files;
  files.addEventListener("change", async () => {
    const next = files.value as AiFiles;
    if (next === "all" && !(await confirmDanger(
      `${host.name}의 모든 폴더를 보여 줄까요?`,
      "이 계정이 읽을 수 있는 파일을 AI가 묻지 않고 읽고, 그 내용이 AI 회사로 전송됩니다. 개인 키와 .env처럼 알려진 이름의 파일은 막지만, server.properties 같은 설정 파일에 적힌 비밀번호는 걸러내지 못합니다.",
      "모두 보여 주기",
    ))) {
      files.value = grant.files;
      return;
    }
    set({ ...grant, files: next });
  });
  const path = el("input", { type: "text", name: "folder", placeholder: "/var/www", autocomplete: "off", spellcheck: false, ariaLabel: `${host.name}에서 보여 줄 폴더` });
  const add = el("form", { className: "row" }, path, el("button", { type: "submit" }, "폴더 추가"));
  add.addEventListener("submit", (e) => {
    e.preventDefault();
    if (path.value.trim()) set({ ...grant, folders: [...grant.folders, path.value] });
  });
  item.append(
    el("label", { className: "ai-commands" }, el("span", {}, "명령 요청"), commands),
    ...(host.root ? [el("small", {}, "root로 접속하는 서버에서는 명령을 실행하지 않습니다.")] : []),
    el("label", { className: "ai-commands" }, el("span", {}, "파일 보기"), files),
  );
  // 모두 보여 줄 때는 폴더를 고를 일이 없다. 골라 둔 폴더는 범위를 되돌리면 다시 나온다.
  if (grant.files === "all") return item;
  item.append(
    el("span", {}, "묻지 않고 보여 줄 폴더"),
    ...(grant.folders.length ? [] : [el("small", {}, grant.files === "ask"
      ? "없음. AI가 파일을 보려 할 때마다 확인받습니다."
      : "없음. 추가한 폴더 안의 파일만 AI가 읽을 수 있습니다.")]),
    ...grant.folders.map((folder) => {
      const drop = button("빼기", () => set({ ...grant, folders: grant.folders.filter((f) => f !== folder) }));
      drop.ariaLabel = `${folder} 빼기`;
      return el("div", { className: "row ai-folder" }, el("code", {}, folder), drop);
    }),
    add,
  );
  return item;
}

function setup() {
  const made = el("p", { className: "status" });
  made.setAttribute("role", "status");
  const command = el("code", { className: "command" });
  const copy = button("명령 복사", () => void navigator.clipboard.writeText(command.textContent!));
  copy.disabled = true;
  void api.aiSetup().then(
    (text) => {
      command.textContent = text;
      copy.disabled = false;
    },
    (e) => (command.textContent = toAppError(e).message),
  );
  const make = button("확장 파일 만들기", async () => {
    make.disabled = true;
    try {
      made.textContent = `만들었습니다: ${await api.aiMakeExtension()}`;
    } catch (e) {
      made.textContent = toAppError(e).message;
    }
    make.disabled = false;
  });
  return el("details", { className: "ai-setup" },
    el("summary", {}, "AI 앱에 연결하는 방법"),
    el("h3", {}, "Claude Desktop"),
    el("ol", {},
      el("li", {}, "아래 단추로 확장 파일을 다운로드 폴더에 만듭니다."),
      el("li", {}, "Claude Desktop의 설정에서 확장 프로그램(Extensions) → 고급 설정(Advanced settings) → 확장 설치(Install Extension)를 누르고 그 파일을 고릅니다.")),
    el("div", { className: "actions" }, make),
    made,
    el("h3", {}, "Claude Code"),
    el("p", {}, "이 PC의 PowerShell에서 아래 명령을 한 번 실행합니다."),
    command,
    el("div", { className: "actions" }, copy));
}

/** 설정 창. 열려 있는 동안 상태가 바뀌면 다시 그린다. */
function openSettings(first: AiState, subscribe: (show: (state: AiState) => void) => () => void) {
  const error = el("p", { className: "error" });
  error.setAttribute("role", "alert");
  const on = el("input", { type: "checkbox", name: "enabled" });
  const hosts = el("ul", { className: "ai-hosts" });
  const connections = el("ul", { className: "ai-list" });
  const log = el("ul", { className: "ai-list ai-log" });
  const rest = el("div", { className: "ai-rest" });
  const change = (work: () => Promise<void>) => {
    error.textContent = "";
    work().catch((e) => {
      error.textContent = toAppError(e).message;
      if (latest) show(latest);
      // 서버가 많아 아래로 내려 둔 창에서도 이유가 보이게 한다.
      error.scrollIntoView({ block: "nearest" });
    });
  };
  on.addEventListener("change", () => change(() => api.aiEnable(on.checked)));

  let latest: AiState | null = null;
  let drawn = "";
  const show = (state: AiState) => {
    latest = state;
    on.checked = state.enabled;
    rest.hidden = !state.enabled;
    // 폴더를 적는 중에 다른 일로 다시 그려 글이 사라지지 않게, 바뀌었을 때만 그린다.
    const now = JSON.stringify(state.hosts);
    if (now !== drawn || error.textContent) {
      drawn = now;
      const typed = new Map([...hosts.querySelectorAll<HTMLInputElement>("[name=folder]")].map((i) => [i.ariaLabel, i.value]));
      const added = !error.textContent;
      hosts.replaceChildren(...state.hosts.map((h) => hostItem(h, change)));
      for (const input of hosts.querySelectorAll<HTMLInputElement>("[name=folder]")) {
        const value = typed.get(input.ariaLabel) ?? "";
        const folders = state.hosts.find((h) => input.ariaLabel === `${h.name}에서 보여 줄 폴더`)?.grant?.folders ?? [];
        // 방금 추가한 폴더만 입력 칸에서 지운다.
        input.value = added && folders.includes(value.trim().replace(/(.)\/+$/, "$1")) ? "" : value;
      }
      if (!state.hosts.length) hosts.append(el("li", {}, "등록한 서버가 없습니다."));
    }
    connections.replaceChildren(...state.connections.map((c) => el("li", { className: "row" },
      el("span", {}, `${c.client} · ${ACCESS[c.access]}`),
      ...(c.access === "denied" ? [button("허용", () => change(() => api.aiConnection(c.id, true)))] : []),
      button("끊기", () => change(() => api.aiConnection(c.id, false))))));
    if (!state.connections.length) connections.append(el("li", {}, "연결한 AI 앱이 없습니다."));
    void api.aiLog().then((entries) => {
      log.replaceChildren(...entries.reverse().map((e) => el("li", {},
        el("small", {}, `${new Date(e.at * 1000).toLocaleString("ko-KR")} · ${e.client} · ${e.server}`),
        el("span", {}, `${e.action}: ${e.result}`),
        ...(e.detail ? [el("code", {}, e.detail)] : []))));
      if (!entries.length) log.append(el("li", {}, "아직 기록이 없습니다."));
    }, (e) => (error.textContent = toAppError(e).message));
  };

  rest.append(
    el("h3", {}, "보여 줄 서버"),
    el("p", {}, "표시한 서버의 상태, 서비스 로그, 설치된 앱을 AI가 볼 수 있습니다. ",
      el("strong", {}, "이 앱에서 그 서버에 접속해 둔 동안에만 보입니다."),
      " 표시했지만 접속하지 않은 서버는 이름만 AI에게 알려 줍니다."),
    hosts,
    el("h3", {}, "연결한 AI 앱"),
    connections,
    setup(),
    el("details", {},
      el("summary", {}, "AI가 한 일"),
      el("small", {}, "이 PC에만 최근 500개를 남깁니다. 읽은 내용과 명령의 결과는 남기지 않습니다."),
      log,
      el("div", { className: "actions" }, button("기록 지우기", () => change(async () => {
        await api.aiClearLog();
        if (latest) show(latest);
      })))),
  );
  // 폴더 추가 단추가 form이라 창 전체는 form으로 만들지 않는다.
  const dialog = el("dialog", { className: "ai-settings" }, el("div", { className: "dialog-body" },
    el("h2", {}, "AI 연결"),
    el("label", { className: "choice" }, on, el("strong", {}, "Claude 같은 AI 앱이 서버를 볼 수 있게 하기")),
    el("p", { className: "ai-note" }, "AI가 읽은 내용은 그 AI 회사로 전송됩니다. 로그나 파일에 섞인 비밀번호까지 모두 걸러내지는 못하고, 그 안에 숨은 지시에 AI가 속을 수 있습니다. 비밀번호, 앱에 보관한 SSH 키, GitHub 로그인 정보는 넘기지 않습니다."),
    error,
    rest,
    el("div", { className: "actions" }, button("닫기", () => dialog.close()))));
  dialog.setAttribute("aria-label", "AI 연결");
  const stop = subscribe(show);
  dialog.addEventListener("close", () => {
    stop();
    dialog.remove();
  });
  show(first);
  document.body.append(dialog);
  dialog.showModal();
}

/** 왼쪽 아래의 단추와 실행 중인 명령, 확인 창. */
export function startAi(root: HTMLElement) {
  const open = button("AI 연결", async () => {
    try {
      openSettings(await api.aiState(), (show) => {
        watchers.add(show);
        return () => watchers.delete(show);
      });
    } catch (e) {
      say("AI 연결 설정을 열지 못했습니다")(e);
    }
  });
  const status = el("span", { className: "ai-status" });
  const problem = el("p", { className: "error", hidden: true });
  const running = el("ul", { className: "ai-running" });
  const hint = el("p", { className: "ai-away", hidden: true }, "서버에 접속해야 AI가 볼 수 있습니다");
  root.append(status, open, hint, problem, running);
  root.setAttribute("role", "status");
  const watchers = new Set<(state: AiState) => void>();

  let shown: ReturnType<typeof ask> | null = null;
  const show = (state: AiState) => {
    const allowed = state.connections.filter((c) => c.access === "allowed").length;
    const granted = state.hosts.filter((h) => h.grant);
    const seen = granted.filter((h) => h.connected).length;
    status.textContent = !state.enabled ? "꺼짐" : allowed ? `AI 앱 ${allowed}개 연결됨 · 서버 ${seen}대 보임` : "켜짐";
    hint.hidden = !state.enabled || !allowed || !granted.length || seen > 0;
    root.classList.toggle("on", state.enabled);
    problem.textContent = state.problem ?? "";
    problem.hidden = !state.problem;
    running.replaceChildren(...state.running.map((r) => el("li", {},
      el("span", { title: r.command }, `${r.server}에서 실행 중: ${r.command}`),
      button("중지", () => void api.aiStop(r.id).catch(say("멈추지 못했습니다"))))));
    for (const watcher of watchers) watcher(state);

    if (shown && !state.requests.some((r) => r.id === shown!.id)) shown.dismiss();
    const next = state.requests[0];
    if (!shown && next) {
      const mine = (shown = ask(next));
      void mine.done.then(() => {
        shown = null;
        void refresh();
      });
    }
  };
  let last = 0;
  const refresh = async () => {
    const turn = ++last;
    try {
      const state = await api.aiState();
      // 늦게 도착한 옛 상태로 되돌리지 않는다.
      if (turn === last) show(state);
    } catch (e) {
      problem.textContent = toAppError(e).message;
      problem.hidden = false;
    }
  };
  void listen("ai", refresh).then(refresh);
  return refresh;
}
