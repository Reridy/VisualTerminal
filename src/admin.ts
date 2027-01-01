import { api, toAppError } from "./api";
import { el, showDialog } from "./dom";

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

/** 보여줄 내용이 없고 sudo 비밀번호도 이미 확인했으면 묻지 않는다. 그만두면 null */
export async function askAdmin(session: string, user: string, title: string, confirm: string, notes: Node[]) {
  const sudo = await sudoField(session, user);
  if (!sudo.nodes.length && !notes.length) return true;
  return showDialog<boolean>({
    title,
    body: [...notes, ...sudo.nodes],
    confirm,
    submit: async () => {
      await sudo.unlock();
      return true;
    },
  });
}

/** 확인받고 실행한다. 그사이 비밀번호를 기억하는 시간이 지났으면 다시 묻는다. 그만두면 null */
export async function runAsAdmin<T>(
  session: string, user: string, title: string, confirm: string, notes: () => Node[], run: () => Promise<T>,
): Promise<T | null> {
  while (await askAdmin(session, user, title, confirm, notes())) {
    try {
      return await run();
    } catch (e) {
      if (toAppError(e).code !== "locked") throw e;
    }
  }
  return null;
}
