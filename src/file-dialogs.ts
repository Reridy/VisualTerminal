import { api, toAppError, type Outcome, type Policy, type Trashed } from "./api";
import { button, confirmDanger, el, notify, showDialog } from "./dom";
import { baseName, describe, formatDate, formatSize, parent, quote } from "./file-util";

export function reportFailures(title: string, { failed }: Outcome) {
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

export function askPolicy(conflicts: string[]) {
  const choices: [Policy, string][] = [
    ["keepBoth", "둘 다 두기 (새로 붙여넣는 쪽의 이름에 번호를 붙임)"],
    ["overwrite", "덮어쓰기 (파일은 새 내용으로 바뀌고 되돌릴 수 없음, 폴더는 합침)"],
    ["skip", "같은 이름은 건너뛰기"],
  ];
  const inputs = choices.map(([value], i) => el("input", { type: "radio", name: "policy", value, checked: i === 0 }));
  return showDialog<Policy>({
    title: "같은 이름이 이미 있습니다",
    body: [
      el("ul", { className: "failures" }, ...conflicts.slice(0, 100).map((n) => el("li", {}, n))),
      ...choices.map(([, label], i) => el("label", { className: "choice" }, inputs[i], label)),
    ],
    confirm: "계속",
    submit: () => inputs.find((i) => i.checked)!.value as Policy,
  });
}

const KINDS: Record<string, string> = {
  "regular file": "파일", "regular empty file": "빈 파일", directory: "폴더", "symbolic link": "링크",
  fifo: "파이프", socket: "소켓", "character special file": "문자 장치", "block special file": "블록 장치",
};

/** 권한을 바꿨으면 실행한 것과 같은 명령어를 돌려준다. */
export async function showProperties(sessionId: string, path: string): Promise<string | null> {
  let info;
  try {
    info = await api.fileProperties(sessionId, path);
  } catch (e) {
    await notify("속성을 읽지 못했습니다", toAppError(e).message);
    return null;
  }
  const isDir = info.kind === "directory";
  const editable = info.mine && info.target === null;
  const size = el("dd", {}, isDir ? "계산하는 중" : `${formatSize(info.size)} (${info.size.toLocaleString("ko-KR")}바이트)`);
  if (isDir) {
    api.folderSize(sessionId, path).catch(() => null).then((total) => {
      size.textContent = total === null ? "너무 크거나 읽을 수 없는 곳이 있어 계산하지 못했습니다" : `${formatSize(total)} (안의 내용 포함)`;
    });
  }
  const rows = ([["소유자", 6], ["그룹", 3], ["그 밖의 사용자", 0]] as const).map(([who, shift]) => ({
    who,
    boxes: ([["읽기", 4], ["쓰기", 2], [isDir ? "들어가기" : "실행", 1]] as const).map(([what, bit]) => {
      const box = el("input", { type: "checkbox", checked: !!(info.mode & (bit << shift)), disabled: !editable });
      box.setAttribute("aria-label", `${who} ${what}`);
      return { what, box, bit: bit << shift };
    }),
  }));
  const boxes = rows.flatMap((r) => r.boxes);
  /** 화면에 없는 특수 권한(setuid 등)은 그대로 둔다. */
  const mode = () => boxes.reduce((sum, b) => sum + (b.box.checked ? b.bit : 0), info.mode & ~0o777);
  const command = () => `chmod ${mode().toString(8)} ${quote(path)}`;
  const shown = el("code", { className: "command" }, command());
  const warning = el("small");
  const update = () => {
    shown.textContent = command();
    warning.textContent = mode() & 2 ? "그 밖의 사용자에게 쓰기를 허용하면 서버의 모든 사용자가 바꿀 수 있습니다." : "";
  };
  for (const { box } of boxes) box.addEventListener("change", update);
  update();

  const entries: [string, string | Node][] = [
    ["위치", parent(path)],
    ["종류", KINDS[info.kind] ?? info.kind],
    ...(info.target === null ? [] : [["가리키는 곳", info.target] as [string, string]]),
    ["크기", size],
    ["수정 날짜", formatDate(info.modified)],
    ["소유자", info.owner],
    ["그룹", info.group],
  ];
  const note = info.target !== null
    ? "링크의 권한은 바꿀 수 없습니다. 가리키는 파일의 속성에서 바꾸세요."
    : editable ? "" : "내 파일이 아니라서 권한을 바꿀 수 없습니다.";
  return showDialog<string | null>({
    title: `${baseName(path) || "/"} 속성`,
    body: [
      el("dl", {}, ...entries.flatMap(([k, v]) => [el("dt", {}, k), v instanceof Node ? v : el("dd", {}, v)])),
      el("table", { className: "modes" },
        el("thead", {}, el("tr", {}, el("th", {}, "권한"), ...rows[0].boxes.map((b) => el("th", {}, b.what)))),
        el("tbody", {}, ...rows.map((r) => el("tr", {}, el("th", {}, r.who), ...r.boxes.map((b) => el("td", {}, b.box)))))),
      ...(note ? [el("small", {}, note)] : [warning, shown]),
    ],
    ...(editable && {
      confirm: "권한 적용",
      submit: async () => {
        if (mode() === info.mode) return null;
        await api.setFileMode(sessionId, path, mode());
        return command();
      },
    }),
  });
}

/** 닫은 뒤에 파일 목록을 새로 고쳐야 하면 true */
export async function showTrash(sessionId: string): Promise<boolean> {
  let changed = false;
  let items: Trashed[] = [];
  const rows = el("tbody");
  const status = el("p", { className: "status" });
  status.setAttribute("role", "status");
  const all = el("input", { type: "checkbox" });
  all.setAttribute("aria-label", "모두 선택");
  const boxes = () => [...rows.querySelectorAll<HTMLInputElement>("input")];
  const chosen = () => boxes().filter((b) => b.checked).map((b) => b.value);

  const act = async (done: string, work: () => Promise<Outcome>) => {
    for (const b of buttons) b.disabled = true;
    status.textContent = "처리하는 중입니다.";
    let message: string;
    try {
      const outcome = await work();
      changed ||= outcome.files > 0;
      message = `${outcome.files}개 ${done}`;
      reportFailures("처리하지 못한 항목이 있습니다", outcome);
    } catch (e) {
      message = toAppError(e).message;
    }
    await load(message);
  };
  const erase = async (ids: string[], title: string) => {
    if (await confirmDanger(title, "되돌릴 수 없습니다.", "영구 삭제")) await act("영구 삭제함", () => api.eraseTrash(sessionId, ids));
  };
  const restore = button("복원", () => void act("복원함", () => api.restoreTrash(sessionId, chosen())), "primary");
  const remove = button("영구 삭제", () => void erase(chosen(), `${chosen().length}개를 영구 삭제할까요?`));
  const empty = button("휴지통 비우기", () => void erase(items.map((i) => i.id), `휴지통의 ${items.length}개를 모두 영구 삭제할까요?`));
  const buttons = [restore, remove, empty];
  const update = () => {
    restore.disabled = remove.disabled = !chosen().length;
    empty.disabled = !items.length;
    all.checked = items.length > 0 && chosen().length === items.length;
  };
  all.addEventListener("change", () => {
    for (const b of boxes()) b.checked = all.checked;
    update();
  });
  rows.addEventListener("change", update);

  const load = async (message = "") => {
    try {
      items = await api.listTrash(sessionId);
      rows.replaceChildren(...items.map((item) => {
        const box = el("input", { type: "checkbox", value: item.id });
        const name = baseName(item.path);
        return el("tr", {},
          el("td", {}, el("label", { className: "choice" }, box, el("span", { className: `name ${item.isDir ? "dir" : "file"}` }, name))),
          el("td", { title: parent(item.path) }, parent(item.path)),
          el("td", {}, item.deleted.slice(0, 16).replace("T", " ")),
        );
      }));
      status.textContent = message || (items.length ? `${items.length}개` : "휴지통이 비어 있습니다.");
    } catch (e) {
      status.textContent = toAppError(e).message;
    }
    update();
  };
  void load();
  await showDialog<never>({
    title: "휴지통",
    body: [
      el("div", { className: "list trash" }, el("table", {},
        el("thead", {}, el("tr", {}, el("th", {}, el("label", { className: "choice" }, all, "이름")), el("th", {}, "원래 위치"), el("th", {}, "삭제한 날짜"))),
        rows)),
      status,
      el("div", { className: "row buttons" }, ...buttons),
      el("small", {}, "휴지통에 있는 파일도 비우기 전까지 서버의 용량을 차지합니다."),
    ],
  });
  return changed;
}

export async function confirmErase(sessionId: string, dir: string, names: string[], command: string) {
  return showDialog<Outcome>({
    title: names.length === 1 ? `'${names[0]}'을(를) 영구 삭제할까요?` : `${describe(names)}를 영구 삭제할까요?`,
    body: [
      el("p", {}, "휴지통으로 가지 않고 바로 삭제되며 되돌릴 수 없습니다. 폴더는 안의 내용까지 모두 삭제됩니다."),
      el("span", {}, "같은 일을 하는 명령어"),
      el("code", { className: "command" }, command),
    ],
    confirm: "영구 삭제",
    danger: true,
    submit: () => api.deleteFiles(sessionId, dir, names),
  });
}
