import { api, toAppError, type KeyInfo } from "./api";
import { button, confirmDanger, el, notify, showDialog } from "./dom";

const VAULT_NOTE =
  "개인 키는 암호화해 이 PC에만 보관하고, 화면에 다시 보여주거나 내보내지 않습니다. 같은 Windows 계정에서 실행된 악성 프로그램은 막지 못합니다.";

function askName(title: string, confirm: string, notes: string[], submit: (name: string) => Promise<KeyInfo>) {
  const name = el("input", { name: "keyName", required: true, autocomplete: "off", placeholder: "예: 노트북 키" });
  return showDialog<KeyInfo>({
    title,
    body: [
      ...notes.map((n) => el("p", {}, n)),
      el("label", { className: "field" }, el("span", {}, "키 이름"), name),
      el("small", {}, VAULT_NOTE),
    ],
    confirm,
    submit: () => submit(name.value),
  });
}

/** 키를 새로 추가했으면 그 키의 id를 돌려준다. */
export async function manageKeys(): Promise<string | null> {
  let added: string | null = null;
  const list = el("ul", { className: "keys" });
  const status = el("p", { className: "status" });
  status.setAttribute("role", "status");

  const row = (key: KeyInfo) => {
    const copy = button("공개 키 복사", async () => {
      await navigator.clipboard.writeText(key.publicKey);
      status.textContent = `'${key.name}'의 공개 키를 복사했습니다. 공개 키는 남에게 보여도 안전합니다.`;
    });
    copy.disabled = !key.publicKey;
    const remove = button("삭제", async () => {
      const ok = await confirmDanger(
        `'${key.name}' 키를 삭제할까요?`,
        "되돌릴 수 없습니다. 이 키로만 접속하던 서버가 있다면 다른 방법으로 접속할 수 있는지 먼저 확인하세요. 서버에 등록된 공개 키는 지워지지 않습니다.",
        "키 삭제",
      );
      if (!ok) return;
      try {
        await api.deleteKey(key.id);
        status.textContent = `'${key.name}' 키를 삭제했습니다.`;
      } catch (e) {
        status.textContent = toAppError(e).message;
      }
      await refresh();
    });
    return el(
      "li",
      {},
      el(
        "div",
        {},
        el("strong", {}, key.name),
        el("small", {}, key.algorithm),
        el("code", {}, key.fingerprint || "암호를 풀기 전에는 지문을 알 수 없습니다"),
      ),
      el("div", { className: "row" }, copy, remove),
    );
  };
  const refresh = async () => {
    try {
      const keys = await api.listKeys();
      list.replaceChildren(...keys.map(row));
      if (!keys.length) list.append(el("li", { className: "none" }, "보관한 키가 없습니다."));
    } catch (e) {
      status.textContent = toAppError(e).message;
    }
  };
  const add = async (dialog: Promise<KeyInfo | null>, done: string) => {
    const key = await dialog;
    if (key) {
      added = key.id;
      status.textContent = `'${key.name}' ${done}`;
    }
    await refresh();
  };

  await refresh();
  await showDialog<never>({
    title: "SSH 키 관리",
    body: [
      list,
      status,
      el(
        "div",
        { className: "row" },
        button("새 키 만들기", () =>
          void add(
            askName(
              "새 SSH 키 만들기",
              "만들기",
              ["Ed25519 방식의 키를 만듭니다. 만든 뒤 서버에 접속해 '서버에 SSH 키 등록'을 누르면 다음부터 비밀번호 없이 접속할 수 있습니다."],
              api.generateKey,
            ),
            "키를 만들었습니다. 이제 서버에 등록하세요.",
          ),
        ),
        button("클립보드에서 가져오기", () =>
          void add(
            askName(
              "클립보드에서 SSH 키 가져오기",
              "가져오고 클립보드 비우기",
              [
                "Termius 등에서 개인 키 전체를 복사한 다음 아래 버튼을 누르세요. 앱이 클립보드를 직접 읽고, 저장한 뒤 바로 비웁니다.",
                "Windows 클립보드 기록(Win+V)을 켜 두었다면 기록에 남을 수 있으니, 가져온 뒤 그곳에서도 삭제하세요.",
              ],
              api.importKeyFromClipboard,
            ),
            "키를 가져오고 클립보드를 비웠습니다.",
          ),
        ),
      ),
      el("small", {}, VAULT_NOTE),
    ],
  });
  return added;
}

/** 접속 중인 서버의 authorized_keys에 공개 키를 더한다. 실행할 명령을 먼저 보여준다. */
export async function installKey(sessionId: string, target: string) {
  let keys: KeyInfo[];
  try {
    keys = (await api.listKeys()).filter((k) => k.publicKey);
  } catch (e) {
    return void notify("키 목록을 불러오지 못했습니다", toAppError(e).message);
  }
  if (!keys.length) {
    return void notify("등록할 키가 없습니다", "왼쪽 아래 'SSH 키 관리'에서 키를 먼저 만들거나 가져오세요.");
  }
  const select = el("select", { name: "installKey" }, ...keys.map((k) => el("option", { value: k.id }, k.name)));
  const command = el("code", { className: "command" });
  const show = async () => {
    command.textContent = await api.installKeyCommand(select.value).catch((e) => toAppError(e).message);
  };
  select.addEventListener("change", () => void show());
  await show();
  const done = await showDialog<boolean>({
    title: "서버에 SSH 키 등록",
    body: [
      el("p", {}, `${target}에 공개 키를 등록합니다. 이 키를 가진 PC는 비밀번호 없이 접속할 수 있게 됩니다.`),
      el("label", { className: "field" }, el("span", {}, "키"), select),
      el("span", {}, "서버에서 실행할 명령어"),
      command,
    ],
    confirm: "등록",
    submit: async () => {
      await api.installKey(sessionId, select.value);
      return true;
    },
  });
  if (done) {
    await notify(
      "키를 등록했습니다",
      "서버 수정에서 로그인 방식을 '앱에 보관한 SSH 키'로 바꾸고 새로 접속되는지 확인하세요. 확인할 때까지 지금 접속은 끊지 마세요.",
    );
  }
}
