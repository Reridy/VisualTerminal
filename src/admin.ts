import { api } from "./api";
import { el } from "./dom";

/** sudo 비밀번호 입력 칸. 이미 확인했으면 칸이 없고, unlock은 아무 일도 하지 않는다. */
export async function sudoField(session: string, user: string) {
  if (await api.adminUnlocked(session)) return { nodes: [], unlock: async () => {} };
  const password = el("input", { type: "password", name: "sudo", autocomplete: "off" });
  return {
    nodes: [
      el("label", { className: "field" }, el("span", {}, `${user}의 sudo 비밀번호`), password),
      el("small", {}, "저장하지 않고, 접속해 있는 동안 최대 15분만 앱의 메모리에 둡니다. 비밀번호 없이 sudo를 쓰는 서버면 비워 두세요."),
    ],
    unlock: () => api.unlockAdmin(session, password.value),
  };
}
