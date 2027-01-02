import "@xterm/xterm/css/xterm.css";
import "./style.css";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { startAi } from "./ai";
import { api, toAppError, type Host, type Screen } from "./api";
import { DocumentTab, opensOutside, type Tab } from "./document-tab";
import { button, confirmDanger, el, notify } from "./dom";
import { EditorTab } from "./editor-tab";
import { ExternalTab } from "./external-tab";
import { editHost } from "./host-form";
import { manageKeys } from "./keys";
import { startSync } from "./sync";
import { TerminalTab } from "./terminal-tab";
import { startUpdates } from "./update";

const $ = (id: string) => document.getElementById(id)!;

let hosts: Host[] = [];
const tabs: Tab[] = [];
let active: Tab | undefined;

const terminals = () => tabs.filter((t) => t instanceof TerminalTab);

function select(tab: Tab | undefined) {
  active = tab;
  for (const t of tabs) t.setActive(t === tab);
  $("empty").hidden = tabs.length > 0;
}

function openScreen(host: Host, screen: Screen, from: string) {
  const open = terminals().find((t) => t.connected && t.hostId === host.id && t.screen?.id === screen.id);
  if (open) select(open);
  else openTerminal(host, screen, from);
}

function openTerminal(host: Host, screen?: Screen, from?: string) {
  const actions = {
    select,
    removed,
    openScreen,
    openFile: (from: Host, path: string) => void openDocument(from, path),
    currentHost: (id: string) => hosts.find((h) => h.id === id),
  };
  add(new TerminalTab(host, actions, screen, from));
}

function add(tab: Tab) {
  tabs.push(tab);
  $("tabs").append(tab.tab);
  $("panels").append(tab.panel);
  select(tab);
  tab.tab.scrollIntoView();
}

function removed(tab: Tab) {
  const index = tabs.indexOf(tab);
  tabs.splice(index, 1);
  select(tab === active ? (tabs[index] ?? tabs[index - 1]) : active);
}

async function openDocument(host: Host, path: string) {
  const outside = await opensOutside(path);
  const open = tabs.find((t) => t instanceof DocumentTab && t.host.id === host.id && t.path === path);
  if (open) return select(open);
  const actions = {
    select,
    removed,
    session: (id: string) => terminals().find((t) => t.hostId === id && t.connected)?.session ?? null,
  };
  add(outside ? new ExternalTab(host, path, actions) : new EditorTab(host, path, actions));
}

async function edit(host?: Host) {
  if (await editHost(host)) await refresh();
}

async function remove(host: Host) {
  const ok = await confirmDanger(
    `${host.name} 등록을 삭제할까요?`,
    "이 앱에 저장된 접속 정보와 비밀번호만 지웁니다. 서버의 데이터는 그대로 남습니다.",
    "삭제",
  );
  if (!ok) return;
  try {
    await api.deleteHost(host.id);
  } catch (e) {
    await notify("삭제하지 못했습니다", toAppError(e).message);
  }
  await refresh();
}

/** 다른 PC에서 온 서버라 이 PC의 키를 아직 고르지 않았는지 */
const needsKey = (host: Host) => host.auth === "key" && !host.keyPath;

function open(host: Host) {
  if (needsKey(host)) void edit(host);
  else openTerminal(host);
}

function hostItem(host: Host) {
  const port = host.port === 22 ? "" : `:${host.port}`;
  const main = el(
    "button",
    { type: "button", className: "host-main", title: "더블클릭하면 접속합니다" },
    el("strong", {}, host.name),
    el("span", {}, `${host.user}@${host.address}${port}`),
    ...(needsKey(host) ? [el("span", { className: "needs-key" }, "이 PC의 키를 골라 주세요")] : []),
  );
  main.addEventListener("dblclick", () => open(host));
  main.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      open(host);
    }
  });
  return el(
    "li",
    {},
    main,
    el(
      "div",
      { className: "host-actions" },
      button("접속", () => open(host), "connect"),
      button("수정", () => void edit(host)),
      button("삭제", () => void remove(host)),
    ),
  );
}

async function refresh() {
  try {
    hosts = await api.listHosts();
    $("empty").textContent = hosts.length
      ? "왼쪽에서 서버를 더블클릭하면 터미널이 열립니다."
      : "왼쪽 아래 '서버 추가'를 눌러 첫 서버를 등록하세요.";
  } catch (e) {
    await notify("서버 목록을 불러오지 못했습니다", toAppError(e).message);
  }
  $("hosts").replaceChildren(...hosts.map(hostItem));
  // 서버 정보가 바뀌면 AI에게 허용한 것이 풀릴 수 있다.
  void refreshAi();
}

// 끌어다 놓은 파일의 실제 경로는 브라우저 이벤트가 아니라 Tauri 이벤트로만 받을 수 있다.
void getCurrentWebview().onDragDropEvent(({ payload }) => {
  const busy = document.querySelector("dialog") !== null;
  if (!(active instanceof TerminalTab)) return;
  active.highlightDrop(!busy && (payload.type === "enter" || payload.type === "over"));
  if (payload.type === "drop" && !busy && payload.paths.length) active.dropFiles(payload.paths);
});

// 웹 화면의 새로 고침은 접속과 저장하지 않은 문서를 모두 없앤다.
window.addEventListener("keydown", (e) => {
  if (e.key === "F5" || (e.ctrlKey && e.code === "KeyR")) e.preventDefault();
});
window.addEventListener("contextmenu", (e) => {
  if (!(e.target as Element).closest("input, textarea, [contenteditable=true], code")) e.preventDefault();
});

$("manage-keys").addEventListener("click", () => void manageKeys());
const unsaved = () => tabs.map((t) => t.unsaved).filter((name) => name !== null);

let closing = false;
void getCurrentWindow().onCloseRequested(async (event) => {
  const names = unsaved();
  if (!names.length) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  const ok = await confirmDanger(
    "편집 중인 문서가 있습니다",
    `${names.join(", ")}: 앱을 닫으면 저장하지 않은 내용이 사라지고, PC 프로그램에서 저장해도 서버에 올라가지 않습니다.`,
    "앱 닫기",
  );
  closing = false;
  if (ok) await getCurrentWindow().destroy();
});

const refreshAi = startAi($("ai"));
startUpdates($("update"), () => terminals().some((t) => t.connected), unsaved);
$("add-host").addEventListener("click", () => void edit());
void refresh();
startSync($("sync"), async () => {
  await refresh();
  for (const { id } of hosts) window.dispatchEvent(new CustomEvent("favorites", { detail: id }));
});
