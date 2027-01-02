import { open } from "@tauri-apps/plugin-dialog";
import { api, toAppError, type Host, type KeyInfo } from "./api";
import { button, el, showDialog } from "./dom";
import { manageKeys } from "./keys";

function field(label: string, input: HTMLElement, hint = "") {
  return el("label", { className: "field" }, el("span", {}, label), input, el("small", {}, hint));
}

/** 서버 추가와 수정에 함께 쓴다. 저장했으면 저장된 서버를, 취소했으면 null을 돌려준다. */
export async function editHost(host?: Host): Promise<Host | null> {
  const input = (name: string, value: string, extra: Partial<HTMLInputElement> = {}) =>
    el("input", { name, value, autocomplete: "off", spellcheck: false, ...extra });

  const name = input("name", host?.name ?? "", { placeholder: "예: 집 서버" });
  const address = input("address", host?.address ?? "", { required: true, placeholder: "예: 192.168.0.10" });
  const port = input("port", String(host?.port ?? 22), { type: "number", min: "1", max: "65535", required: true });
  const user = input("user", host?.user ?? "", { required: true, placeholder: "예: ubuntu" });
  const keyPath = input("keyPath", host?.keyPath ?? "");
  const radio = (value: Host["auth"], label: string) =>
    el(
      "label",
      { className: "choice" },
      el("input", { type: "radio", name: "auth", value, checked: (host?.auth ?? "password") === value }),
      label,
    );
  const auth = el(
    "fieldset",
    {},
    el("legend", {}, "로그인 방식"),
    radio("password", "비밀번호"),
    radio("stored", "앱에 보관한 SSH 키"),
    radio("key", "SSH 키 파일"),
  );
  const pick = button("파일 선택", async () => {
    const path = await open({ title: "SSH 개인 키 선택", multiple: false });
    if (path) keyPath.value = path;
  });
  const keyField = field(
    "SSH 키 파일",
    el("div", { className: "row" }, keyPath, pick),
    "이름 끝에 .pub이 없는 개인 키를 선택하세요.",
  );
  const keyId = el("select", { name: "keyId" });
  const fillKeys = (keys: KeyInfo[], selected: string) => {
    keyId.replaceChildren(
      el("option", { value: "" }, keys.length ? "키를 고르세요" : "보관한 키가 없습니다"),
      ...keys.map((k) => el("option", { value: k.id }, k.name)),
    );
    keyId.value = keys.some((k) => k.id === selected) ? selected : "";
  };
  fillKeys(await api.listKeys().catch(() => []), host?.keyId ?? "");
  const manage = button("키 관리", async () => {
    const added = await manageKeys();
    fillKeys(await api.listKeys().catch(() => []), added ?? keyId.value);
  });
  const storedField = field("SSH 키", el("div", { className: "row" }, keyId, manage));
  const chosen = () => auth.querySelector<HTMLInputElement>("input:checked")!.value as Host["auth"];
  const sync = () => {
    keyField.hidden = chosen() !== "key";
    storedField.hidden = chosen() !== "stored";
  };
  auth.addEventListener("change", sync);
  sync();

  const body: (Node | string)[] = [
    field("이름", name, "비워 두면 주소를 이름으로 씁니다."),
    el("div", { className: "row" }, field("주소", address), field("포트", port)),
    field("사용자", user),
    auth,
    storedField,
    keyField,
  ];

  if (host && (await api.hasSavedSecret(host.id).catch(() => false))) {
    const status = el("span", {}, "저장된 비밀번호가 있습니다.");
    const forget = button("저장된 비밀번호 삭제", async () => {
      try {
        await api.forgetSecret(host.id);
        forget.remove();
        status.textContent = "저장된 비밀번호를 삭제했습니다.";
      } catch (e) {
        status.textContent = toAppError(e).message;
      }
    });
    body.push(el("div", { className: "row saved" }, status, forget));
  }

  return showDialog<Host>({
    title: host ? "서버 수정" : "서버 추가",
    body,
    confirm: "저장",
    submit: () =>
      api.saveHost({
        id: host?.id ?? "",
        name: name.value,
        address: address.value,
        port: Number(port.value),
        user: user.value,
        auth: chosen(),
        keyPath: keyPath.value,
        keyId: chosen() === "stored" ? keyId.value : "",
      }),
  });
}
